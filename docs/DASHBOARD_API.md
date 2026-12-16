# Owner dashboard API (contract for the dashboard UI)

This is the spec the dashboard page is built from. The server side is finished and tested; there is no UI in this repo yet. The page is served at `GET /home` from `public/home.html` (a 404 until that file exists), and it talks to the endpoints below with `fetch`. Everything is JSON. No cookies or tokens are ever visible to the page's JavaScript except the one-time token in the URL fragment.

Field names in this document are exact. Times are epoch milliseconds (numbers). Contacts are never sent, only hints such as `***14`.

## 1. The flow in one picture

1. The owner texts the bot `dashboard` (or `settings`, or the word in German, Spanish, French or the fifth language). Only the owner gets a link.
2. The bot replies with `https://<site>/home#t=<token>`. The token is after the `#`, so it never reaches a server log or a referrer. It is 43 characters of base64url, works once, and lives 15 minutes.
3. The page loads. Its script reads `location.hash`, takes the token out of `#t=...`, and at once removes the fragment with `history.replaceState(null, '', location.pathname)`.
4. The page calls `POST /api/home/session {"token": "..."}`. The server answers `200` and sets the `home_session` cookie (HttpOnly, Secure, SameSite=Strict, 2 hours). The token is now used up.
5. The page calls `GET /api/home` and renders everything. All later calls just send the cookie (same origin, so `fetch` needs no options except `credentials: 'same-origin'`, which is the default).
6. After 2 hours, or after `POST /api/home/logout`, every call answers `401`. The page then shows the "session ended" state (section 7).

There is no way to log in with a password, and no way to extend a session: the owner texts `dashboard` again for a new link.

## 2. Conventions

- Same origin only. The server sends no CORS headers; do not call it from another origin.
- **Every request that is not a `GET` must send `Content-Type: application/json`**, also `DELETE` and calls with no body (then send no body, or `{}`). Anything else is answered `415 {"error": "unsupported_media_type"}`. With the SameSite=Strict cookie this is the CSRF guard: a form or a cross-site request cannot set that header.
- Bodies are JSON objects, at most 20,000 bytes. Not JSON, or not an object: `400 {"error": "invalid_json"}`. Too big: `413 {"error": "body_too_large"}`.
- Errors are always `{"error": "<code>"}` (some add fields, listed per endpoint). Codes are lowercase with underscores and never change wording; show your own text for them.
- Every answer has `Cache-Control: no-store`.
- Ids: members, items and join requests are UUID strings; invites are integers (sent as numbers, used as digits in the URL). An id that does not exist, or belongs to another home, or is not well formed, is the same `404 {"error": "not_found"}`.
- The language codes are `en`, `de`, `es`, `fr` and `ar`. Take the list to show from `languages[]` of `GET /api/home` and never hard-code it (section 5).

### Error codes

