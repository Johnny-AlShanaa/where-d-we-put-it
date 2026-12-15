# Operator stats page

A page for the person who runs the service. It shows how the app is used, as counts. It never shows anyone's data.

## What it shows

- Headline tiles: homes storing things (the number that matters), real homes, homes active in the last 7 days, people, things saved, photos.
- The last 14 days (Europe/Berlin calendar days, oldest first, the last one is today so far): new homes, things added, things moved, messages in, messages out. Small bar charts and a table view.
- How people live in a home (1, 2, 3-5, 6 or more people), how much each home saved (0, 1-5, 6-20, 21 or more things).
- Join requests of the last 30 days by status, and the language each person last wrote in.
- A line saying how many test homes are not counted.

## How to open it

1. Set `ADMIN_NUMBERS` in the server environment: your own phone number or e-mail address as iMessage sees it, several separated by commas, for example `+4915112345678,me@example.com`. Phone numbers need the country code. Nothing is shown or stored for the feature while this is empty.
2. Restart the server if your host does not do it for you when you change a variable. The value is read on every request; only the boot warning for a typo needs a start.
3. From that number or e-mail, text the bot `admin` (or `stats`). Capital letters and a trailing `.`, `!` or `?` are fine. Anything longer, or a photo with the word, is an ordinary message.
4. The bot answers with `<PUBLIC_URL>/admin#t=<token>`. The link works once and for 15 minutes. Open it. The page takes the token out of the address bar, trades it for a session cookie (2 hours) and shows the numbers. `Log out` ends the session at once. Text `admin` again for a new link.

To close the feature, empty `ADMIN_NUMBERS`: `/admin` and `/api/admin/*` then answer 404 exactly like any unknown path, and sessions that were still open stop working.

## Who counts as an admin

The numbers in `ADMIN_NUMBERS` are normalized the way every sender is before hashing (a phone number as E.164, an e-mail trimmed and lowercased; an entry that is neither is ignored, and the boot output says only how many were ignored, never which). A sender is an admin when the keyed sender hash (the same HMAC every member has, `src/core/invites.js`) equals the hash of one of them. The raw numbers are never written to the database.

For anyone else `admin` and `stats` are ordinary messages (they go to the AI like any other text). Nothing in the app, its replies, its logs or its routes hints that the feature exists. The two words from an admin never reach the AI and never create a home.

A home whose owner is an admin is a test home: it is left out of every number and only counted (`test_homes_excluded`). An admin who is a plain member of someone else's home does not change that home. Messages (`messages_in`, `messages_out`) are counted from the `turns` table, which does not say which home a message belongs to. Messages of the demo phone line (the contacts in `MIRROR_NUMBERS`, see docs/PRIVACY.md) are not counted, so put the operator's own number there too to leave their messages out. A message of exactly `admin` or `stats` and the link sent back are never shown in the public live feed.

## What it never shows

No item name, place, description or tag. No home name, invite code, display name or hint. No chat id, phone number or e-mail address. No home id, member id or photo id. No message text. No photo. Only numbers, day strings (`2026-12-15`) and language codes (`en`, `de`, `unknown`).

The queries (`adminStats` in `src/core/admin.js`) only count rows and read ids, timestamps, roles, statuses and language codes. They never select a text column, so they keep working unchanged when text columns are stored encrypted. A test (`test/admin.test.mjs`) seeds private strings, scrambles every text column and checks that the stats do not contain any of them and do not change.

## API

Same rules as the owner's dashboard API (`docs/DASHBOARD_API.md`): a request that is not a `GET` must send `Content-Type: application/json` (else `415`); errors are `{"error": "<code>"}`; every answer has `Cache-Control: no-store` and `Referrer-Policy: no-referrer`; there are no CORS headers. Nothing sensitive is logged.

