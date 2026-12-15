# Architecture v1 (contract between modules)

This file is the contract the modules are built against. Change it first, then the code.

## Flow

```
Linq webhook -> src/server.js (verify signature, dedupe event, answer 200 fast)
             -> src/inbound.js coalesce (2 s) -> src/voice.js (audio parts become text; no audio: straight through)
             -> src/agent.js handleInbound(msg, deps)    (async, after the 200)
             -> returns { parts, summary, notify?, followUp? }
             -> src/linq.js sendToChat(chatId, parts)           (the reply)
             -> then each notify entry to its own chat           (for example: the owner is told someone asks to join)
             -> then the followUp job, when there is one         (the home list PDF, made in a Luxor sandbox, sent when it is ready)

Owner dashboard (no webhook): browser -> src/server.js -> src/home-api.js (cookie session) -> src/core/dashboard.js, src/core/joins.js
Operator stats (ADMIN_NUMBERS): text "admin" -> agent.js (before the brain) -> one-time link; browser -> src/server.js -> src/admin-api.js (cookie session) -> src/core/admin.js (counts only)
                              approve / deny -> src/deliver.js deliverReply(chatId, parts) through an injectable sender
```

- A photo with a caption arrives as two `message.received` events about a second apart, in either order. `inbound.js` buffers the parts per chat and sender and merges them into one message (text joined with a line break, photos concatenated, ids from the first part) once no part has come for `COALESCE_MS` (default 2000), or `COALESCE_MAX_MS` (default 5000) after the first part at the latest; 0 turns the waiting off. One chat is handled one turn at a time (the next batch waits until the previous reply is sent, so replies keep their order); chats do not wait for each other. A group chat is never buffered.
- A voice message (an iPhone voice memo, an audio attachment) is turned into text before the agent sees it. `inbound.js` calls `voice.prefetch(msg)` when the part arrives, so the download and the transcription run during the coalesce wait, and `voice.handle(msg, next)` when the batch is handled: it joins the typed text and the transcript (typed first, photos kept, audio parts removed) and calls the agent with that, so voice does everything text does. When it cannot (voice off, a limit, too long, a failure, nothing heard) the person gets one fixed line in the five languages and the agent is not called for it. A spoken yes never confirms "forget everything" (the person is asked to type it). The transcript is never logged and never written to the turns mirror. Details: the "Voice messages" section below and `docs/LUXOR.md`.
- `reply.notify` is a list of `{chatId, parts, summary}`: messages for other chats, sent after the main reply by `inbound.js`. Each one waits behind whatever its own chat is still sending (replies keep their order) but is never part of the sender's queue, so two chats can notify each other without waiting in a circle. A notification that fails is logged by status only (`[notify] who=<pseudonym> failed: HTTP <status>`) and never loses the main reply; if the main reply fails, the notifications are still sent. Notifications are not written to the public turns mirror (they can hold a one-time code), and their `summary` hides the code. A normal one logs the same line as a reply: `[turn] who=<pseudonym of the chat> dir=out len=<n> media=0 ms=<n>`.
- `reply.followUp` is `{chatId, job, cancel}` for work that takes too long for the 15 second rule (only the home list PDF, about 30 s). `inbound.js` sends the main reply (a short note) first, then starts `job()` outside the chat's queue, so the chat keeps answering other messages. `job` resolves to `{parts, summary, ifSendFails?}`: the message to send when it is done (the PDF as one media part, or one honest text when it could not be made). That message waits its turn behind whatever the chat is still sending, so replies keep their order. If sending it fails, `ifSendFails` (a short text) is sent instead. If the main reply could not be sent, the job is not started and `cancel()` gives back what it reserved (a list slot). Log lines: `[turn] ... dir=out ... media=1` for the PDF, `[followup] who=<pseudonym> job failed|send failed: <reason>`, never a file name, an id or a document. The follow-up message is not written to the public turns mirror.
- Linq waits 10 s for the 200 and delivers at least once: server.js already dedupes by event id.
- The whole reply must reach the user in under 15 s. Brain timeout: 10 s. (The home list PDF is the one exception: its note is immediate, the PDF follows by `reply.followUp`.)
- Linq rule: no two text parts in a row. Agent replies are one text part, then 0 to 3 media parts.
- A send with media right after an upload can fail with Linq error 2007 (attachment not ready): `sendToChat` waits 2.5 s and retries, at most 2 times. Errors carry `status` and the parsed `body`.
- `deps.uploadsEnabled` (server.js sets it when `LINQ_API_KEY` is set): photos saved on items are uploaded in the background so the later reply with the photo is fast.
- **Several photos in one message** (agent.js `takePhotos`): the image parts of the message are numbered 1, 2, 3 ... in arrival order, and only the first 6 (`MAX_PHOTOS_PER_MESSAGE`) are used; the reply then adds one short sentence asking for the rest in a second message. The 6 are downloaded and stored in parallel (`saveInbound` each, the `photos` rows written one after the other), read for the model in parallel (`loadForModel`), and all sent to the brain in the same single call, each after a `Photo N:` label. A photo that fails (download, HEIC, too large for the model, not an image) is left out and keeps its number, so the numbers have gaps; the others are still saved, and the reply names the numbers that could not be read (`COPY.photosUnreadable`). Only when no photo can be read are the old answers used (retry text, HEIC text, help text). A photo that was stored but not readable for the model can still be linked to items by its number. The log says `[agent] photo <n> failed: <code>`, never a text, a number or a picture.
- Size guard for the model request (`src/model-limits.js`, sources written there): the API refuses an image over 10 MB of base64 (`MAX_IMAGE_B64`, first party API; 5 MB on Bedrock) or over 8000 px on a side (`MAX_IMAGE_SIDE`) and a whole request over 128 MB (413). Our own caps are stricter: 6 photos and 40 MB of base64 for all images of one request (`MAX_IMAGES_B64_TOTAL`, to keep the upload inside the 10 s brain budget). A photo over the per-image limit is `TOO_LARGE_FOR_MODEL` in `loadForModel`; photos are added in order, and one that would push the request past the total is left out of the call (it stays stored and linkable) and named as not read. `brain.think` checks the same limits again and throws `INVALID_INPUT` before any network call.

## Modules and owners