| Status | `error` | When |
|---|---|---|
| 400 | `invalid_json` | body is not a JSON object |
| 400 | `invalid_contact` | invite contact is not a phone number or e-mail |
| 400 | `invalid_lang` | language code not supported, or `preferred_lang` missing or not a string or null |
| 400 | `already_member` | the invite contact already is a member of a home |
| 400 | `too_many_invites` | the home already has 50 open invites |
| 400 | `invalid_body` | a field has the wrong type (for example `name`, or a right that is not `true` or `false`) |
| 400 | `invalid_name` | `display_name` of a member is not a usable name (more than 40 characters, a number, an address, two lines, markup) |
| 400 | `cannot_change_owner` | `PATCH` of `can_delete` or `can_erase` on the owner (the owner always has both) |
| 400 | `cannot_remove_owner` | `DELETE` of the owner member |
| 400 | `invalid_place` | `PATCH` of an item: `place` is missing, empty or over 200 characters, or `from` is not a string |
| 400 | `invalid_session` | demo only: no valid session id |
| 400 | `invalid_room` | moving day: `room` of a box is missing, empty or not a string (a long one is cut to 60 characters) |
| 400 | `invalid_things` | moving day: `things` or `add` is not a list of at most 40 strings |
| 401 | `invalid_token` | the magic link token is unknown, used, expired or malformed (all the same answer) |
| 401 | `unauthorized` | no session, session expired, or the owner left the home. The server also clears the cookie |
| 403 | `owner_only` | the session's member is no longer the owner of the home |
| 404 | `not_found` | unknown route, or an id that is not in this home |
| 405 | `method_not_allowed` | known path, wrong method |
| 409 | `not_pending` | approve or deny of a join request that is not pending; the answer also has `"status"` |
| 409 | `place_changed` | `PATCH` of an item: it is not at `from` any more; the answer also has `"place"`, where it is now |
| 409 | `nothing_to_undo` | `POST /api/home/undo`: there is no last change |
| 409 | `nothing_saved` | `POST /api/home/export` of a home with no things |
| 409 | `name_taken` | `POST /move/boxes`: a box of the move already has that name (capitals and extra spaces do not matter) |
| 409 | `too_many` | `POST /move/boxes`: the move already has 100 boxes |
| 409 | `changed` | `PATCH` or `DELETE` of a box: somebody changed it since the page read it (its `version` is not the one sent); nothing was changed, the answer also has `"box"`, the box as it is now |
| 409 | `not_allowed` | `PATCH` or `DELETE` of a box: that step is not possible now (more than one state at a time, a thing added to an unpacked box, a thing that is not in the box, removing a box that has arrived); nothing was changed, the answer also has `"box"` |
| 413 | `body_too_large` | body over 20,000 bytes |
| 415 | `unsupported_media_type` | a state-changing request without `Content-Type: application/json` |
| 429 | `too_many_requests` | rate limit; the `Retry-After` header has the seconds. On `export` the answer also has `"scope"`: `home`, `session`, `ip` or `day` |
| 500 | `server_error` | unexpected failure |
| 502 | `render_failed` | `export`: the Luxor sandbox could not make the PDF |
| 503 | `not_configured` | `export`: the server has no Luxor key |
| 503 | `busy` | `export`: all sandbox places are taken; `Retry-After: 20` |
| 504 | `render_timeout` | `export`: the sandbox took too long |

## 3. Routes

| Method | Path | What |
|---|---|---|
| POST | `/api/home/session` | trade the magic link token for the session cookie (no cookie needed) |
| POST | `/api/home/logout` | end the session |
| GET | `/api/home` | everything the page shows |
| POST | `/api/home/invites` | add a contact in advance |
| DELETE | `/api/home/invites/:id` | remove an invite |
| POST | `/api/home/requests/:id/approve` | let a requester in now |
| POST | `/api/home/requests/:id/deny` | refuse a requester |
| PATCH | `/api/home/members/:id` | set a member's default language |
| DELETE | `/api/home/members/:id` | remove a member |
| DELETE | `/api/home/items/:id` | delete an item |
| PATCH | `/api/home/items/:id` | move an item (the live map) |
| POST | `/api/home/undo` | take back the owner's last change |
| GET | `/api/home/photos/:id` | the photo of an item (`:id` is the item id) |
| POST | `/api/home/export` | the home list as a PDF, made in a Luxor sandbox (section 6) |
| GET | `/api/home/move` | moving day: the boxes of the move and the boxes already saved (section 6) |
| POST | `/api/home/move/boxes` | add a box |
| PATCH | `/api/home/move/boxes/:id` | change a box: its state, room, fragile mark, things (checked against its `version`) |
| DELETE | `/api/home/move/boxes/:id` | take a box out of the move (only while planned or packed) |
| DELETE | `/api/home/move` | the move is over: the boxes are gone, the things keep their places |

Demo twin (section 8), only when the server runs with `DEMO_API=1`:

