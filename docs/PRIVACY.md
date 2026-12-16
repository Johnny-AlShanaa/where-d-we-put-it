# Privacy: what Where'd We Put It? stores, and how it is protected

This page is for people who use the bot, and for anyone judging it. It says what is stored, what is encrypted and how, what is never stored, what the logs hold, how long things are kept, and which outside services see your data. Where something is not protected, it says so.

## In short

- Your phone number and e-mail address are never stored. The bot keeps only a keyed hash of them (a one-way fingerprint that cannot be turned back into the number).
- With a data key set on the server (`DATA_KEY`), everything you typed or sent is encrypted in the database and on disk: item names, places, descriptions, tags, member names, chat ids, the text of the message mirror, and your photos.
- Server logs hold no message text and no phone numbers, only a pseudonym, a length and a timing.
- Voice messages are turned into text in an isolated sandbox that has no network access and is closed right after. The audio is never saved: not in the database, not on disk, not in a log. Only the words are used, like typed text.
- In a group chat the bot only reacts when it is called by name (or by an iMessage mention, or as the answer to a question it just asked you). Everything else said there is not stored, not shown, not counted and not sent to the AI model. Only the owner of a home can link a group to it, and only people of the home can change things from the group.
- The public live feed on the website shows only the demo phone's own messages. Messages from real users are never shown there.
- Message turns are deleted after 7 days. "Forget everything" wipes a home on the spot.
- Your message text and photos do go to an AI model provider so the bot can understand them, and to an isolated sandbox when you ask for a PDF. A voice message goes to an isolated sandbox too, to be turned into text. That happens in transit only and is described below. Nothing is sent to anyone else.

## What is stored, and how it is protected

| What | Where | Protection |
|---|---|---|
| Item names, descriptions, places, tags, season | SQLite database `DATA_DIR/app.db` | Encrypted field by field (needs `DATA_KEY`) |
| Place history of an item (from and to) | database | Encrypted |
| The boxes of a move (`move_boxes`): the name of a box, its room, and what it needs to take one step back | database | Encrypted (`name`, `room`, `back`). The state (planned, packed, arrived, unpacked), the fragile mark, the version, who changed it last (a member id) and the times are plain, like ids and times elsewhere. The things in a box are ordinary items and protected as such |
| Who has an item right now ("With Maria"), as the member said it or their own name | database | Encrypted (`items.held_by`) |
| Who a thing is kept secret from (a present for Mia): who keeps it and the members it is hidden from | database | Encrypted (`items.secret`). The last secret day (`items.secret_until`) is a plain date. A secret is hidden from the people it names in every answer, page and list, and never shown in the family group or on the public turns |
| Names of homes, display names of members, hints ("last 2 digits"), chat ids | database | Encrypted |
| The name a member goes by (said in chat, set by the owner in the dashboard, or given in an invite) | database (`members.display_name`) | Encrypted, like every other personal text. It is checked first: one line, up to 40 characters, no number or address |
| Names and hints of people invited in advance | database | Encrypted |
| Join requests: chat id and hint | database | Encrypted |
| The group chat a home answers in: its chat id (and a keyed hash of it to find it) | database (`home_groups`) | The chat id is encrypted. Deleted when the home is erased or the group is left |
| An open question to a member (what the bot asked and is waiting for) | database | Encrypted |
| The undo step of each member (what to put back, and a one-line summary) | database | Encrypted |
| The last question the bot asked you, with your message it was about (so a short answer like "the laptop one" makes sense) | memory of the server only | Never written to disk, gone with your next message or after 10 minutes |
| The text of a message turn (the redacted copy kept for the mirror and debugging) | database | Encrypted, deleted after 7 days |
| Photos | files in `DATA_DIR/photos/<home>/` | Encrypted, one file each, name ends in `.enc`. A photo up to 10 MB is kept as it arrived (its metadata, such as the place it was taken, stays inside it). A bigger one is kept scaled down to 4096 px, without that metadata, and the original is not kept |
| Who is who: a member's sender | database | A keyed hash (HMAC-SHA256) only, never the number or e-mail |
| Join codes, dashboard links, dashboard sessions | database | Keyed hashes only, never the value |
| The server's own hashing secret, when `TURNS_SALT` is not set | database (`meta` table) | Encrypted |
| Ids, timestamps, roles, language codes, counters, the hashes above, and for an item the date since someone has it (`held_since`) and how many there are (`count`) | database | Not encrypted (a date and a number say nothing about what you stored; the person and the thing are encrypted) |
| Reminders for lent things: which loan, for whom, when it is due and when it was sent, and who switched reminders off | database (`reminders`, `reminders_off`) | Not encrypted: ids and times only, no text. The chat the reminder goes to is read from the encrypted member row when it is sent; the reminder text is never stored or logged |
| A member's number in the home ("Member 3"), whether the bot asked for their name, and what they may do (delete things, erase the home) | database | Not encrypted: numbers and on/off switches, no text |
| Home invite code (like `TEA-31`) | database | Not encrypted: it is looked up by its text, and it grants nothing by itself (the owner must approve every newcomer) |
| Photo file path, type and size | database | Not encrypted (no content, and the file itself is encrypted) |