| Method | Path | What |
|---|---|---|
| POST | `/api/admin/session` | `{"token": "..."}`. Trades the one-time token for the `admin_session` cookie (`HttpOnly; Secure; SameSite=Strict; Path=/api/admin; Max-Age=7200`). `401 invalid_token` for an unknown, used, expired or malformed token (all the same answer). `429 too_many_requests` after 10 tries per address in 10 minutes (`Retry-After`) |
| POST | `/api/admin/logout` | Ends the session and clears the cookie. Always `200` |
| GET | `/api/admin/stats` | The numbers below. `401 unauthorized` without a valid session (the cookie is cleared) |
| GET | `/admin` | `public/admin.html`: `no-store`, `Referrer-Policy: no-referrer`, `X-Robots-Tag: noindex, nofollow`. Opens `?mock=1` with built-in sample numbers, also from disk |

Tokens and sessions are stored only as keyed hashes (`admin_tokens`, `admin_sessions`, purposes `admin-token` and `admin-session`). The tables hold no home and no member. At most 5 unused tokens are kept.

## The numbers: `GET /api/admin/stats`

Top-level keys, exactly: `generated_at`, `test_homes_excluded`, `homes`, `people`, `things`, `joins_30d`, `languages`, `daily`.

```json
{
  "generated_at": 1797332400000,
  "test_homes_excluded": 1,
  "homes": {
    "total": 38,
    "storing": 29,
    "active_7d": 21,
    "by_size": { "1": 14, "2": 12, "3-5": 10, "6+": 2 }
  },
  "people": { "members": 71, "joined_by_code": 33, "invites_open": 5 },
  "things": {
    "items": 412,
    "with_photo": 268,
    "photos": 281,
    "per_home": { "0": 9, "1-5": 11, "6-20": 12, "21+": 6 }
  },
  "joins_30d": { "pending": 1, "approved": 17, "expired": 4, "locked": 1, "denied": 2 },
  "languages": { "en": 36, "de": 19, "es": 8, "fr": 5, "ar": 2, "unknown": 1 },
  "daily": [
    { "day": "2026-12-02", "new_homes": 0, "items_added": 3, "items_moved": 1, "messages_in": 8, "messages_out": 9 },
    "... 14 entries, oldest first, the last one is today (Europe/Berlin)"
  ]
}
```

| Field | Meaning |
|---|---|
| `generated_at` | When the numbers were made, epoch milliseconds |
| `test_homes_excluded` | Homes whose owner is an admin. They are in none of the other numbers |
| `homes.total` | Real homes |
| `homes.storing` | Real homes with at least one saved thing that is not deleted (the headline number) |
| `homes.active_7d` | Real homes with a thing added, changed or deleted, a history entry, or a person who joined, in the last 7 days |
| `homes.by_size` | Real homes by number of people in them |
| `people.members` | People in real homes |
| `people.joined_by_code` | People who are not the owner of their home: they joined someone else's home (with a JOIN code or an invite) |
| `people.invites_open` | Contacts added in advance who have not written yet |
| `things.items` | Saved things that are not deleted |
| `things.with_photo` | Those that have a photo |
| `things.photos` | Photos stored |
| `things.per_home` | Real homes by number of saved things (a home with none is in `0`) |
| `joins_30d` | Join requests made in the last 30 days, by the status a person sees (an open request that ran out is `expired`). The app deletes join requests after 7 days, so in practice this is the last 7 days |
| `languages` | People per base language code of the language they last wrote in (`de-DE` counts as `de`), else their default language, else `unknown`. Biggest first |
| `daily` | The last 14 Europe/Berlin calendar days, oldest first. `new_homes` from the home's creation time, `items_added` and `items_moved` from the history (`add` and `move`), `messages_in` and `messages_out` as a count of rows in `turns` per direction |

Counts come from what is stored now: when a home is deleted or "forget everything" is used, the things and history of that home are gone and so are its earlier days in `items_added` and `items_moved`.

## Files

`src/core/admin.js` (admin hashes, token, session, the numbers), `src/admin-api.js` (the routes), `public/admin.html` (the page), `test/admin.test.mjs`, `test/admin-page.test.mjs`. The routes are wired in `src/server.js`; the chat words are handled at the start of `processMessage` in `src/agent.js`, before the AI is called.