| Method | Path |
|---|---|
| GET | `/api/demo/home` |
| POST | `/api/demo/home/invites` |
| DELETE | `/api/demo/home/invites/:id` |
| POST | `/api/demo/home/requests/:id/approve` |
| POST | `/api/demo/home/requests/:id/deny` |
| PATCH | `/api/demo/home/members/:id` |
| DELETE | `/api/demo/home/members/:id` |
| DELETE | `/api/demo/home/items/:id` |
| PATCH | `/api/demo/home/items/:id` |
| POST | `/api/demo/home/undo` |
| GET | `/api/demo/home/photos/:id` (always 404, the sandbox has no photos) |
| POST | `/api/demo/home/reset` |
| POST | `/api/demo/home/export` (2 an hour per session) |
| GET | `/api/demo/home/move` (the first read of a sample home makes its sample move) |
| POST | `/api/demo/home/move/boxes` |
| PATCH | `/api/demo/home/move/boxes/:id` |
| DELETE | `/api/demo/home/move/boxes/:id` |
| DELETE | `/api/demo/home/move` |

## 4. Session

### POST /api/home/session

Request:

```json
{ "token": "Zk3v...43 characters...Q" }
```

Answer `200`, with `Set-Cookie: home_session=<43 chars>; HttpOnly; Secure; SameSite=Strict; Path=/api/home; Max-Age=7200`:

```json
{ "ok": true, "expires_at": 1800007200000 }
```

Errors: `401 invalid_token` (never a cookie), `415`, `429 too_many_requests`. The exchange is limited to 10 tries per address per 10 minutes, wrong ones included, and the token is checked only when the limit allows it.

`expires_at` is when the session ends. The page can show a countdown or simply wait for a `401`.

### POST /api/home/logout

Body `{}`. Answer `200 {"ok": true}` and clears the cookie. Works also when there is no session.

## 5. Read: GET /api/home

Needs the session cookie. Answer `200`, exactly these top-level keys:

```json
{
  "home": { "name": null, "invite_code": "MAPLE-42" },
  "me": { "member_id": "5f0c...", "role": "owner" },
  "languages": [
    { "code": "en", "label": "English" },
    { "code": "de", "label": "German" },
    { "code": "es", "label": "Spanish" },
    { "code": "fr", "label": "French" },
    { "code": "ar", "label": "Arabic" }
  ],
  "members": [
    { "id": "5f0c...", "display_name": "Member 1", "name": null, "number": 1, "hint": "***01", "role": "owner",
      "lang": "en", "preferred_lang": null, "joined_at": 1800000000000, "can_delete": true, "can_erase": true },
    { "id": "9a41...", "display_name": "Anna", "name": "Anna", "number": 2, "hint": "***42", "role": "member",
      "lang": "de", "preferred_lang": "de", "joined_at": 1800000100000, "can_delete": true, "can_erase": false }
  ],
  "invites": [
    { "id": 3, "hint": "***07", "name": "Grandpa", "lang": "es", "created_at": 1800000200000, "can_delete": true, "can_erase": false }
  ],
  "requests": [
    { "id": "c3d2...", "hint": "***31", "created_at": 1800000300000, "expires_at": 1800001200000, "status": "pending" }
  ],
  "items": [
    { "id": "e710...", "name": "Cordless drill", "place": "basement, red toolbox", "description": "with two batteries",
      "has_photo": false, "saved_by": "Anna", "updated_at": 1800000400000,
      "held_by": "Tom", "held_since": 1800000200000, "count": 2, "secret": null }
  ],
  "export_ready": true
}
```

Field notes:

