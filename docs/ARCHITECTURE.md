# Architecture v1 (contract between modules)

This file is the contract the modules are built against. Change it first, then the code.

## Flow

```
Linq webhook -> src/server.js (verify signature, dedupe event, answer 200 fast)
             -> src/agent.js handleInbound(msg, deps)    (async, after the 200)
             -> returns { parts, summary }
             -> src/linq.js sendToChat(chatId, parts)
```

- A photo with a caption arrives as two `message.received` events about a second apart, in either order. `inbound.js` buffers the parts per chat and sender and merges them into one message (text joined with a line break, photos concatenated, ids from the first part) once no part has come for `COALESCE_MS` (default 2000), or `COALESCE_MAX_MS` (default 5000) after the first part at the latest; 0 turns the waiting off. One chat is handled one turn at a time (the next batch waits until the previous reply is sent, so replies keep their order); chats do not wait for each other. A group chat is never buffered.
- Linq waits 10 s for the 200 and delivers at least once: server.js already dedupes by event id.
- The whole reply must reach the user in under 15 s. Brain timeout: 10 s.
- Linq rule: no two text parts in a row. Agent replies are one text part, then 0 to 3 media parts.
- A send with media right after an upload can fail with Linq error 2007 (attachment not ready): `sendToChat` waits 2.5 s and retries, at most 2 times. Errors carry `status` and the parsed `body`.
- `deps.uploadsEnabled` (server.js sets it when `LINQ_API_KEY` is set): photos saved on items are uploaded in the background so the later reply with the photo is fast.

## Modules and owners

| File | Owner | What |
|---|---|---|
| `src/store.js` | core | SQLite connection (`export const db`), schema for homes, members, items, history, photos, pending, undo |
| `src/core/homes.js` | core | homes, members, invite codes, join, a member's preferred language |
| `src/core/invites.js` | core | contacts added in advance: `normalizeContact`, `addInvite`, `listInvites`, `removeInvite`, `claimInvite`, the sender hash |
| `src/lang.js` | core | the offline language detector and the reply language order (`detectLang`, `resolveLang`) |
| `scripts/invite.mjs` | core | owner CLI: add, list and remove invites by hand until the dashboard exists |
| `src/core/items.js` | core | items, places, history, undo, pending state, catalog for the brain |
| `src/agent.js` | core | orchestrator: commands, calls brain, runs actions, builds reply parts |
| `src/server.js` | core | wiring only: routes, boot warm-up of the brain, `POST /api/brain` only when `DEMO_API=1`, `GET /brand/*` from `public/brand` only, the base URL for the page's share tags (`PUBLIC_URL`) |
| `src/brand.js` | core | the `/brand/` file rules (`brandFilePath`, `serveBrand`) and the sanitized base URL (`safeBaseUrl`, `publicBaseUrl`) |
| `src/inbound.js` | core | one inbound Linq message start to finish (log, agent, send, log), the per chat buffer that merges parts, the one turn at a time queue per chat, and the safe log lines |
| `src/demo.js` | core | the web sandbox behind `POST /api/brain`: its own in-memory homes, sample items, cleanup |
| `src/deliver.js` | core | sends a reply; if it fails with photos, sends the text part alone once |
| `src/demo-guard.js` | core | `DEMO_API` switch and in-memory rate limits (20 per IP per 10 min, 30 per web session per UTC day, 300 per UTC day) |
| `src/brain.js` | brain | AI model calls (Anthropic SDK), prompt, structured output |
| `src/media.js` | media | photos in (download, store) and out (Linq attachment upload) |
| `src/linq.js` | media | may add `uploadAttachment`; keep existing exports unchanged |

Each module is tested with `node:test` and no network: fake brain, mocked `fetch`, in-memory SQLite.

## Data model (SQLite, owned by core)