The exact list of encrypted columns is `ENCRYPTED_COLUMNS` in `src/core/crypto.js`.

## How the encryption works

- The key. `DATA_KEY` is 32 random bytes, written as base64 or base64url (44 or 43 characters). Make one with `node scripts/new-data-key.mjs`. It lives only in the server's environment (the hosting settings, or a local `.env` that is never committed). It is never stored in the database, never logged and never sent anywhere. A malformed key stops the server at startup, and the message never repeats the value.
- The cipher. AES-256-GCM, with a fresh random 12 byte IV for every value, and the 16 byte authentication tag checked on every read. Two separate keys are derived from `DATA_KEY` with HKDF-SHA256: one for database fields and one for photos, so a value made for one use does not open as the other.
- Stored form. A database value looks like `enc1:` followed by the base64url of IV, tag and ciphertext. A photo file is the IV, tag and ciphertext as raw bytes.
- Bound to its place. The "additional authenticated data" of a database value is `<table>.<column>`, and of a photo file its photo id. A value copied into another column, or a photo file renamed to another photo, does not decrypt. A changed byte does not decrypt either: the read fails, and nothing is guessed.
- Reading. A database opened with the key decrypts these columns transparently, in memory, when they are read. Photos are decrypted in memory when they are shown, sent, read by the AI model or put in a PDF. No decrypted copy of a photo is ever written to disk.
- Searching. Searches and lookups that need the plain text (for example "what is in the garage", or the list of places) are done in the program after decrypting, not in SQL. A sender is found by its keyed hash, which needs no decryption.
- Old data. When the server starts with a key, values that are still plain from an earlier run are encrypted in one database transaction, and plain photo files are rewritten as `.enc` files (the plain file is removed only after the database is saved). Running it again changes nothing and is fast. After a migration that changed rows, the database is compacted once (`VACUUM`, after a WAL checkpoint) so that old plain values do not stay in free pages. Every connection also runs with `secure_delete = ON`, so deleted values are overwritten.
- The right key is checked once at startup, against a small stored check value. With the wrong key, or with encrypted data and no key, the server refuses to start with a clear message and changes nothing. It never overwrites data it cannot read.
- No key. Without `DATA_KEY` the bot works exactly as before, with plain data. In production the server then prints one warning at startup: "DATA_KEY is not set: user data is stored unencrypted".

### What this does protect, and what it does not

It protects the data at rest: a copy of the database file, a backup, a disk image or a leaked volume snapshot shows nothing readable without the key. It does not protect against someone who can run code on the live server or read its environment, because the server holds the key while it runs (it has to, to answer you). It does not hide the shape of the data: how many homes, items and members there are, and when things changed, stay visible. It does not rotate keys: changing `DATA_KEY` later needs a re-encryption step that does not exist yet. The key is not recoverable: if it is lost, the encrypted data is gone for good, so keep a copy somewhere safe, apart from the backups of the data.

## Never stored

- Voice messages (the audio). It is downloaded into the server's memory, sent to a sandbox for one run and then dropped. No file of it is written on our side, and the sandbox that held it is closed and deleted. The words that were understood are not stored either, apart from what a typed message with the same words would also store (for example the item and its place, after you asked to save it).
- Phone numbers and e-mail addresses of senders. A sender is `HMAC-SHA256(secret, normalized number or e-mail)`, where the secret is `TURNS_SALT` when set, else a random one the server makes once (kept encrypted when `DATA_KEY` is set). Setting `TURNS_SALT` in the environment is recommended: then the hashing secret is not in the database at all.
- The numbers of `MIRROR_NUMBERS` (below): they are hashed in memory the same way and compared as hashes.
- Join codes, dashboard links and sessions: only their keyed hashes.

## Logs

The console shows, for each message: a pseudonym (a short hash, not reversible to the number), the direction, the length of the text, the number of photos and the time it took. It never shows message text, a phone number, an e-mail, a photo, a key or a decrypted value. For a voice message there is one more line with the pseudonym, the time in milliseconds, the length of the audio in seconds and the length of the words in characters, or the reason it was not understood. Never the words, never the audio. A voice message counts as one attachment in the message line. In the message mirror it reads "Voice message", and the mirror holds no transcript of it, not even for the demo phone. Errors from other services are logged by HTTP status only. A second try after a failed model call or a failed send adds a status, the word "timeout" or "network", and a count, never text. The clean-up of unused photos logs how many it removed, never which. Startup messages about configuration say what is wrong, never the value (for example "2 entries ignored", not which ones).

## The public live feed