- `home.name` is `null` today. `home.invite_code` is the code people text as `JOIN <code>`; show it with a copy button. Never show it as a login.
- `me` is the owner using the page (`role` is always `"owner"` for a valid session).
- `members`: oldest first, the owner first. `display_name` is always a non-empty string, the label to show: the member's name (given by them in chat, by an invite, or by the owner here), else `Member N`; two members with the same name get their number added (`Tom (#2)`) so the list never shows two people alike. `name` is the name itself as it was given, or `null` when there is none: use it to fill the edit field. `number` is the member's number in the home, given when they joined and never changed (`Member 3` stays 3 when somebody else is removed). `can_delete` (may remove single things in chat) and `can_erase` (may erase the whole home) are what the owner allowed; the owner always has both (`true`, and they cannot be changed). These two are only in this owner-only answer. `hint` is a short mask of the contact, or `null` for a member who has not written since the hint existed. `lang` is the last detected language (can be a regional code such as `de-DE`, or `null`), `preferred_lang` is the default the owner set (a code, or `null` for "none").
- `invites`: open invites, oldest first. `name` can be `null`. `lang` is the default language of that person. `can_delete` and `can_erase` are what that person will be allowed once they write (copied to the member then).
- `requests`: join requests created in the last 24 hours, newest first. `status` is one of `pending`, `approved`, `expired`, `locked`, `denied`. A request past its `expires_at` is already `expired` here, even before anyone touched it. The 4-digit code is never sent. Only `pending` rows can be approved or denied.
- `items`: newest change first, at most 500, deleted ones excluded. `has_photo` tells whether `GET /api/home/photos/<item id>` has an image. `saved_by` is a member's `display_name`, or `"Someone"` when that member was removed.
- `items[].held_by`, `held_since`, `count` (item tracking, always present): `held_by` is who has the thing right now, as the member said it (free text, or the member's own name), or `null` when it is at its place; `held_since` is the epoch milliseconds since then, `null` together with `held_by`. `place` stays where the thing belongs while someone has it. It is `""` (empty string, never `null`) for a thing that was lent before it was saved and has no home place yet; show it as "No place given" (and never as "it belongs at: ..."). `count` is how many there are, a whole number from 0 (none left, the item is still saved) or `null` when nobody counts it: show 0 as "0", never as nothing. Both are read-only here (they are set by chat). Old items have `null` in all three.
- `items[].secret` (always present): `null` for an ordinary thing. A thing kept secret from somebody at home is only in the list of the people who may see it (the member who keeps it, and everybody it is not kept from), and then it is `{ "from": ["Mia"], "until": "2026-12-26", "mine": true }`: `from` are the display names it is kept from (`[]` = everybody but the member who keeps it), `until` is the last secret day as `YYYY-MM-DD` (`null` = until the member opens it), `mine` is `true` for the member who keeps it (the only one who may open it). The owner of the home has no special right: a thing kept secret from the owner is not in the owner's list at all, and its id answers `404 not_found` in `DELETE /api/home/items/:id`, `PATCH /api/home/items/:id` and `GET /api/home/photos/:id`.
- `export_ready`: `true` when this server can make the home list PDF (it has a Luxor key). When `false`, hide the export button.
- `languages`: the codes the language pickers may offer, with English labels, in a fixed order. Use it for the invite language and the member default language pickers, and to turn a `lang` or `preferred_lang` code into a label. The server may leave a code out (the setting `HIDDEN_LANGS`). A code that is left out of `languages` can still appear in `members[].lang`, `members[].preferred_lang` and `invites[].lang`: it is only left out when nobody in this home uses it, so a picker always has an entry for every code on screen. If a code is somehow not in the list, show the raw code.

## 6. Changes

All need the session cookie and `Content-Type: application/json`. They only touch the home of the session.

### POST /api/home/invites

Add a contact so that their first message puts them into the home by itself, with their default language. A new invite for the same contact replaces the older one.

```json
{ "contact": "+49 151 2345 6789", "lang": "de", "name": "Oma" }
```

`contact` is a phone number (any common formatting) or an e-mail. `lang` must be a supported code (any of the five, whatever `languages` lists). `name` is optional (up to 60 characters; it becomes the person's display name). `can_delete` and `can_erase` are optional booleans: what the person may do once they are in (defaults `true` and `false`; an invite made before they existed has the defaults).

Answer `201`:

```json
{ "ok": true, "invite": { "id": 4, "hint": "***89", "name": "Oma", "lang": "de", "created_at": 1800000500000, "can_delete": true, "can_erase": false } }
```

Errors (all `400`): `invalid_contact`, `invalid_lang`, `already_member`, `too_many_invites`, `invalid_body` (also for a right that is not a boolean). The contact itself is never returned or stored, only its hint.

### DELETE /api/home/invites/:id

`200 {"ok": true}`, or `404 not_found`.

### POST /api/home/requests/:id/approve

Body `{}`. The requester joins the home now (their own empty home, if they had one, is deleted). The server also sends two texts: the requester gets the "you're in" text, the owner gets "(name or hint) joined your home." with a short note that what the person may delete or erase can be changed in the dashboard. Both in the person's own language; the person's welcome also asks for their name once, when they have none.

```json
{
  "ok": true,
  "request": { "id": "c3d2...", "hint": "***31", "created_at": 1800000300000, "expires_at": 1800001200000, "status": "approved" },
  "notified": { "requester": true, "owner": true }
}
```

`notified` says whether each text could be sent; the approval stands either way (show a small note when one is `false`). Errors: `404 not_found`, `409 {"error": "not_pending", "status": "expired" | "locked" | "approved" | "denied"}`. After a `409`, reload `GET /api/home`.

### POST /api/home/requests/:id/deny

Body `{}`. The requester gets a neutral text ("the owner did not approve your request") and cannot ask this home again for an hour.

```json
{
  "ok": true,
  "request": { "id": "c3d2...", "hint": "***31", "created_at": 1800000300000, "expires_at": 1800001200000, "status": "denied" },
  "notified": { "requester": true }
}
```

Same errors as approve.

### PATCH /api/home/members/:id

Change one or more settings of a member. At least one key must be present, and everything is checked before anything is written (a bad value changes nothing).

```json
{ "preferred_lang": "es", "display_name": "Anna", "can_delete": true, "can_erase": false }
```

- `preferred_lang`: the language the bot answers the member in when their message has no clear language; `null` clears it.
- `display_name`: the member's name, set or corrected by the owner. The same rules as a name given in chat: one line, 1 to 40 characters, with a letter, not a number or an address; spaces and quotes around it are removed. `null` or an empty text clears it (the member is `Member N` again). A bad one is `400 invalid_name`.
- `can_delete`, `can_erase`: booleans. `can_delete` lets the member remove single things in chat (on by default; undo of their own save always works). `can_erase` lets them erase the whole home ("forget everything", then YES): off by default, and the UI should say in one clear sentence what turning it on means. Both are read from the database at the moment of the action, so a change counts at once, also for an erase question that is already open. On the owner they are `400 cannot_change_owner`. Anything that is not a boolean is `400 invalid_body`. When somebody who is not the owner erases the home, the owner gets a message with that person's name.

Answer `200 {"ok": true, "member": { ...the member object of GET /api/home... }}`. Errors: `400 invalid_lang` (also when none of the keys is present), `400 invalid_name`, `400 invalid_body`, `400 cannot_change_owner`, `404 not_found`.

### DELETE /api/home/members/:id

Removes a member from the home. Never the owner (`400 cannot_remove_owner`). Their items stay. That person's next message starts a new home of their own, like any stranger. Answer `200 {"ok": true}`. Ask for confirmation in the UI first.

### DELETE /api/home/items/:id

Deletes an item for everybody (the bot no longer finds it). Answer `200 {"ok": true}`. Ask for confirmation first. It does not change the owner's own "undo" in chat.

### PATCH /api/home/items/:id

Moves an item: `{"place": "car", "from": "basement, red toolbox"}`. `from` is the place the page showed when the person picked the thing up. If the thing is somewhere else by now (somebody texted a newer place), nothing is changed and the answer is `409 {"error": "place_changed", "place": "attic"}`: ask the person, and send again without `from`, or with the new one, to move it anyway. Answer `200 {"ok": true, "place": "car"}`. It is an ordinary move: whoever had the thing no longer has it, and "undo" takes it back.

### POST /api/home/undo

Takes back the owner's last change, the same step as the word "undo" in chat. Body `{}`. Answer `200 {"ok": true}`, or `409 nothing_to_undo`. The map offers it only right after a move.

### GET /api/home/photos/:id

`:id` is the item id. Answers the image bytes with the right `Content-Type` and `Cache-Control: private, no-store`. Without a valid session of this home it is `401` or `404`. Use it as `<img src="/api/home/photos/<item id>">` (the cookie is sent for an image on the same origin). An item with `has_photo: false`, or one of another home, is `404`.

### POST /api/home/export

Makes the PDF of everything the home saved (grouped by place, with photos, who saved it and when) and answers **the PDF itself**, not JSON. Takes 10 to 40 seconds, so the page shows progress and waits (give it up to about 3 minutes). Body `{}`, or `{"lang": "de"}` to choose the language of the words in the file (one of the five codes; default: the owner's default language, then the last one used, then English; an unknown code is `400 invalid_lang`).

Success: `200`, `Content-Type: application/pdf`, `Content-Disposition: attachment; filename="home-list-YYYY-MM-DD.pdf"`, `Cache-Control: no-store`, `X-Content-Type-Options: nosniff`, and three proof headers from the sandbox run: `X-Luxor-Session` (the sandbox session id), `X-Luxor-Chrome` (the Chrome version it reported), `X-Luxor-Render-Ms` (milliseconds for the whole run). The same session id and Chrome version are printed in the footer of the PDF.

Errors are JSON as usual: `409 nothing_saved` (empty home, nothing is counted), `429 too_many_requests` with `scope` and `Retry-After` (3 lists an hour per home; `day` means the daily cap of the whole app, `LUXOR_DAILY_CAP`, is used up), `503 not_configured` (no `LUXOR_API_KEY`), `503 busy` (`Retry-After: 20`), `504 render_timeout`, `502 render_failed`. There is never a made-up file: when the sandbox cannot make the PDF the answer is one of these errors. Show your own plain text for each. The demo twin has the same answers with its own limits (section 8).

### Moving day: `/api/home/move` (page: `GET /move`)

The boxes of a move. A box goes `planned`, `packed`, `arrived`, `unpacked`, and its things follow it: when it arrives they are at `<room>, <box name>`, when it is unpacked they are at `<room>`, so "where are the plates?" answers the box before and the kitchen after. It is the same rule as the chat words ("box 3 arrived"), so a page and a chat message can never disagree. Nobody's `held_by` changes. A box is a row of its own (`move_boxes`); its things are the saved things whose place ends in the box's name, so a thing texted into "Box 3" is in the box without any bookkeeping.

**`GET /api/home/move`** answers `200`:

```json
{
  "boxes": [
    { "id": "<uuid>", "name": "Box 1", "room": "Kitchen", "state": "arrived", "fragile": true,
      "things": [{ "id": "<item id>", "name": "plates" }], "version": 3, "by": "Anna", "mine": false, "at": 1790000000000 }
  ],
  "found": [{ "name": "Box 2", "place": "attic", "things": 2 }]
}
```

`boxes` are in natural order of the name ("Box 2" before "Box 10"). `things` are only what the owner may see (a secret kept from them is not listed and not counted); an unpacked box has `things: []` because its things are now simply in the room. `by` is the name of the member who changed the box last (or `null`), `mine` is true when that was the reader, `at` the time of that change in milliseconds. `found` are the boxes the home had saved before the move (a place like "attic, box 2" with things in it) that are not part of the move yet, with the number of things, so the page can offer to take them along: add a box with the same `name` and it takes them with it.

**`POST /api/home/move/boxes`** adds a box. Body `{"room": "Kitchen", "name"?: "Fine china", "fragile"?: true, "things"?: ["plates", "glasses"]}`. `room` is needed (60 characters at most, longer is cut). Without `name` the box is the next free "Box N" (free among the boxes and the saved things and places too). Names are unique in the move, however they are written. `things` (at most 40) are saved at the box. Answer `201 {"box": {...}}`. Errors: `400 invalid_room`, `invalid_name`, `invalid_things`, `invalid_body`; `409 name_taken`, `409 too_many` (100 boxes).

**`PATCH /api/home/move/boxes/:id`** changes one box. Body `{"version": <the version the page saw>, ...}` plus any of `state`, `room`, `fragile`, `add` (a list of things to save in the box) and `remove` (the id of a thing of the box to delete). `version` is always needed (`400 invalid_body` without it). One request is all or nothing and is one version step. A state is one step forward or one step back; the same state as now is ignored; two steps in one request are `409 not_allowed`. One step back puts back only the things that are still where that step put them (a thing somebody moved since is left alone). A new `room` of a box that has arrived moves its things along. Answer `200 {"box": {...}}`. Another `version` is `409 {"error": "changed", "box": {...}}`: nothing was changed, show the box as it is and let the person decide. `404 not_found` for an id that is not in this home.

**`DELETE /api/home/move/boxes/:id`** with `{"version": n}` takes the box out of the move, only while it is `planned` or `packed` (else `409 not_allowed`). Its things stay where they are. Answer `200 {"ok": true}`; `409 changed` as above.

**`DELETE /api/home/move`** ends the move: every box is gone and the things keep the places they have. Answer `200 {"ok": true}`.

The chat can take the last box step back with the word "undo" (one step for everything one message moved); the page's own changes are not in "undo". The sample home (section 8) gets its sample move the first time `GET /api/demo/home/move` is read.

## 7. States the UI must show

1. **Loading**, then the dashboard.
2. **Link used up or expired** (`POST /api/home/session` gives `401 invalid_token`, or there is no `#t=` in the URL): "This link has expired or was already used. Text `dashboard` to the bot for a new one." Do not retry the exchange.
3. **Session ended** (any call gives `401 unauthorized`): same message, plus a "your session ended" wording. Clear everything on screen. A `403 owner_only` means the owner role moved to someone else: say that only the owner can use the dashboard.
4. **Rate limited** (`429`): "Too many tries, wait a moment", using `Retry-After`.
5. **Empty home**: `members` has just the owner, `invites`, `requests` and `items` are empty. Show the invite code and how to add the first item ("text the bot a photo and where it is") and how to invite someone.
6. **Pending request**: `status: "pending"` with the hint, how long is left (`expires_at - now`), Approve and Deny buttons. After a `409 not_pending`, reload.
7. **Expired request**: `status: "expired"`, greyed, no buttons: "ran out, they can ask again".
8. **Locked request**: `status: "locked"`: "too many wrong codes, blocked for an hour". No buttons.
9. **Approved and denied requests**: shown as history, no buttons.
10. **Invites**, each with its language label (from `languages`, with the raw code as fallback), an optional name and the hint. Add form: contact, language (a picker built from `languages`), optional name; show `invalid_contact`, `invalid_lang`, `already_member` and `too_many_invites` in plain words.
11. **Members**: owner marked, each with the default language picker (with a "none" entry that sends `null`), and a Remove button for everyone but the owner.
12. **Items**: name, place (`""`: "No place given"), description, who saved it and when, "With <person> since <date>" when `held_by` is set, and "Count: <n>" when `count` is a number (zero too). **With a photo** (`has_photo`): a thumbnail from the photo route. **Without a photo**: no image, no broken frame. A Delete button with a confirmation. An empty item list is its own state.
13. **Approve or deny whose message did not go out** (`notified` has a `false`): "approved, but the text to <person> could not be sent".
14. **Offline or server error** (`500` or no network): a retry button; never claim a change worked.

## 8. The demo version (for judges, no phone, no login)

Only when the server runs with `DEMO_API=1`; otherwise every `/api/demo/home...` route is `404 {"error": "not found"}`.

- Same routes and the same JSON as above under `/api/demo/home`, except there is no `session` or `logout` route (no login), and `POST /api/demo/home/reset` exists.
- Which home: the web tester's session id (the one that `POST /api/brain` already uses, kept in the page's `localStorage`). Send it in the `X-Demo-Session` header, or as `?session=<id>` (for example for an `<img>`). The id must match `^[A-Za-z0-9_-]{8,40}$`, else `400 invalid_session`. The dashboard and the web tester share that home, so what the tester saves shows in `items`.
- The home is made on first use and holds 8 sample items (no photos), the visitor as owner, one sample member (`Anna`, German), one invite, and three sample join requests: one `pending`, one `expired`, one `locked`. Nobody is behind them. Approve and deny only change the state (`notified` is `{"requester": false, "owner": false}`); a `pending` sample request that ran out is renewed on the next read, so the state can always be shown. `POST /api/demo/home/reset` throws the home away and builds it again; it answers with the same body as `GET /api/demo/home`.
- Nothing is ever sent to a phone. Homes disappear 24 hours after they were made.
- The sample move: the first `GET /api/demo/home/move` of a sample home makes eight boxes (Box 1 to Box 8 in all four states, two of them fragile, made by the visitor and `Anna` minutes apart). A name the sample home already uses (it keeps things in "attic, box 2") is skipped for the next free number, so the sample "Box 2" is called "Box 9" and `found` offers the saved "Box 2". The move is made once per home: after `DELETE /api/demo/home/move` it does not come back, after `POST /api/demo/home/reset` the next read makes a fresh one. The sample move is not in anybody's "undo".
- `languages[]` always leaves out the codes of `HIDDEN_LANGS`, even when a sample member uses one. The validation of invites and member languages is unchanged: any of the five codes is still accepted.
- `house_ready` (the demo snapshot only, the real one has no such field): `true` when `POST /api/demo/house` can run (a Luxor key and snapshot are set and `LUXOR_HOUSE_DAILY_CAP` is not 0). When `false`, hide the "Draw this house" button. That route is not part of the dashboard API: it answers one JSON line per step (`application/x-ndjson`) and is described in `docs/LUXOR.md` and `docs/ARCHITECTURE.md`.
- The export button (`POST /api/demo/home/export`) runs a real Luxor sandbox for the sample home's items. Its own limits: 2 lists an hour per session, 6 an hour per address, and the shared daily cap. The sample home has no photos.
- The demo is rate limited like `/api/brain` but with its own budget, because it calls no model: 120 requests per address per 10 minutes, 600 per session per UTC day, 5000 per UTC day for everyone. Over the limit: `429 too_many_requests` with `Retry-After`.

## 9. Server settings that matter here

| Setting | Effect |
|---|---|
| `PUBLIC_URL` | the address in the link the owner is texted (`<PUBLIC_URL>/home#t=...`). Without it the bot sends only the relative part and says so |
| `HIDDEN_LANGS` | comma separated codes (for example `ar`) left out of `languages[]` unless someone in that home already uses the code. Empty shows all five |
| `DEMO_API=1` | turns on `/api/demo/home...` (and `/api/brain`) |
| `LUXOR_API_KEY` | lets `export` make PDFs in a Luxor sandbox. Without it `export` is `503 not_configured`. `LUXOR_SNAPSHOT_ID` makes it fast, `LUXOR_DAILY_CAP` limits it (`docs/LUXOR.md`) |

## 10. Security notes for the page

- Do not put the token anywhere but the exchange request, and remove it from the address bar before anything else runs. No analytics or third-party script on this page.
- Never log or display the session; it is an HttpOnly cookie the script cannot read.
- Send `Referrer-Policy: no-referrer` on the page (the server does when it serves `public/home.html`).
- Treat every string from the API as text, never as HTML (names, places and descriptions are written by people).