```
homes(id TEXT PK, name TEXT, invite_code TEXT UNIQUE, created_at INTEGER)
members(id TEXT PK, home_id TEXT, sender_hash TEXT UNIQUE, chat_id TEXT,
        display_name TEXT NULL, role TEXT CHECK(role IN ('owner','member')),
        lang TEXT NULL /* last detected language */,
        preferred_lang TEXT NULL /* default language: en|ar|de|es|fr, set by the home owner */,
        joined_at INTEGER)
invites(id INTEGER PK, home_id TEXT, sender_hash TEXT UNIQUE, lang TEXT /* en|ar|de|es|fr */,
        name TEXT NULL, hint TEXT /* last 2 digits, or first letter + domain; never the contact */,
        created_at INTEGER)         -- a new invite for the same contact replaces the older one
items(id TEXT PK, home_id TEXT, name TEXT, description TEXT, place TEXT,
      tags TEXT /* JSON array */, seasonal TEXT NULL, photo_id TEXT NULL,
      added_by TEXT /* member id */, created_at INTEGER, updated_at INTEGER,
      deleted_at INTEGER NULL)
item_history(id INTEGER PK, item_id TEXT, action TEXT /* add|move|rename|delete|restore */,
             from_place TEXT NULL, to_place TEXT NULL, by_member TEXT, at INTEGER)
photos(id TEXT PK, home_id TEXT, path TEXT, mime TEXT, size INTEGER, created_at INTEGER)
pending(member_id TEXT PK, kind TEXT /* need_place|confirm_forget */, payload TEXT /* JSON */,
        created_at INTEGER)            -- ignored after 30 minutes
undo_log(id INTEGER PK, member_id TEXT, home_id TEXT, inverse TEXT /* JSON */,
         summary TEXT, at INTEGER)     -- last action per member can be undone
```

- `sender_hash` = HMAC-SHA256(TURNS_SALT, the normalized contact of the sender handle). Raw phone numbers and e-mails are never stored.
- Normalized contact (`normalizeContact`): a phone number as E.164 (spaces, dots, hyphens and parentheses removed, a leading `00` becomes `+`, `+` and 8 to 15 digits), an e-mail trimmed and lowercased, anything else is invalid. Inbound Linq handles already are E.164 or an e-mail, so a phone handle hashes exactly as before; a handle that is neither (for example `demo:<session>`) is hashed as it is. Members stored before this rule (an e-mail with capital letters hashed raw) are still found: the agent also tries the hash of the raw handle.
- Databases made by an older version are migrated when opened (`PRAGMA table_info` first, then `ALTER TABLE`; `user_version` is 2).
- `chat_id` is kept so the bot can answer in the same chat later.
- Ids: `crypto.randomUUID()`.

## Commands handled without the AI (agent.js)