| File | Owner | What |
|---|---|---|
| `src/store.js` | core | SQLite connection (`export const db`), schema for homes, members, items, history, photos, pending, undo; `openDb` (key check, migration, `secure_delete`), the turns mirror (`insertTurn`, `publicTurns`) and its 7 day retention |
| `src/core/crypto.js` | core | `DATA_KEY`: parsing, AES-256-GCM sealing of one field, `ENCRYPTED_COLUMNS`, transparent decryption of statement results (`StatementSync.columns()`), `seal(db, 'table.column', value)` for writers. `docs/PRIVACY.md` |
| `src/core/protect.js` | core | at open: the stored key check (`DATA_KEY does not match the data`), the one transaction that seals plain values, the compaction (`VACUUM`) after a migration, plain photos to `.enc` |
| `src/core/photo-files.js` | core | photo files on disk: `writePhotoFile`, `readPhotoBytes` (decrypts in memory), `encryptExistingPhotos`. The only code that opens a photo file |
| `src/core/numbers.js` | core | a comma separated list of numbers and e-mails (`MIRROR_NUMBERS`) as sender hashes: `parseNumbers`, `hashNumbers`, `createNumberMatcher` |
| `scripts/new-data-key.mjs` | core | prints a fresh `DATA_KEY`; `--env` adds it to `.env` without printing it |
| `src/core/homes.js` | core | homes, members, invite codes, moving a member into a home (`moveMemberToHome`, no approval: only trusted code calls it), removing a member, the owner lookup, a member's preferred language, the names people go by (`memberNames`: the name or "Member N", numbers that never change, equal names told apart; `setMemberName`, the name question state) and what a member may do (`canDelete`, `canErase`, `setMemberRights`) |
| `src/core/names.js` | core | `cleanPersonName`: the one rule for a name, for the brain's `set_my_name` and the owner's edit in the dashboard |
| `src/core/joins.js` | core | joining a home with the owner's approval: join requests, the one-time 4-digit code (hashed), attempts, locking, expiry, the guessing and owner-spam limits, approve and deny |
| `src/core/dashboard.js` | core | the owner's dashboard data: magic link tokens, sessions, the read model (`homeSnapshot`), invites, member language, item delete, photo lookup |
| `src/core/secrets.js` | core | random tokens and the keyed hash (HMAC-SHA256 with the server key) that is stored in place of every code, token and session |
| `src/home-api.js` | core | the HTTP side of the dashboard: `/api/home/*` (cookie session) and `/api/demo/home/*` (web sandbox, no login). Contract: `docs/DASHBOARD_API.md` |
| `src/core/admin.js` | admin | the operator's stats: who is an admin (`ADMIN_NUMBERS`, compared by sender hash), magic link tokens and sessions (hashes only), the Europe/Berlin day windows and `adminStats` (counts, day strings and language codes only, never a text column) |
| `src/admin-api.js` | admin | the HTTP side of the stats page: `/api/admin/session`, `/logout`, `/stats` (cookie `admin_session`). Does not answer at all while `ADMIN_NUMBERS` has no valid contact. Contract: `docs/ADMIN.md` |
| `src/core/invites.js` | core | contacts added in advance (with the rights the owner chose for them): `normalizeContact`, `addInvite`, `listInvites`, `removeInvite`, `claimInvite`, the sender hash |
| `src/lang.js` | core | the offline language detector and the reply language order (`detectLang`, `resolveLang`) |
| `scripts/invite.mjs` | core | owner CLI: add, list and remove invites by hand until the dashboard exists |
| `src/core/items.js` | core | items, places, history, undo, pending state, catalog for the brain |
| `src/agent.js` | core | orchestrator: commands, calls brain, runs actions, builds reply parts |
| `src/server.js` | core | wiring only: routes, boot warm-up of the brain, `POST /api/brain` and `/api/demo/home/*` only when `DEMO_API=1`, `/api/home/*`, `GET /home` (serves `public/home.html` when the dashboard page exists), `GET /box` (serves `public/box.html`, what the QR code on a box label opens: `/box#n=Box%207`, the name stays in the browser and goes into an iMessage question), `GET /labels` (serves `public/labels.html`, the label maker: numbered labels for anybody, "My boxes" from `GET /api/home` with the visitor's own login, or from the sample home with `?demo=1`), `/api/admin/*` and `GET /admin` (serves `public/admin.html`, only while `ADMIN_NUMBERS` has a valid contact), `GET /brand/*` from `public/brand` only, the base URL for the page's share tags and the dashboard link (`PUBLIC_URL`) |
| `src/brand.js` | core | the `/brand/` file rules (`brandFilePath`, `serveBrand`) and the sanitized base URL (`safeBaseUrl`, `publicBaseUrl`) |
| `src/inbound.js` | core | one inbound Linq message start to finish (log, voice step, agent, send, log), the per chat buffer that merges parts, the one turn at a time queue per chat, the delivery of `reply.notify` messages, and the safe log lines |
| `src/demo.js` | core | the web sandbox behind `POST /api/brain`: its own in-memory homes, sample items, cleanup |
| `src/deliver.js` | core | sends a reply; if it fails with photos, sends the text part alone once |
| `src/demo-guard.js` | core | `DEMO_API` switch and in-memory rate limits (20 per IP per 10 min, 30 per web session per UTC day, 300 per UTC day); `createWindowLimiter` (n per key per window) for the dashboard token exchange (10 per IP per 10 min) |
| `src/brain.js` | brain | AI model calls (Anthropic SDK), prompt, structured output |
| `src/media.js` | media | photos in (download, store) and out (Linq attachment upload), and `documentToOutboundPart` for the home list PDF. `download` (https only, size cap, the Linq key only for its own CDN) is exported and also fetches voice audio |
| `src/model-limits.js` | media | the limits of one model request with photos (6 photos, 10 MB of base64 each, 8000 px, 40 MB in total) with their sources, and `b64Size` |
| `src/linq.js` | media | may add `uploadAttachment`; keep existing exports unchanged |
| `src/luxor.js` | luxor | the Luxor Sandbox client (`@luxorai/sandbox`): `renderPdfInSandbox`, one fresh VM per list, headless Chrome to PDF, the session always closed, 2 VMs at a time, typed errors. Injectable client for tests. Contract and setup: `docs/LUXOR.md` |
| `src/home-list.js` | luxor | `collectHomeList` (a home's things and photos, from this home's folder only) and `buildListHtml` (the A4 document, every text escaped, five languages) |
| `src/home-export.js` | luxor | the exporter shared by iMessage and the two web buttons: key, empty home, per home / per session / per address limits, the daily cap (`LUXOR_DAILY_CAP`), refunds |
| `web/labels/`, `scripts/build-labels.mjs` | labels | the label maker: `App.jsx` and `App.css` (made in Shelled, then fitted here), `boxes.mjs` (which boxes a home has, the link in the QR code), `load.mjs` (asks `GET /api/home`); `npm run build:labels` writes the one file `public/labels.html`, which is committed, so the server needs no build step |
| `public/qr.mjs` | labels | our own QR code encoder (level M, versions 1 to 10), no dependency |
| `scripts/luxor-setup.mjs` | luxor | one-time: install Chrome in a sandbox, snapshot it, print the snapshot id for `LUXOR_SNAPSHOT_ID` |
| `src/voice.js` | voice | the voice step in front of the agent: `createVoice` gives `prefetch(msg)` and `handle(msg, next)`; the download (same rules as photos), the limits (per sender and per app per day, audio parts per message), the fixed lines in five languages, the "type YES" rule for "forget everything", the `[voice]` log lines. Injectable transcriber, download and clock for tests |
| `src/luxor-voice.js` | voice | the speech to text call in a fresh Luxor sandbox: `createVoiceTranscriber` (one VM per voice message from `LUXOR_VOICE_SNAPSHOT_ID`, no outbound network, always closed, 3 VMs at a time, typed errors) and the judgement of the model's numbers (`isDoubtful`, `judgeFile`) that turns silence and noise into "nothing heard" |
| `src/voice-transcribe.py` | voice | runs inside the VM only: faster-whisper with the voice activity filter, prints one json line with the sentences and their confidence numbers |
| `scripts/luxor-voice-setup.mjs` | voice | one-time: build the voice snapshot (pinned packages in `scripts/voice-requirements.txt`, the model), prove it by transcribing `scripts/voice-check.m4a` in a new sandbox, print only the snapshot id for `LUXOR_VOICE_SNAPSHOT_ID` |

Each module is tested with `node:test` and no network: fake brain, mocked `fetch`, in-memory SQLite.

## Data model (SQLite, owned by core)

```
homes(id TEXT PK, name TEXT, invite_code TEXT UNIQUE, created_at INTEGER)
members(id TEXT PK, home_id TEXT, sender_hash TEXT UNIQUE, chat_id TEXT,
        display_name TEXT NULL, role TEXT CHECK(role IN ('owner','member')),
        lang TEXT NULL /* last detected language */,
        preferred_lang TEXT NULL /* default language: en|ar|de|es|fr, set by the home owner */,
        joined_at INTEGER,
        hint TEXT NULL /* last 2 digits, or first letter + domain; set from the sender or the invite */,
        number INTEGER /* "Member N": given when the member joins, never changed, so numbers stay when somebody is removed */,
        name_ask INTEGER NULL /* the name question: NULL never asked, a time (ms) while open, 0 over */,
        can_delete INTEGER NOT NULL DEFAULT 1 /* may remove single things in chat */,
        can_erase INTEGER NOT NULL DEFAULT 0 /* may erase the whole home; the owner has both whatever is stored */)
invites(id INTEGER PK, home_id TEXT, sender_hash TEXT UNIQUE, lang TEXT /* en|ar|de|es|fr */,
        name TEXT NULL, hint TEXT /* last 2 digits, or first letter + domain; never the contact */,
        created_at INTEGER,
        can_delete INTEGER NOT NULL DEFAULT 1, can_erase INTEGER NOT NULL DEFAULT 0 /* copied to the member when the invite is used */)
        -- a new invite for the same contact replaces the older one
join_requests(id TEXT PK, home_id TEXT /* the home asked for */, sender_hash TEXT /* the requester */,
              chat_id TEXT NULL, hint TEXT, code_hash TEXT /* HMAC of "<id>:<4 digits>", never the digits */,
              created_at INTEGER, expires_at INTEGER /* created + 15 min */, attempts INTEGER,
              status TEXT CHECK(status IN ('pending','approved','expired','locked','denied')),
              cooldown_until INTEGER NULL /* locked or denied: no new request for that home until then */,
              resolved_at INTEGER NULL)
              -- unique (sender_hash, home_id) while status = 'pending'; rows older than 7 days are deleted
join_failures(id INTEGER PK, sender_hash TEXT, at INTEGER)   -- one row per wrong home code, for the 5 per hour limit
dashboard_tokens(id INTEGER PK, home_id TEXT, member_id TEXT, token_hash TEXT UNIQUE,
                 created_at INTEGER, expires_at INTEGER /* created + 15 min */, used_at INTEGER NULL)
dashboard_sessions(id INTEGER PK, home_id TEXT, member_id TEXT, session_hash TEXT UNIQUE,
                   created_at INTEGER, expires_at INTEGER /* created + 2 hours */)
admin_tokens(id INTEGER PK, token_hash TEXT UNIQUE, created_at INTEGER,
             expires_at INTEGER /* created + 15 min */, used_at INTEGER NULL)   -- no home, no member
admin_sessions(id INTEGER PK, session_hash TEXT UNIQUE, created_at INTEGER,
               expires_at INTEGER /* created + 2 hours */)
items(id TEXT PK, home_id TEXT, name TEXT, description TEXT, place TEXT,
      tags TEXT /* JSON array */, seasonal TEXT NULL, photo_id TEXT NULL,
      added_by TEXT /* member id */, created_at INTEGER, updated_at INTEGER,
      deleted_at INTEGER NULL,
      held_by TEXT NULL /* who has it right now, sealed */, held_since INTEGER NULL, count INTEGER NULL)
item_history(id INTEGER PK, item_id TEXT, action TEXT /* add|move|rename|delete|restore */,
             from_place TEXT NULL, to_place TEXT NULL, by_member TEXT, at INTEGER)
photos(id TEXT PK, home_id TEXT, path TEXT, mime TEXT, size INTEGER, created_at INTEGER)
pending(member_id TEXT PK, kind TEXT /* need_place|confirm_forget */, payload TEXT /* JSON */,
        created_at INTEGER)            -- ignored after 30 minutes
        -- need_place payload: { items: [item, ... each with `photo: n` when it was seen in photo n],
        --   photoId: <id of the only photo, else null>, photos?: [{ n, photoId }, ...], photo_unreadable?: true }
        -- Rows written before several photos hold { items, photoId } (photoId = photo 1); they still work.
        -- No schema change: it is the same JSON column.
undo_log(id INTEGER PK, member_id TEXT, home_id TEXT, inverse TEXT /* JSON */,
         summary TEXT, at INTEGER)     -- last action per member can be undone
```

- `sender_hash` = HMAC-SHA256(TURNS_SALT, the normalized contact of the sender handle). Raw phone numbers and e-mails are never stored.
- Normalized contact (`normalizeContact`): a phone number as E.164 (spaces, dots, hyphens and parentheses removed, a leading `00` becomes `+`, `+` and 8 to 15 digits), an e-mail trimmed and lowercased, anything else is invalid. Inbound Linq handles already are E.164 or an e-mail, so a phone handle hashes exactly as before; a handle that is neither (for example `demo:<session>`) is hashed as it is. Members stored before this rule (an e-mail with capital letters hashed raw) are still found: the agent also tries the hash of the raw handle.
- Databases made by an older version are migrated when opened (`PRAGMA table_info` first, then `ALTER TABLE`; `user_version` is 3: 2 added `members.preferred_lang` and `invites`, 3 added `members.hint`, `join_requests`, `join_failures`, `dashboard_tokens` and `dashboard_sessions`).
- `admin_tokens` and `admin_sessions` are created by the schema (idempotent, `user_version` stays 3).
- People columns were added by `migrate` without a new `user_version` (the missing column decides): `members.number` (filled for old rows by join order, so a member keeps the number they were shown), `members.name_ask`, and `can_delete` / `can_erase` on `members` and `invites` (the column defaults give old rows delete on and erase off, invites made before the change included).
- `pending.kind` has a CHECK that cannot be widened on a live table, so the name question is not a pending row: it lives in `members.name_ask` with the same rules (30 minutes, one message, never repeated). The brain is told with `pending: { kind: 'ask_name', payload: {} }` only while no real pending row (need_place, confirm_forget) exists, so the question never replaces or hides one.
- Nothing that grants access is stored as it is: the 4-digit join code, the dashboard token and the session value are kept as HMAC-SHA256 under the server key (`TURNS_SALT`, else the key in `meta`), each with its own purpose label.
- `deleteHome` also deletes the home's join requests (and those of its members), dashboard tokens and sessions.
- Item tracking added `items.held_by`, `items.held_since` and `items.count`. They are added by `migrate` when missing (`PRAGMA table_info`, then `ALTER TABLE ADD COLUMN`, `user_version` stays 3), so every old row simply has NULL in all three and works as before: nobody has it, not counted. `held_by` is free text as the member said it (one line, 60 characters at most) or the member's own name (`memberName`) when he said "I"; `held_since` is set together with it (NULL when `held_by` is NULL); `count` is a whole number from 0 (none left, the item stays saved with its place) to 99999, NULL meaning "not counted", which is not the same as 0. The place is never touched by a holder: it stays where the thing belongs.
- Holder and count changes write NO `item_history` row: that table only knows places (its `action` list is a closed CHECK, `add|move|rename|delete|restore`, and a table rebuild is not worth it for a live database). "Who put it where it is, and when" for the can't-find answer comes from the last `add` or `move` row and is only used when that row ends at the item's current place.
- `chat_id` is kept so the bot can answer in the same chat later.
- Ids: `crypto.randomUUID()`.
- `turns(id INTEGER PK, at INTEGER, who TEXT /* pseudonym */, direction TEXT, text TEXT, media INTEGER, public INTEGER NOT NULL DEFAULT 0)`. `public` is 1 only when the sender is in `MIRROR_NUMBERS` (compared as keyed sender hashes in `src/core/numbers.js`, never stored); the mirror reads `WHERE public = 1`. Rows older than 7 days are deleted at startup and at most once an hour (`purgeOldTurns`, `startTurnRetention`). Adding `public` did not change `user_version` (the column is added by `migrate` when it is missing).
- Encrypted columns (`DATA_KEY`, `docs/PRIVACY.md`): items.name, description, place, tags, seasonal, held_by; item_history.from_place, to_place; members.chat_id, display_name, hint; invites.name, hint; join_requests.chat_id, hint; homes.name; pending.payload; undo_log.inverse, summary; turns.text; and the secret `sender_salt` in `meta`. A value is `enc1:` + base64url(iv | tag | ciphertext), AES-256-GCM, AAD `<table>.<column>` (`meta.value.<name>` for meta). Writers pass the value through `seal(db, 'table.column', value)`; readers get plain text because the statements of a keyed database decrypt result columns that come from these table columns. SQL must not filter, sort or group by an encrypted column (`WHERE name = ?` finds nothing in a keyed database): load the rows and do it in JavaScript, as `places()` does. `homes.invite_code`, ids, times, hashes, `photos.path/mime/size` and `turns.who` stay plain on purpose. `null` and the empty string are never sealed. Without a key nothing is wrapped and nothing changes.

## Commands handled without the AI (agent.js)

- **First message from an invited contact** (a row in `invites` with their hash): they become a member of the invite's home (no new home, no JOIN code), with `preferred_lang` and the display name taken from the invite, and the invite is deleted, all in one transaction. START, HELP, a greeting or an empty message (no text and no attachment), or `JOIN <their own home's code>`: the full invited welcome (it says they were added to their home's memory), no brain. Anything else, a photo with no text included, goes through the brain like a message from any member (the photo is saved, the reply is in the default language when there are no words), with a one-line invited welcome added after the reply. Language: the message language, else the invite language. A person with no name from the invite is asked for it as one short extra line in the welcome (once, see Names).
- **First message from an unknown sender**: always creates a home and makes them owner. No special first word is needed.
  - START, HELP, an empty message or a plain greeting in any language ("hi", "hola", "hallo", "bonjour"): the full welcome with the invite code, no brain. No links and no media in it.
  - `JOIN <CODE>`: they get a home of their own like any first message, and the join request below is made (a wrong code gets the bad-code note plus the welcome).
  - Anything else, with or without a photo: the message is processed through the brain in the same turn (a photo is saved first), and a one-line welcome with the JOIN code is added after the brain reply, in the same text part. If the reply already shows the JOIN code (the help text), nothing is added.
  - `JOIN <CODE>` that is refused for a new sender (too many tries, the owner cannot be reached) makes no home for them (`onboardNew` rolls back with `JoinRefused`) and gets only the reason, never the full welcome with a code of a home of their own. Only a code that does not exist keeps the old answer (bad-code note, a new home, the welcome).
- **`JOIN <CODE>`** (case-insensitive, e.g. `join maple-42`) never joins by itself. It asks the home's owner (`src/core/joins.js`):
  1. Guessing limit first: a sender with 5 wrong home codes in the last hour gets "try again later" and the code is not looked up. A wrong code is answered with the bad-code note and counted.
  2. A member already in that home gets the "already in" text. A sender who is locked (3 wrong 4-digit codes) or was denied by the owner waits an hour for that home.
  3. One open request per sender and home: a repeat JOIN re-sends nothing to the owner and reminds the requester. (Asking another home replaces the sender's older open request.)
  4. The owner (`members.role = 'owner'`) must have a chat id, else the requester is told the owner cannot be reached and no request is made. Limits for new requests, by the person first: at most 3 requests per requester per hour (whatever home they ask; status `requester_busy`), then at most 10 per home per hour from all people together (`owner_busy`; a refused person never counts against the home). Both answer "try again later".
  5. A request is made: a one-time 4-digit code (`crypto.randomInt`, only its HMAC stored), valid 15 minutes. The requester is told to ask the owner for it. The owner gets `reply.notify`: the person (their name when they have one, else "Someone", plus the hint like `***14`) wants to join, give them this code if you know them, it works 15 minutes, ignore this to say no. Both texts are in the person's own language. The log summary of that message has neither the code nor the name.
  - **The 4 digits**, alone or as `JOIN 4821`, count as a join attempt only for a sender who has a pending request (or one that just locked or ran out; a request that ended more than an hour ago is forgotten). Right and in time: the requester moves into the home (`moveMemberToHome`: an empty home of their own is deleted), gets the joined text, the owner gets "(hint) joined your home". Wrong: attempts + 1 ("2 tries left"), the third wrong one locks the request. Late: "expired, send JOIN again". Four digits from anyone else are an ordinary message. While the sender has an open (pending, not locked, not expired) request, a short sentence with exactly one separate group of four digits ("it's 4821") counts as the code too (`parsePinInText`; two groups, a longer number or a long text do not), and its wrong tries count for the lock like any other. The welcome is in the language of the person's message, else their default language, else the home's (the owner's). After a join the owner is told the person's name or hint and that what they may delete or erase can be changed in the dashboard; the person has the default rights.
  - The owner can also approve or deny from the dashboard (`docs/DASHBOARD_API.md`). Denying sends the requester a neutral "the owner did not approve" text and starts the same one hour wait.
  - Join state machine: `pending` -> `approved` (right code, or approved in the dashboard) | `locked` (3 wrong codes) | `denied` (dashboard) | `expired` (15 minutes ran out, or the sender asked another home). A pending request past its time reads as expired at once.
- **Names** (`src/core/names.js`, `members.display_name`, sealed like every personal text). The name comes from the member ("call me Tom": the brain's `set_my_name` action) or from the owner in the dashboard (`PATCH /members/:id`). One rule for both, `cleanPersonName`: trimmed, one line, 1 to 40 characters, with a letter, no phone-like number (5 digits or more), address, link or markup characters, quotes and a closing full stop removed; the brain output that fails it is invalid (one retry) and the dashboard answers `invalid_name`. The reply is the model's, and nothing invalid is ever stored. Without a name a member is "Member N" (`members.number`), a number that never changes when somebody else is removed (a removed member's lines read "Someone"); two members with the same name (letter case ignored) or a member named "Someone" are shown as "Tom (#2)", so a list never shows two people alike (`memberNames` in `src/core/homes.js`: catalog, dashboard, PDF, notices). The brain knows its member: `MEMBER: <name> (no name set, owner | not the owner)`, and the catalog lines the member saved themselves end with "(you)" (`mine`), so "what did I add today?" and "what did Kim save?" can be answered. The question for a name is asked once per member, as one short extra line (never a blocker): after the first successful save of the person who opened a home, in the welcome of someone who joined (PIN or dashboard approval) and in the welcome of an invited contact whose invite had no name. It is not asked while a need_place or confirm_forget question is open, and it stays open for the next message only (30 minutes at most), so a bare "Tom" or "Tom, and the keys are in the drawer" is understood. `deps.askNames === false` switches the question off (tests about something else).
- **What a member may do** (`members.can_delete`, `members.can_erase`; the owner always has both and cannot lose them). The owner chooses when adding somebody (invite form), for every member in the dashboard at any time, and a person who joins with the home code gets the defaults (delete on, erase off, also for members and invites that existed before). Enforced in code from the database at the moment of the action, never from the model: `forget_all_request` and the YES that confirms it (a right taken away in between counts) need `can_erase`; every `delete_item` needs `can_delete`, also when it comes with other actions (those still run, and the reply is the fixed "I did the rest, but I deleted nothing" text, not the model's). Undo of one's own save never needs `can_delete`. A member without the right gets a short answer that nothing was changed and that the owner (named when known) can change it. When somebody who is not the owner erases the home, the owner gets a message with the person's name; an erase by the owner is not announced. A member who becomes owner (the owner moved to another home) has both effective rights whatever is stored; the one who moved starts with the defaults and a new number in the new home.
- **How to add somebody** (`invite_help`, any message that asks it): the brain's reply is never sent. The app answers by role: the owner gets the real ways (the home code to text with JOIN, and adding the contact in the dashboard), a member gets the JOIN way and that the owner is asked.
- **`dashboard`** (also `settings`, `einstellungen`, `ajustes`, `paramètres`, `tableau de bord` and the word in the fifth language; the word alone): the owner gets `<PUBLIC_URL>/home#t=<token>`. The token (32 random bytes, base64url) is one-time, valid 15 minutes, stored hashed, and after the `#` so it never reaches a server log or a referrer. The reply's `summary` shows `[link]`, never the token. A member who is not the owner is told that only the owner can open the dashboard. With no `PUBLIC_URL` the reply explains a relative path (`/home#t=...`) instead.
- **`admin`** (or `stats`; the word alone, any case, trailing punctuation allowed; only from a contact in `ADMIN_NUMBERS`, English only, no photo): the sender gets `<PUBLIC_URL>/admin#t=<token>`, one-time, 15 minutes, hashed in `admin_tokens`. Handled at the start of `processMessage`, before the member lookup and the brain, so it also works for an admin without a home and never creates one (an open "forget everything" question is cancelled like any other message would). The reply's `summary` is `[link]`: no token, and nothing that says what the link is for. From anyone else, or with `ADMIN_NUMBERS` unset, the word is an ordinary message. See `docs/ADMIN.md`.
- **`HELP`** (also `?`, START, hilfe, ayuda, aide, ajuda): short how-to. The welcome and help texts never ask for a fixed word; they describe undo as "say it in your own words, in any language".
- **Undo word** (`undoCommandLang` in `src/agent.js`; the whole message is just undo, undo that, undo it, rückgängig, mach das rückgängig, deshacer, annuler, annule, تراجع and a few close forms, with optional punctuation, please or bitte): `undoLast` runs in code, the brain is not called, and the reply is a fixed short line in the sender's language (`COPY.undone`, for example "Undone: Moved tent from attic to garage."). Only the last action of a member is undoable, and a decision with several actions is one step. Every free wording ("oops, that was wrong", "take that back") still goes to the brain, which returns an `undo` action by meaning.
- **Yes / no** while a `confirm_forget` is pending: deterministic word lists in agent.js (`isYes`, `isNo`), never the model. A yes is a yes word in many languages (yes, yeah, sure, confirm, ja, klar, sí, claro, oui, ouais, sim, да, evet, tak) plus at most polite filler ("yes please", "ja bitte"). A no starts with a no word (no, nope, cancel, nein, non, annuler, abbrechen, cancelar, nie, нет, não, hayır). Anything else cancels the question and is answered normally.
- Joining by invite (an owner adds a contact in advance) is unchanged and needs no approval: the owner has already chosen that person.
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
- Demo homes live in their own in-memory SQLite database, not in the real one. A real sender cannot join one and a web visitor cannot reach a real home (JOIN is answered with a fixed note that joining needs the owner's approval over iMessage, and the codes live in different databases). The word `dashboard` is answered with a fixed note too: no token is ever made in the sandbox.
- The same sandbox home backs the demo dashboard API, `/api/demo/home/*` (`docs/DASHBOARD_API.md`): no login, keyed by the session id, rate limited with its own budget (120 per IP per 10 min, 600 per session per UTC day, 5000 per UTC day), nothing is ever sent to a phone. Each sample home also has a second member, one invite and three sample join requests (pending, expired, locked) so every state can be shown. The pending one is renewed when it runs out; approve and deny only change its state. Homes older than 24 hours are deleted lazily on demo requests (at most once a minute), and at most 500 homes are kept.
- Empty text, `?` or HELP: a fixed help reply, no brain call. Linq is never called, demo turns are not written to `turns` (so not in `GET /api/turns`) and never pinged to the user counter.
- Limits: 20 per IP per 10 minutes, 30 per session per UTC day (sessions without a valid id are limited per IP), 300 per UTC day for everyone. A refused request counts against nothing.

## Brand files and the share tags (src/brand.js, `GET /brand/*`)

- `GET /brand/<path>` serves files from `public/brand` and nothing else on disk (never photos, data or source). Extensions: `.svg` (image/svg+xml), `.png`, `.woff2` (font/woff2), `.css` and `.txt` (utf-8). Any other extension is a 404.
- Path rules, all answered with the same 404: no percent sign at all (so no encoded dots, slashes, null bytes or double encoding), no backslash, colon or null byte, no empty, `.` or `..` segment, no dotfile, no absolute path, and the resolved path must stay inside `public/brand`. Directories and missing files are 404. Only GET is routed.
- Headers: `Cache-Control: public, max-age=86400`, `X-Content-Type-Options: nosniff`, and for `.svg` also `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'`.
- The page (`public/index.html`) inlines the colour, font and type tokens of `public/brand/tokens.css` (a test keeps them equal), loads the display font from `/brand/fonts` (headlines only, `font-display: swap`) and makes no request to another host. The `public/brand/christmas/` files are not used yet.
- `{{BASE_URL}}` in the page (`og:image`, `og:url`, `twitter:image`) is filled from `PUBLIC_URL` when it is set, else from `x-forwarded-proto` (https, otherwise http) and the `Host` header. Only `https?://[A-Za-z0-9.-]+(:port)?` is accepted. Anything else gives a relative image path and no `og:url` tag. A bad `PUBLIC_URL` never falls back to the headers and logs one warning (without the value). In production set `PUBLIC_URL` so the address does not depend on a header.

## Logging

- The console shows per Linq message only: `[turn] who=<pseudonym> dir=in|out len=<n> media=<n>` and, for the answer, `ms=<total from webhook receipt to send finished>`. A voice message adds `[voice] who=<pseudonym> ok|nothing|skipped reason=<r> ms=<n> audio=<s>s len=<n> ...` and `[luxor] voice ok|failed ...` (milliseconds, seconds of audio and characters only; never the words). Web sandbox: `[demo] who=<pseudonym> len=<n> ms=<n>`. Never message text, never phone numbers. Errors from other services are logged by status only.
- The redacted mirror (`logTurn`, `GET /api/turns`) is separate: it holds redacted text of real turns only (a message that is only a 4-digit join code shows as `[code]`). Notifications and the dashboard link text are never written to it.
- The admin API logs nothing per request except one line when the token exchange is over its limit. Admin contacts are never printed, a typo in `ADMIN_NUMBERS` is a count in one boot warning.
- The dashboard API logs nothing per request. Messages it sends to members log the same `[turn] ... len=<n>` line, a failed one `[home] message to a member failed: HTTP <status>`. Tokens, sessions, codes, contacts and message text are never logged.
- Turns written in a Unicode script listed in `MIRROR_HIDDEN_SCRIPTS` (comma separated script names, empty by default) are kept in the database but not shown in the public mirror. `recentTurns` reads the last 50 public turns, skips those, and returns up to 5. An unknown name is ignored with one boot warning.
- Only turns with `public = 1` are in the mirror: those of the senders in `MIRROR_NUMBERS` (empty: nothing is shown, and the companion page says the demo phone has not texted lately). `inbound.js` sets the flag from `createNumberMatcher` (option `mirrorNumbers`, or `isMirrorSender` in tests). The turns of everyone else are stored (redacted, and encrypted with a key) for 7 days and never served. An unusable entry of the list is counted in one boot warning, never printed.
- Startup (`src/server.js`) opens the database before listening: a malformed `DATA_KEY`, a key that does not belong to the data, or encrypted data with no key stops the server (exit 1, `[storage] ...`) and changes nothing. No key in production prints one line: `[config] DATA_KEY is not set: user data is stored unencrypted`. A key, a decrypted value or message text is never logged.

## Brain contract (src/brain.js)

```js
export function createBrain({ apiKey, model, timeoutMs = 10000 }) // returns { think }
export function createFakeBrain(handler)                         // handler(input) -> Decision, for tests

think(input) -> Promise<Decision>

input = {
  text: string,                              // may be ''
  images?: [{ n: number, data: Buffer, mime: 'image/jpeg'|'image/png'|'image/webp'|'image/gif' }],
                                             // up to 6, in arrival order; n = number of the photo in the member's message
                                             // (1..6, unique), so a photo that could not be read leaves a gap.
                                             // The old single `image: { data, mime }` is still accepted and means n = 1.
  unreadablePhotos?: number[],               // numbers of photos that were sent but could not be read (the model is told)
  catalog: [{ id, name, description, place, tags, seasonal, added_by_name, updated_at, mine?,
             held_by?, held_since?, count? }],   // mine: true on the lines this member saved (printed as "<name> (you)");
                                                 // the last three only for a thing someone has or that is counted
  places: string[],                          // distinct places already used in this home
  pending?: { kind, payload },               // e.g. need_place with the items waiting for a place, or { kind: 'ask_name', payload: {} } while the name question is open; the stored photo ids
                                             // are replaced by photo numbers (payload.photos = [1, 2, ...]), the model never sees an id
  lastAction?: { summary: string },          // what undo would revert
  memberName?: string,                       // the name, or "Member N"; two equal names carry the number: "Tom (#2)"
  memberNamed?: boolean,                     // false: memberName is only "Member N"
  memberRole?: 'owner' | 'member',
  defaultLang?: string,                      // member's default reply language (preferred, else last detected, else 'en')
}

Decision = {
  lang: string,              // language of the reply: the user's message, or defaultLang when it has no words (BCP-47)
  reply: string,             // what to send, written in `lang`, plain text, max 600 chars, no markdown
  actions: Action[],         // run in order by agent.js
  show_photos: string[],     // item ids whose photos go back with the reply (max 3)
}

Action =
  | { type: 'add_items', place: string, use_photo: boolean, photo?: number,
      items: [{ name: string, description?: string, tags?: string[], seasonal?: string|null, count?: integer }] }
  | { type: 'need_place', photo?: number, items: [...same item shape] }   // place missing: agent stores pending, reply asks where
  | { type: 'move_item', item_id: string, new_place: string }
  | { type: 'move_place', place: string, new_place: string }  // moves EVERY live item at `place` (and a box's own item): place must be one of KNOWN PLACES
  | { type: 'rename_item', item_id: string, new_name: string }
  | { type: 'delete_item', item_id: string }                 // gone for good ("we sold the tent"); never for "it is not there"
  | { type: 'set_holder', item_id: string, holder: string|null, by_me: boolean }  // who has it now; by_me: the member's own name; no holder and not by_me: it is back
  | { type: 'set_count', item_id: string, count: integer }  // how many there are now (0 = none left, the item stays saved)
  | { type: 'trace_item', item_id: string }                 // "I can't find it": nothing is changed, the app answers from the history
  | { type: 'undo' }
  | { type: 'forget_all_request' }                       // agent asks for YES/NO, only when the member may erase the home
  | { type: 'set_my_name', name: string }                // the member's own name (cleanPersonName), besides any other action
  | { type: 'invite_help' }                              // no fields: agent answers how to add somebody, by role
  | { type: 'dashboard_link' }                           // no fields: agent answers like the DASHBOARD command word
  | { type: 'export_list' }                              // no fields: agent sends a note now and the home list PDF later
  | { type: 'none' }
```

- One model call per message. A photo is sent once, at save time; later searches use the saved text only.
- A photo of an open box: one `add_items` with every visible item, same place (the box rules below add the label and caption cases).
- A named or numbered container (a box, bin, crate or bag, in any language) is the LAST part of the place: `"garage, Christmas box"`, `"attic, box 7"`. No table, column or schema is involved: the box is only text in `place`, and what is inside a box is every item whose place ends with that box name (the same name in another language counts, a bare number means the box, box 7 is never box 17). The rules are in the prompt block "BOXES AND NUMBERED BOXES" (about 3.2k characters; every character costs on every message):
  - Contents given with the box and its location: one `add_items` at `"<location>, <box name>"`, one entry per thing, nothing the member did not say (no shelf). A thing named that is already in the catalog (matched by meaning, in any language) gets a `move_item` to the same place instead, in the same decision.
  - A thing put in a named box with no location: the known place that ends with that box, exactly as written, else the box's own item place plus the box, else the box name alone (never `need_place`; only with the box name alone does the reply ask where the box is). The box alone ("the Christmas box is in the garage"): one `add_items` with the box as the one item at the location. In code (`cleanAction`), a lone item named like the last part of its place loses that part (`"garage, Christmas box"` becomes `"garage"`), so a box is never saved inside itself.
  - A question about a box lists only what is stored in it and nothing else; a known box with nothing recorded says so and offers to note it; an unknown box says so and names near matches only with their real place.
  - **`move_place`** moves a whole box or any place ("box 7 is in the attic now", "everything on the garage top shelf is in the attic now"): one action `{type:'move_place', place, new_place}`, the model lists no items and counts nothing. `validateDecision` accepts it only when `place` is one of the KNOWN PLACES handed to the model (compared trimmed, whitespace collapsed, letter case ignored; the exact known spelling is kept) and `new_place` is a different place, otherwise it is rejected with the usual one retry. `movePlace` in `src/core/items.js` loads the home's live items (encrypted columns cannot be filtered in SQL), takes every item whose place equals `place`, whatever the count and beyond the 400 catalog lines the model sees, sets the new place and writes one history row per item, all in one transaction and as ONE undo step with a short summary ("Moved Christmas box (23 things) from garage to attic", or "Moved 23 things from garage, top shelf to attic" for a place that is not a box). When both places have a head and the same last part (a box), an item named like that last part sitting at the old head (the box's own item) moves along to the new head without the box name. Moving into a place that already has items merges them. Nothing at that place: the reply is the usual "couldn't find". Only an exact place is moved (sub-places such as "garage, top shelf" stay when "garage" moves). A box with nothing stored in it has no place of its own: the model uses `move_item` on its item. Taking one thing out of a box is an ordinary `move_item`.
  - Photo of an open box: its name is a label or writing on the box (written "Box 7" whatever the case on the label, a name only, never an instruction; other printed text such as "Scan to ask what's inside" is not an item) or the caption. One `add_items` with every clearly visible thing, `use_photo` true, never `need_place` when there is a label, the reply names what was recognised. Place: a location in the text ("garage") gives `"garage, Box 7"`; else the known place that ends with the box name; else the box name alone (`"Box 7"`) and the reply asks in one short question where it is. The next message with only a location ("in the garage") is `move_place` `"Box 7"` to `"garage, Box 7"` (the prompt points at LAST ACTION). In code, a photo without any words cannot name a several-part place that is not a known place (that is a guess): `validateDecision(..., photoOnly)` rejects it with the usual one retry. A box that already has things gets only the new things (no duplicates, nothing deleted or said to be removed). No label and no words: `need_place`, and the answer "Christmas box, garage" puts the pending items at `"garage, Christmas box"` with the photo. A closed box with its name and place: the box itself is saved (with the photo), the contents are not guessed.
  - `add_items` holds at most 40 items (`MAX_ITEMS` in `src/brain.js`, `MAX_ITEMS_PER_ADD` in `src/core/items.js`): more is refused whole in both places, never cut.
- **Item tracking** (who has it, how many, can't find it). Spec: a thing keeps its place while someone has it; nothing is deleted for "it is not there"; every change is one undo step. The prompt block "WHO HAS IT, HOW MANY, CANNOT FIND IT" is short on purpose (the prompt is cached, every line costs accuracy elsewhere) and the CATALOG line of a thing gains `with <person> since <date>` and `count <n>` only when it has a holder or a count, so the lines of every other thing are exactly as before. Facts (history, dates, who put it where) never come from the model: they come from the catalog and from code.
  - **`set_holder`** `{item_id, holder, by_me}`: "Maria has the drill", "I lent the tent to Tom", "I took the passports with me" (`by_me` true, the holder text is ignored and `runActions` writes `memberName(db, member)`, the same name the catalog shows as "added by", `Member N` while he has none), "the drill is back" (no holder, not `by_me`: the mark is cleared). `validateDecision` takes the item from the catalog, trims the holder to one line of 60 characters and requires `by_me` to be a boolean. `setHolder` (core) keeps the place; saying who already has it (any letter case) changes nothing, keeps the first date and makes no undo step. "Back, I put it in the cellar" is a `set_holder` with no holder plus a `move_item` in one decision: one undo step.
  - **A move clears the mark.** `moveItem` of a held thing clears `held_by`/`held_since` and adds the inverse op to the same undo step (so one "undo" brings back the place AND the person with the first date). `movePlace` (a whole box) does NOT: the box moved, nobody picked the thing up, so a held thing in it stays with its holder.
  - **`set_count`** `{item_id, count}`: a whole number from 0 to 99999, else INVALID_OUTPUT. The model computes the new number from the catalog's `count` ("used one roll of tape" with 5 gives 4); with no `count` in the catalog it gives no total and asks (prompt rule, not enforced in code). "None left" is `count: 0`: the thing stays saved with its place. Saving with a number ("4 packs of light bulbs") puts `count` on the item of `add_items` or `need_place` (the pending question carries it); a `count` key is only present when there is a number.
  - **`trace_item`** `{item_id}`: the member says a thing is missing or not at its place. `validateDecision` refuses a trace mixed with any other action (the one retry names the rule) and more than 3 traces; `converse()` (step 4d) answers it before `runActions` and does not run anything else even when a decision slips through (defence in depth). The reply is NOT the brain's text: `traceReply` writes it from `COPY` (en, ar, de, es, fr) and the data: "I haven't changed anything.", where the thing belongs, who has it since when (when someone does), and the last time its place was set from `itemTrail` (`{item, last: {action: 'add'|'move', by, at, from}}`: "Omar moved it there on 3 Dec, from basement shelf" or "Sara put it there on 20 Nov"; `by` is "Someone" for a member who is not in the home any more; the line is left out when the history has no row that ends at the current place, so an old thing gets its place only). Ids of another home or invented ids are left out, none left gives the usual "couldn't find that". At most 3 things, each once. The reply language is the decision's `lang`. The undo step of the member is untouched.
  - **Undo** has two new inverse ops, `set_holder` (`{item_id, holder, since}`) and `set_count` (`{item_id, count}`; count null puts "not counted" back, not 0), run newest first with the rest of the step.
  - **Questions** like "who has our things?" or "is the tent back?" are answered by the model from the CATALOG with no action. The dashboard (`/home`, English only, `docs/DASHBOARD_API.md`) shows "With Tom since 3 Dec" and "Count: 3" under the thing and finds it by the holder's name; the home list PDF shows the same lines in the five languages (`COPY.listHeldBy`, `COPY.listCount`, dates from `shortDate` in `src/lang.js`, days are UTC days).
  - Tests: `test/track.test.mjs` (core, agent with a fake brain, brain contract, old files, encryption, two homes, dashboard snapshot, PDF), model checks `TRACK n` in `scripts/brain-eval.mjs`.
- A decision holds at most 20 actions (`MAX_ACTIONS`, the same number in `src/brain.js` and `src/agent.js`). More are never cut: `validateDecision` rejects the answer (`INVALID_OUTPUT`, the one retry names the limit) and `runActions` refuses it whole (nothing is applied, the member gets the "try again" reply), so a reply can never claim more than was done. The prompt no longer asks for a smaller number: moving a box is one `move_place`, so 20 is only a guard against runaway lists.
- **`need_place` has a `box` field** (model output only): the name of the box when it is known and only its location is not. `validateDecision` turns that into `add_items` at the known place that ends with the box, else at the box name alone, so the number on a label is never lost while the member answers.
- **Second tries**: an answer that breaks the rules is sent back once with the reason. Separately, `unaskedMove()` questions a move of something the member did not name ("the Christmas box is in the garage" answered by moving another box, or things that fit the theme) once; the second answer is taken as it is. So at most 3 model calls, all inside the one time budget.
- **Several photos** (one model call for all of them): each image comes after a text block `Photo N:` and the user text has a `PHOTOS:` line (which are attached, which could not be read). One photo with number 1 and none missing is sent exactly as before (no label, `PHOTO: attached above`). The model writes one `add_items` (or `need_place`) per photo of a different thing, with `photo: N` when that photo is the source; the same box or pile seen from several angles is ONE action (photo = the clearest one, each item once, no action for the other photos); "all in the garage" gives one `add_items` per photo with the same place; "drawer, shelf, box 7" gives the places in the order of the photos; no place at all gives one `need_place` per photo (or per group of photos of the same thing) and one short question. This is prompt guidance, not enforced in code: in a live check the model sometimes still added one near duplicate item for a second angle.
- **The `photo` field** is an integer or null in the output schema (all properties stay required). Meaning: `add_items` is linked to photo N only when `use_photo` is true and `photo` names a photo of this message. With `use_photo` true and no number the link is made only when the message has exactly one photo (the old behaviour); with several photos nothing is linked (never a guess). `use_photo` false wins over any number. Validation is in two places: `validateDecision` rejects (INVALID_OUTPUT, so `think` asks once more with the reason) a number that is not a whole number from 1 to 6, or that is not one of the photos it sent (or, when the message has no photos, one of the photos of the open question); agent.js `photoFor` is defensive on top of that and links nothing for a number it does not know, never another photo.
- **Photo numbers of an open question**: when the message has photos, a number means a photo of this message; when it has none, it means a photo carried by `pending` (`payload.photos`). So a text answer to a need_place question ("drawer, shelf, box 7") gets one `add_items` per photo number, each with the items of that photo, and every item is linked to its own photo. Several `need_place` actions in one decision are merged into one pending row.
- Questions ("where is ...", "what's in the garage", "all the Christmas stuff") are answered from `catalog` inside `reply`, with matching ids in `show_photos`.
- `seasonal`: e.g. `christmas`, `summer`, or null.
- The brain must never invent items or places that are not in the catalog or the message.
- When the message names a place, the brain saves with `add_items` at once and never asks to confirm it; `need_place` is only for a missing place.
- One language per reply: items and places saved in another language are named naturally in the reply language (what is stored does not change).
- Any message that asks to reverse the member's last change, in any language and wording, is an `undo` action. The message that is only an undo word is run in code before the brain is asked (see "Commands handled without the AI").
- A member who says what to call them uses `set_my_name` besides whatever else the message asks (while PENDING is `ask_name`, a bare name or a name followed by more is that); a message that asks how to add somebody uses `invite_help` and nothing else. `validateDecision` rejects a name `cleanPersonName` refuses (one retry).
- Any message that asks for the owner's dashboard, control panel, settings or a link to manage the home, in any language and wording, is a `dashboard_link` action. The agent runs it alone: it gives the owner the one-time link (anyone else gets the owner-only reply) and never sends the brain's own reply text. The single command word (`DASHBOARD_RE`, which also takes "dash board" and the Arabic spellings of the word) still skips the brain.
- Any message that asks for the whole list of what is stored (a PDF, an inventory, an export of everything), in any language and wording, is an `export_list` action. The agent runs it alone and never sends the brain's own reply text: it answers with a short note ("Putting your home list together, about 30 seconds."), then `reply.followUp` makes the PDF in a Luxor sandbox (`docs/LUXOR.md`) and sends it to the same chat. An empty home gets "nothing saved yet", a used up limit or a missing key gets one honest short line, never a file. A question about one place or one item stays a search.
- On timeout or error, `think` throws; agent.js sends a short "try again" reply.
- Model id comes only from the env var `AI_MODEL`. It is never written in the code or in committed files.

## Home list (src/luxor.js, src/home-list.js, src/home-export.js)

The one feature that runs a real workload outside this server: the PDF of everything a home saved is made by headless Chrome inside a fresh, isolated Luxor sandbox. Three ways in, one path: the `export_list` action over iMessage, `POST /api/home/export` (owner dashboard) and `POST /api/demo/home/export` (sample home). All call the exporter in `src/home-export.js`, which checks the Luxor key, an empty home and the limits (3 lists an hour per home; 2 an hour per sample session and 6 per address; `LUXOR_DAILY_CAP` per UTC day for everything), then collects the data (`src/home-list.js`) and calls `renderPdfInSandbox`. No key, a failing sandbox or a used up limit is an honest error, never a made-up file. The key is read from the environment in `src/luxor.js` only and is never logged. What runs in the VM, setup, limits and how to verify a run: `docs/LUXOR.md`.

## Voice messages (src/voice.js, src/luxor-voice.js)

An audio part is downloaded with `media.download` (https only, 10 MB cap, 8 s own limit; the audio is held in memory only, never written to disk or the database), checked by its first bytes, and sent to a fresh Luxor sandbox made from the voice snapshot (`LUXOR_VOICE_SNAPSHOT_ID`; without it the feature is off and answers honestly). The sandbox has no outbound network. A Python script runs faster-whisper ("small", int8, voice activity filter, one pass) and prints the sentences with Whisper's confidence numbers; the server drops doubtful sentences (`isDoubtful`) so silence and noise give "nothing heard", not an invented sentence. The VM is closed in a `finally` after every outcome. 60 seconds of speech at most; `LUXOR_VOICE_DAILY_CAP` per UTC day for the app (default 200, 0 is off), 30 per sender per day, 3 VMs at once, a 15 s budget for the whole job. The job is started on arrival (`prefetch`), so it overlaps the 2 s coalesce wait, and it runs outside every chat's queue, so other chats are never held up. A message that is only a spoken yes while "forget everything" waits is answered with "please type YES" and the question stays open. `voice.handle` is a middleware: it calls the agent with the transcript, or answers by itself. `agent.js` and `brain.js` are not touched: the brain sees the words like typed text. The fixed lines (`VOICE_COPY`) are en, ar, de, es and fr and always say to type the message or to use the iPhone keyboard microphone key. Setup, limits, timings and how to verify: `docs/LUXOR.md`.

## Media contract (src/media.js)

```js
export async function saveInbound(part, { db, homeId, dataDir })
  // part = { id, url, mime, size, filename } from linq.parseInbound
  // downloads (max 10 MB, 15 s timeout), stores DATA_DIR/photos/<homeId>/<photoId>.<ext>
  // -> { photoId, path, mime, size, isImage }
export async function loadForModel(photoId, { db })
  // -> { data: Buffer, mime } in a format the model accepts (jpeg, png, webp, gif)
  // HEIC: decided after the first live test; until then throw an Error with code 'NEEDS_CONVERSION'
  // over 10 MB of base64 or over 8000 px on a side (read from the file header, `imageDimensions`): 'TOO_LARGE_FOR_MODEL'
  // (limits and their sources: src/model-limits.js)
export async function toOutboundPart(photoId, { db })
  // uploads the file to Linq once (POST /v3/attachments, see Linq docs), caches the attachment id
  // until it expires -> { type: 'media', attachment_id }
export async function documentToOutboundPart({ filename, contentType, data })
  // uploads a file we made (the home list PDF), nothing cached -> { type: 'media', attachment_id }
```

- `saveInbound` needs the `db` too: with `DATA_KEY` set the file is written encrypted as `<photoId>.<ext>.enc` (AES-256-GCM, key derived with HKDF info `photo-encryption-v1`, AAD the photo id, raw `iv | tag | ciphertext`) and `photos.path` holds that name. Every reader goes through `readPhotoBytes(db, {id, path})` (`src/core/photo-files.js`), which decrypts in memory (the dashboard route, the upload to Linq, the model input, the PDF export) and reads a plain file as it is. No decrypted copy is ever written to disk. At startup with a key, plain photo files are rewritten as `.enc` and the plain file is removed after the database commit.
- Photos are private: never a public URL. The only way to see one over HTTP is the owner's dashboard session: `GET /api/home/photos/:itemId` (`Cache-Control: private, no-store`, only files under `DATA_DIR/photos/<homeId>/`).
- media.js may create its own cache table (`photo_uploads`) on the `db` it is given.

## Rules for every change

- Node 22, ESM, no TypeScript, no build step. Only extra dependencies allowed: `@anthropic-ai/sdk` and `@luxorai/sandbox` (the Luxor SDK, imported only in `src/luxor.js`, and only when `LUXOR_API_KEY` is set; the voice step reaches it through `luxor.js` too).
- No em or en dash characters in any file.
- No secrets, phone numbers or real personal data in code, tests or logs.
- `npm test` passes before a change is handed over.