The companion web page has a live feed backed by `GET /api/turns`. It shows only turns of senders listed in the server setting `MIRROR_NUMBERS` (the demo phone), which is empty by default, meaning the feed shows nothing at all. Each turn gets a `public` flag when it is written, decided by comparing keyed hashes, (when a number is taken out of the list, its older turns are hidden at the next start), and the feed returns only flagged turns, with phone numbers and e-mails inside the text already masked and the pseudonym instead of the sender. Everyone else's messages are stored (redacted, encrypted, for 7 days) but are never served. The web tester on the page runs on a throwaway in-memory sample home and writes no turns.

## How long things are kept

| What | How long |
|---|---|
| Message turns (the redacted text copies) | 7 days. Deleted at startup and then at most once an hour |
| Join requests | Open ones expire after 15 minutes and are deleted after 7 days |
| Dashboard links and sessions | 15 minutes and 2 hours |
| Web tester sample homes | 24 hours, in memory only |
| Items, places, history, photos | Until you delete them, or say "forget everything" |
| The boxes of a move | Until the move is ended on the page, the box is taken out of it, or you say "forget everything" (the things in the boxes are ordinary items, see above) |
| A photo that nothing uses (a message that failed after its photos were stored, a photo the answer did not use, a broken picture, a question that ran out) | Removed, file and record, right after that message, and by a clean-up at start and every 6 hours for what is at least an hour old. A photo stays while an item (a deleted one too, because undo brings it back), an open question or an undo step still points to it |

A member's name is used where the home shows who saved a thing: in answers, the dashboard, the home list PDF and the messages to the owner (for example "Tom (***14) wants to join", which is masked without a name). It is asked for once, can be ignored, and the owner can correct or clear it in the dashboard. Whoever may erase the home is the owner's choice (off by default for everybody else), and the owner is told by name when somebody else did.

"Forget everything" (the bot asks yes or no first, and for a voice message it asks you to type the YES, so a mishearing cannot delete a home) deletes the home's items, their history, their photos (the files too), the boxes of a move, open questions and undo steps. Deleted values are overwritten in the database file (`secure_delete`), and a photo file is removed from disk.

## Who else sees your data

These services handle your data for a moment, to do what you asked. None of them is a place where the bot keeps your data.

- The messaging service (Linq) carries your iMessages to the bot and back. It sees them as the messaging service. Photos the bot sends back are uploaded there so they can be attached to a reply.
- The AI model provider reads your message text, and the photo if you sent one, together with the item names, places and descriptions of your home that are needed to answer, who saved each thing (the names of the members, or "Member N" for a member without one) and the name of the person writing, so the bot can understand what you wrote and find your things. This is in transit, per message. The photo it gets is a scaled copy (at most 1600 px on a side) made in memory for that call, without the metadata of the original (no location, no camera data). The data is decrypted in memory just for that call. What the provider does with API traffic is governed by its own terms, which this project does not control.
- An isolated Luxor sandbox turns a voice message into text. A new sandbox is made from a prepared image that holds an open speech model (the speech is understood there, not by an outside speech service), it has no outbound network at all, it receives the audio and nothing else (no number, no hash, no home data), and it is closed right after, also when something goes wrong. The audio is deleted with it. The limits (60 seconds of speech, a number of voice messages per person and per day) keep it from being abused. When it is switched off or fails, you are asked to type the message, or to use the microphone key on the iPhone keyboard.
- An isolated Luxor sandbox makes the PDF when you ask for the home list. It receives the list's text and photos only (never phone numbers, hashes or the invite code), has no network access for the page, and is closed after every list. The photos are decrypted in the server's memory and sent to it for that one run.
- The hackathon platform gets a count of users: one hashed id per sender (a keyed hash, different from the one stored in the database), nothing else.
- Your hosting provider runs the server and holds the storage volume. With `DATA_KEY` set, what is on that volume is encrypted.

## Running it

- Put `DATA_KEY` in the hosting settings, not in the repository. Make a key with `node scripts/new-data-key.mjs` (it prints the key once, so run it in a private terminal), or `node scripts/new-data-key.mjs --env` to add one to a local `.env` without showing it. The second form refuses if the file already has a key.
- Encryption needs Node 22.16 or newer. The server stops with a clear message on an older one when a key is set.
- Set `MIRROR_NUMBERS` to the demo phone's number (comma separated; phone numbers in international form like `+14155550123`, or e-mails) to fill the live feed. Leave it empty to show nothing.
- Command line tools that open the same database, like `scripts/invite.mjs`, need the same `DATA_KEY`.
- To check a copy of the data: with the key set, a plain text search of the database file, its `-wal` file and the photo folder finds none of the stored words (the tests do exactly this).

## Questions

The code is the reference: `src/core/crypto.js` (fields), `src/core/photo-files.js` (photos), `src/core/protect.js` (the startup check and the migration), `src/core/numbers.js` (the mirror list), `src/store.js` (retention). The tests in `test/crypto.test.mjs`, `test/data-protection.test.mjs` and `test/mirror-numbers.test.mjs` show each claim above being checked.