- **First message from an invited contact** (a row in `invites` with their hash): they become a member of the invite's home (no new home, no JOIN code), with `preferred_lang` and the display name taken from the invite, and the invite is deleted, all in one transaction. START, HELP, a greeting or an empty message (no text and no attachment), or `JOIN <their own home's code>`: the full invited welcome (it says they were added to their home's memory), no brain. Anything else, a photo with no text included, goes through the brain like a message from any member (the photo is saved, the reply is in the default language when there are no words), with a one-line invited welcome added after the reply. Language: the message language, else the invite language.
- **First message from an unknown sender**: always creates a home and makes them owner. No special first word is needed.
  - START, HELP, an empty message or a plain greeting in any language ("hi", "hola", "hallo", "bonjour"): the full welcome with the invite code, no brain. No links and no media in it.
  - `JOIN <CODE>`: joins that home straight away (a wrong code gets the bad-code note plus the welcome).
  - Anything else, with or without a photo: the message is processed through the brain in the same turn (a photo is saved first), and a one-line welcome with the JOIN code is added after the brain reply, in the same text part. If the reply already shows the JOIN code (the help text), nothing is added.
- **`JOIN <CODE>`** (case-insensitive, e.g. `join maple-42`): join that home. If the sender is alone in an empty home, that home is deleted. Wrong code: friendly error.
- **`HELP`** (also `?`, START, hilfe, ayuda, aide, ajuda): short how-to. The welcome and help texts never ask for a fixed word; they describe undo as "say it in your own words, in any language".
- **Undo** has no command word: the brain decides by meaning, in any language and wording (see the prompt), and returns an `undo` action.
- **Yes / no** while a `confirm_forget` is pending: deterministic word lists in agent.js (`isYes`, `isNo`), never the model. A yes is a yes word in many languages (yes, yeah, sure, confirm, ja, klar, sí, claro, oui, ouais, sim, да, evet, tak) plus at most polite filler ("yes please", "ja bitte"). A no starts with a no word (no, nope, cancel, nein, non, annuler, abbrechen, cancelar, nie, нет, não, hayır). Anything else cancels the question and is answered normally.
- Invite codes: `WORD-NN` (a list of about 100 short, easy English words, two digits), unique, case-insensitive.
- Fixed replies come in five languages (the `COPY` table in agent.js: every entry has all five, the command word stays `JOIN`). A language without a copy falls back to English.

## Reply language

One order for every reply, fixed copies and the brain (`resolveLang` in src/lang.js):

1. the language of the message text, when it has a real signal (`detectLang`): Arabic script means `ar`; Latin text is scored with common short words of en, de, es and fr (shared words count for each language they belong to, split between them), and a tie or no hit is no signal. Greetings and the help word of a language are a signal (hi, hallo, hola, bonjour, hilfe, ayuda, aide ...), words every language uses (hey, ciao) are listed under all of them and cancel out. Commands and codes (`JOIN TEA-31`, `START`, `HELP`, `?`) and emoji only have no signal;
2. else `members.preferred_lang` (the default the home owner set);
3. else `members.lang` (the last detected language: the brain's `lang` is saved there after every reply);
4. else `en`.

The brain gets the result of steps 2 to 4 as `defaultLang` in its input (a `DEFAULT LANGUAGE` line in the user turn, never in the cached system prompt). Rule in the prompt: reply in the language of the message; when the message has no words, reply in DEFAULT LANGUAGE.

## Invites (until the dashboard exists)

`node --env-file=.env scripts/invite.mjs add|list|remove --home <invite code> ...` (same `DATA_DIR` and `TURNS_SALT` as the server). It never prints a contact or a hash, only the hint.

## Web sandbox (src/demo.js, `POST /api/brain`)

- Only when `DEMO_API=1`; otherwise 404. Request `{text | message, session?}`, answer `{reply, photos: []}`.
- `session` matching `^[A-Za-z0-9_-]{8,40}$` gives the sender `demo:<session>`, anything else `demo:anon`. The home is created on first use and seeded with 8 sample items (no photos, English and German).
- Demo homes live in their own in-memory SQLite database, not in the real one. A real sender cannot join one and a web visitor cannot reach a real home (JOIN is answered with a fixed note and the codes live in different databases). Homes older than 24 hours are deleted lazily on demo requests (at most once a minute), and at most 500 homes are kept.
- Empty text, `?` or HELP: a fixed help reply, no brain call. Linq is never called, demo turns are not written to `turns` (so not in `GET /api/turns`) and never pinged to the user counter.
- Limits: 20 per IP per 10 minutes, 30 per session per UTC day (sessions without a valid id are limited per IP), 300 per UTC day for everyone. A refused request counts against nothing.

## Brand files and the share tags (src/brand.js, `GET /brand/*`)

- `GET /brand/<path>` serves files from `public/brand` and nothing else on disk (never photos, data or source). Extensions: `.svg` (image/svg+xml), `.png`, `.woff2` (font/woff2), `.css` and `.txt` (utf-8). Any other extension is a 404.
- Path rules, all answered with the same 404: no percent sign at all (so no encoded dots, slashes, null bytes or double encoding), no backslash, colon or null byte, no empty, `.` or `..` segment, no dotfile, no absolute path, and the resolved path must stay inside `public/brand`. Directories and missing files are 404. Only GET is routed.
- Headers: `Cache-Control: public, max-age=86400`, `X-Content-Type-Options: nosniff`, and for `.svg` also `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'`.
- The page (`public/index.html`) inlines the colour, font and type tokens of `public/brand/tokens.css` (a test keeps them equal), loads the display font from `/brand/fonts` (headlines only, `font-display: swap`) and makes no request to another host. The `public/brand/christmas/` files are not used yet.
- `{{BASE_URL}}` in the page (`og:image`, `og:url`, `twitter:image`) is filled from `PUBLIC_URL` when it is set, else from `x-forwarded-proto` (https, otherwise http) and the `Host` header. Only `https?://[A-Za-z0-9.-]+(:port)?` is accepted. Anything else gives a relative image path and no `og:url` tag. A bad `PUBLIC_URL` never falls back to the headers and logs one warning (without the value). In production set `PUBLIC_URL` so the address does not depend on a header.

## Logging

- The console shows per Linq message only: `[turn] who=<pseudonym> dir=in|out len=<n> media=<n>` and, for the answer, `ms=<total from webhook receipt to send finished>`. Web sandbox: `[demo] who=<pseudonym> len=<n> ms=<n>`. Never message text, never phone numbers. Errors from other services are logged by status only.
- The redacted mirror (`logTurn`, `GET /api/turns`) is separate and unchanged: it holds redacted text of real turns only.
- Turns written in a Unicode script listed in `MIRROR_HIDDEN_SCRIPTS` (comma separated script names, empty by default) are kept in the database but not shown in the public mirror. `recentTurns` reads the last 50 turns, skips those, and returns up to 5. An unknown name is ignored with one boot warning.

## Brain contract (src/brain.js)

```js
export function createBrain({ apiKey, model, timeoutMs = 10000 }) // returns { think }
export function createFakeBrain(handler)                         // handler(input) -> Decision, for tests

think(input) -> Promise<Decision>

input = {
  text: string,                              // may be ''
  image?: { data: Buffer, mime: 'image/jpeg'|'image/png'|'image/webp'|'image/gif' },
  catalog: [{ id, name, description, place, tags, seasonal, added_by_name, updated_at }],
  places: string[],                          // distinct places already used in this home
  pending?: { kind, payload },               // e.g. need_place with the items waiting for a place
  lastAction?: { summary: string },          // what undo would revert
  memberName?: string,
  defaultLang?: string,                      // member's default reply language (preferred, else last detected, else 'en')
}

Decision = {
  lang: string,              // language of the reply: the user's message, or defaultLang when it has no words (BCP-47)
  reply: string,             // what to send, written in `lang`, plain text, max 600 chars, no markdown
  actions: Action[],         // run in order by agent.js
  show_photos: string[],     // item ids whose photos go back with the reply (max 3)
}

Action =
  | { type: 'add_items', place: string, use_photo: boolean,
      items: [{ name: string, description?: string, tags?: string[], seasonal?: string|null }] }
  | { type: 'need_place', items: [...same item shape] }   // place missing: agent stores pending, reply asks where
  | { type: 'move_item', item_id: string, new_place: string }
  | { type: 'rename_item', item_id: string, new_name: string }
  | { type: 'delete_item', item_id: string }
  | { type: 'undo' }
  | { type: 'forget_all_request' }                       // agent asks for YES/NO
  | { type: 'none' }
```

- One model call per message. A photo is sent once, at save time; later searches use the saved text only.
- A photo of an open box: one `add_items` with every visible item, same place.
- Questions ("where is ...", "what's in the garage", "all the Christmas stuff") are answered from `catalog` inside `reply`, with matching ids in `show_photos`.
- `seasonal`: e.g. `christmas`, `summer`, or null.
- The brain must never invent items or places that are not in the catalog or the message.
- When the message names a place, the brain saves with `add_items` at once and never asks to confirm it; `need_place` is only for a missing place.
- One language per reply: items and places saved in another language are named naturally in the reply language (what is stored does not change).
- Any message that asks to reverse the member's last change, in any language and wording, is an `undo` action.
- On timeout or error, `think` throws; agent.js sends a short "try again" reply.
- Model id comes only from the env var `AI_MODEL`. It is never written in the code or in committed files.

## Media contract (src/media.js)

```js
export async function saveInbound(part, { db, homeId, dataDir })
  // part = { id, url, mime, size, filename } from linq.parseInbound
  // downloads (max 10 MB, 15 s timeout), stores DATA_DIR/photos/<homeId>/<photoId>.<ext>
  // -> { photoId, path, mime, size, isImage }
export async function loadForModel(photoId, { db })
  // -> { data: Buffer, mime } in a format the model accepts (jpeg, png, webp, gif)
  // HEIC: decided after the first live test; until then throw an Error with code 'NEEDS_CONVERSION'
export async function toOutboundPart(photoId, { db })
  // uploads the file to Linq once (POST /v3/attachments, see Linq docs), caches the attachment id
  // until it expires -> { type: 'media', attachment_id }
```

- Photos are private: never a public URL, never served by our web server in v1.
- media.js may create its own cache table (`photo_uploads`) on the `db` it is given.

## Rules for every change

- Node 22, ESM, no TypeScript, no build step. Only extra dependency allowed: `@anthropic-ai/sdk`.
- No em or en dash characters in any file.
- No secrets, phone numbers or real personal data in code, tests or logs.
- `npm test` passes before a change is handed over.
