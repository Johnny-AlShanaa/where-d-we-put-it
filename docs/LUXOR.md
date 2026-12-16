# The home list, made in a Luxor sandbox

Any member can text "send me the list of everything" (or "PDF of our stuff", "inventory for the insurance", "schick mir die Liste", in any language) and gets a PDF of everything the home saved: grouped by place, each thing with its photo, who saved it and when. The owner can also download the same PDF from the dashboard ("Download the home list (PDF)"), and the sample home at `/home?demo=1` has the same button for anyone who wants to try it without a phone.

The PDF is not made on our server. It is made by a full headless Chrome inside a fresh, isolated [Luxor Sandbox](https://www.npmjs.com/package/@luxorai/sandbox) VM that exists for that one list and is closed right after.

## What runs in the VM, and why it is isolated

Per list, `src/luxor.js` does exactly this, in this order:

1. Creates a sandbox session (from the snapshot in `LUXOR_SNAPSHOT_ID`, or from the base image and installs Chrome first). Name `home-list-<8 hex>`, tags `wheres-it` and `home-list`, a time limit a few minutes past the job's own limit so a VM that cannot be closed still ends by itself.
2. Runs `google-chrome --version` in the VM. The version it answers is the proof that a real Chrome is there.
3. Writes the document and the photos into `/home/tenki/job` (`list.html`, `photos/p001.jpg`, ...). The document is built on our server from the home's data; every piece of user text is escaped.
4. When there are photos, shrinks them inside the VM (ImageMagick, at most 1000 px, JPEG) so the PDF stays small.
5. Runs `google-chrome --headless=new --no-sandbox ... --host-resolver-rules="MAP * ~NOTFOUND" --print-to-pdf=/home/tenki/job/out.pdf file:///home/tenki/job/list.html` under a hard time limit. The page cannot load anything from the network: every host name fails.
6. Reads `out.pdf` back, checks that it really is a PDF, and closes the session. The close also happens on every error and timeout, in a `finally`.

Why a sandbox and not Chrome on our server: the document is made from text that members typed and from photos they sent. Rendering that in a browser is the riskiest thing the bot does. In the VM, a hostile name or a broken image can only hurt a throwaway machine that holds nothing else (no database, no keys, no other home) and is deleted within the minute. Our server only ever handles the finished PDF bytes.

What goes into the VM: the home's name (or a generic one), things with their place, description, the display name of the member who saved them and the date, the photos Chrome can show (JPEG, PNG, GIF, WebP, up to 150 photos and 100 MB, newest first; HEIC and other formats are left out). What never goes in: phone numbers, e-mail addresses, sender hashes, the invite code, member ids, file paths.

## Setup (once)

1. Get a Luxor API key and put it in `.env` as `LUXOR_API_KEY` (and in the host's variables). The key lives on the server only: it is never sent to a page, never logged, never committed. It starts with `lx_` or `tk_`; a value of another shape is treated as "not configured".
2. Make the Chrome snapshot, so a list does not install Chrome every time:

   ```
   node --env-file=.env scripts/luxor-setup.mjs
   ```

   It starts a sandbox, installs Chrome and the fonts (Latin and Arabic) and ImageMagick, checks `google-chrome --version`, takes a snapshot, closes the sandbox, and proves the snapshot by rendering a tiny PDF from a new sandbox. Progress goes to stderr. The only thing on stdout is the snapshot id. Put it in `.env` as `LUXOR_SNAPSHOT_ID` (and in the host's variables). It takes a few minutes and is needed again only if you want a newer Chrome.
3. Restart the server.

Without `LUXOR_SNAPSHOT_ID` everything still works, but each list installs Chrome first and takes several minutes (too slow for chat). Without `LUXOR_API_KEY` the feature is off: the bot says it cannot make the list right now, the dashboard says the PDF maker is not switched on, and no file is made.

| Variable | Meaning |
|---|---|
| `LUXOR_API_KEY` | the Luxor key, server side only |
| `LUXOR_SNAPSHOT_ID` | the snapshot with Chrome inside (from the setup script) |
| `LUXOR_DAILY_CAP` | lists per UTC day for the whole app, iMessage and both web buttons together. Default 100, `0` switches lists off |

## Limits

| Limit | Value |
|---|---|
| One home | 3 lists per hour (iMessage and dashboard together) |
| Sample home (`/home?demo=1`) | 2 per web session per hour, and 6 per address per hour |
| Whole app | `LUXOR_DAILY_CAP` per UTC day (default 100) |
| Sandboxes at once from this server | 2; a few more may wait up to 20 s, then the answer is "busy" |
| Time for one list | 120 s with a snapshot |
| Size | at most 1000 things, 150 photos, 100 MB of photos, a PDF under 30 MB |

A list is counted when it is accepted, and given back only if no sandbox was started for it (all places taken, or no key). An empty home is answered before anything is counted.

## What the user sees when it does not work

Never a made-up file. Over iMessage: one short honest line in the asker's language ("I can't make the list right now, please try again later", "nothing saved yet", "I already made a few lists in the last hour"). In the dashboard: a plain sentence per error, `nothing_saved`, `too_many_requests`, `busy`, `render_timeout`, `render_failed`, `not_configured` (see `docs/DASHBOARD_API.md`).

## How to verify a real run

- The footer of every page of the PDF says "Rendered in an isolated Luxor sandbox", with the sandbox session id, the Chrome version the VM reported and how long the sandbox took to be ready. These come from the VM's own answers; the footer is left out when there is no proof.
- The dashboard download answers with the same facts in headers: `X-Luxor-Session`, `X-Luxor-Chrome`, `X-Luxor-Render-Ms`.
- The server log has one line per list: `[luxor] render ok session=<id> chrome=<version> ready=<ms> total=<ms> files=<n> pdf=<bytes> snapshot=<true|false>`, or `[luxor] render failed code=<code> step=<step> err=<error name>`. Never the document, a photo or a key.
- In the Luxor console the session appears under its name `home-list-<8 hex>` with the tags `wheres-it` and `home-list`, and is closed right after the list.
- Try it: open `/home?demo=1`, go to Things, press "Download the home list (PDF)" and wait about 30 seconds.

## What the tests cover (and what they cannot)

The tests (`npm test`) run against a fake Luxor client and never call Luxor: the session is closed on success, on every error and on every timeout; the Chrome command and the job paths; the PDF bytes and the proof; the concurrency limit; the not-configured path; the limits and the daily cap; HTML escaping of every piece of user text; the iMessage note and follow-up delivery; the routes. Those fakes exist only in `test/`. In production the only path is the real SDK.

What needs a real key to check: the first real session (creating a VM, installing Chrome from the base image, the snapshot and restoring it), that Chrome's flags work in the VM exactly as in the tests, and the real timing.


# The picture of the house, drawn in a Luxor sandbox

A member can text "show me the house" (or "send me a picture of our home", "فرجيني البيت", "zeig mir das Haus", "muéstrame la casa", "montre-moi la maison") and gets a picture: the drawn house of the `/map` page with every saved thing in its room. On the front page a visitor can press "Draw this house" and watch the same job run on a real machine, step by step.

Like the list, the picture is not made on our server. Headless Chrome draws it inside a fresh Luxor sandbox that exists for that one picture and is closed right after.

## What runs in the VM, and why it is isolated

Per picture, `renderPicture` in `src/luxor.js` does exactly this:

1. Creates a sandbox session from the snapshot in `LUXOR_SNAPSHOT_ID`. Name `house-<8 hex>`, tags `wheres-it` and `house`, the same size as the list, a time limit a few minutes past the job's own limit. A picture needs the snapshot (Chrome is already in it): without it the picture is off, because installing Chrome takes minutes.
2. Then two things at the same time on that one machine, so the job is one round trip shorter:
   - one command asks the machine who it is: `uname -sr` (the kernel), `nproc` (the cores), the memory in MB from `/proc/meminfo`, and `google-chrome --version`;
   - the page is written to `/home/tenki/house.html` and `google-chrome --headless=new --no-sandbox --disable-gpu --hide-scrollbars --window-size=1080,1320 --virtual-time-budget=4000 --host-resolver-rules="MAP * ~NOTFOUND" --screenshot=... file:///home/tenki/house.html` runs under a hard time limit. The page cannot load anything from the network: every host name fails. Then ImageMagick `convert` makes a JPEG (quality 88) of the PNG when it is in the snapshot, else the PNG is kept.
3. Reads the file back, checks its first bytes (it must really be a JPEG or a PNG) and takes its width and height from the file itself, hands the picture over, and closes the session. The close also happens on every error, timeout and when the visitor leaves, in a `finally`.

What goes into the VM: the page (`public/house-picture.html`) with one data object in it: the home's name (or none), the date, and for each saved thing its name, its place, who has it when it is lent, and how many there are. What never goes in: any thing that is kept secret from somebody at home (not even for the member who keeps it: a picture is passed around), photos, ids, phone numbers, the invite code, the names of members (only the name of who holds a lent thing). The data is put into the page in `src/house-picture.js` (`collectHouse`, `buildHouseDocument`): JSON with `<`, U+2028 and U+2029 escaped, in place of the marker `/*HOUSE_DATA*/null`, which must be in the page exactly once.

Everything a visitor reads about the machine comes from the machine's own answers (the numbers of the first command, the times measured around each call). Nothing is made up: a line the machine did not answer well is `null` and the page shows nothing for it.

## The steps (what the front page shows)

`renderPicture` tells each step as it really happens (`onStep`), and `POST /api/demo/house` writes one JSON line per step (`application/x-ndjson`), flushed at once:

| Line | When | Numbers |
|---|---|---|
| `{"step":"start","items":14}` | the job was accepted | how many things are drawn |
| `{"step":"ready","ms":1311,"session":"...","kernel":"Linux 6.18.67","cores":2,"memory_mb":1964}` | the machine answered who it is | `ms`: how long the VM took to be created |
| `{"step":"chrome","version":"159.0.8154.58"}` | same answer | the Chrome of the machine |
| `{"step":"drawn","ms":2263}` | the picture is on the machine's disk | `ms`: the writing of the page and Chrome |
| `{"step":"picture","type":"image/jpeg","width":1080,"height":1320,"data":"<base64>"}` | the picture was read back, before the VM is closed | size read from the file |
| `{"step":"closed","ms":196,"total_ms":4121}` | the VM answered that it is closed | the close, and the whole job |
| `{"step":"error","code":"busy"}` | instead of the rest, as the last line | `busy`, `timeout` or `failed`, never the error text |

`closed` is only said after the VM itself said it is closed, and never after a failed job. A visitor who closes the page ends the job at its next step; the VM is closed and nothing is written to a closed connection.

## Setup

The same key and snapshot as the list (see above). One more variable:

| Variable | Meaning |
|---|---|
| `LUXOR_HOUSE_DAILY_CAP` | pictures per UTC day for the whole app, iMessage and the front page together. Default 200, `0` switches pictures off |

Without `LUXOR_API_KEY` or `LUXOR_SNAPSHOT_ID` the picture is off: the bot says it cannot draw the house right now, the route answers `503 {"error":"not_configured"}`, and `GET /api/demo/home` says `house_ready: false` so the page can hide its button. The server prints one warning at start when the key is there but the snapshot is not.

## Limits

| Limit | Value |
|---|---|
| One home (iMessage) | 6 pictures per hour |
| Front page (sample home) | 3 per web session per hour, and 12 per address per hour |
| Whole app | `LUXOR_HOUSE_DAILY_CAP` per UTC day (default 200) |
| Sandboxes at once from this server | the same 2 places as the list: a picture may wait up to 20 s behind a list, then the answer is "busy" |
| Time for one picture | 40 s |
| Size | at most 1000 things on the picture, a file under 8 MB |

A picture is counted when it is accepted, and given back only if no sandbox was started for it (all places taken, no key, the visitor never got the note). An empty home is answered before anything is counted. In a group chat the picture is never made: it is a private thing, like the list.

## What the user sees when it does not work

Never a made-up picture. Over iMessage: one short honest line in the asker's language ("I can't draw the house right now, please try again later", "there's nothing saved in your home yet", "I already drew your house a few times in the last hour"). A picture that was drawn but could not be sent gets "I drew your house but couldn't send the picture". On the front page: the last line of the stream is `{"step":"error","code":"busy|timeout|failed"}` and the page says so; before the stream a plain JSON error (`429` with `Retry-After` and the `scope`, `503 not_configured`, `409 nothing_saved`, `400`).

## How to verify a real run

- The numbers in the steps are the machine's: kernel, cores, memory, Chrome version and the session id. Compare the session id with the Luxor console: the session is named `house-<8 hex>` with the tags `wheres-it` and `house` and is closed right after.
- The server log has one line per picture: `[luxor] house ok session=<id> chrome=<version> ready=<ms> draw=<ms> close=<ms> total=<ms> bytes=<n> <mime> <w>x<h>`, or `[luxor] house failed code=<code> step=<step> err=<error name>`. The route adds `[house] who=<pseudonym> ok|failed|left ...`. Never the page, the things or a key.
- A real run with a made-up home, no server needed: build the data with `collectHouse` (`src/house-picture.js`), the page with `buildHouseDocument`, and call `renderPictureInSandbox({ html, width: 1080, height: 1320, onStep })` from `src/luxor.js` with `node --env-file=.env`. Check that the picture is 1080 x 1320 and that the steps come in the order above.
- Through the route: start the server with `DEMO_API=1`, then `curl -N -X POST -H "X-Demo-Session: s0123456789abcdef01234567" -H "Content-Type: application/json" -d '{}' http://localhost:3000/api/demo/house` and watch the lines arrive one by one.
- Measured on 2026-12-16 with the placeholder page, four real runs: the whole job took 4.1 to 5.2 s; the VM was created in 1.3 to 2.3 s, the machine answered about 1.4 s after that (while the drawing already ran), the drawing took 1.9 to 2.3 s, the close 0.2 to 0.6 s; the JPEG was 117 to 127 KB and exactly the size asked for (1080 x 1350 that day, 1080 x 1320 since the evening). Two commands ran at once on one VM without trouble. A visitor who left in the middle ended the job at the next step and the VM was closed.

## What the tests cover (and what they cannot)

The tests (`npm test`) run against the fake Luxor client (`test/luxor-picture.test.mjs`, `test/house-picture.test.mjs`, `test/house-chat.test.mjs`, `test/house-api.test.mjs`, `test/house-ask.test.mjs`): the session from the snapshot, its name and tags, the few calls it makes, the order of the steps and their numbers, `closed` only after the close answered, the VM closed on every error, timeout and abort, a step handler that throws, the shared places, JPEG and PNG by their own bytes, what goes into the page and what never does, the limits and the daily cap, the words that ask for it in five languages, the group chat, the stream and a visitor who leaves.

What needs the real service: Chrome's flags and ImageMagick in the real snapshot, the real timings, and whether a VM from a newer snapshot still answers the same four commands. The page itself (`public/house-picture.html`) is drawn by the real Chrome only in a real run.


# Voice messages, turned into text in a Luxor sandbox

An iPhone voice memo reaches us as an audio attachment (Linq delivers it as M4A, mime `audio/mp4` or `audio/x-m4a`, and does not turn it into text). The bot understands it like typed text: the speech becomes words in an open speech model (faster-whisper, the "small" Whisper model) inside a fresh, isolated Luxor sandbox VM that exists for that one message and is closed right after. From then on the words are the message: save, ask, undo, "which place?", no, help, everything text can do. The one exception is "forget everything", see below.

## What happens, in order

1. The audio part arrives. `src/inbound.js` calls `voice.prefetch` at once, so the work runs during the 2 second quiet time the processor waits anyway (a photo and its caption arrive as two events). That is why a voice message is answered in about 7 seconds in all, not 9.
2. `src/voice.js` checks that voice is on (key and snapshot), that the audio is not over 10 MB (the cap photos have) and that the limits below are not used up. If not, nothing is started and the person gets one line (see "What the user sees").
3. The audio is downloaded with the same function as photos (`download` in `src/media.js`): https only, the 10 MB cap, the Linq key only for `cdn.linqapp.com` after a 401 or 403, an own limit of 8 seconds. It stays in memory: it is never written to our disk or database. A look at its first bytes must say "audio" (M4A, CAF, WAV, MP3, OGG, FLAC, AMR, AIFF, WebM); a picture or a PDF that was sent as audio never reaches a VM.
4. `src/luxor-voice.js` creates a sandbox from the voice snapshot (name `voice-<8 hex>`, tags `wheres-it` and `voice`, **no outbound network at all** (`allowOutbound: false`), a time limit two minutes past its own budget so a VM that cannot be closed still ends by itself). It writes `audio.bin` and `src/voice-transcribe.py` into `/home/tenki/voice-job`, runs the script, reads one json line and closes the VM in a `finally`: on success, on every error and on every timeout.
5. The script (Python, inside the VM only) runs faster-whisper "small" with int8, 4 CPU threads, one decoding pass (no retries that invent text), no carrying of earlier text, and the voice activity filter. A clip of up to 20 seconds is searched with beam 5 (better words, about a third of a second more), a longer one with beam 1. It picks the language (see "Which language" below), prints the sentences with Whisper's own confidence numbers, and refuses audio over 60 seconds before it transcribes it.
6. Back on our server `judgeFile` drops every doubtful sentence (below). What is left, joined, is the transcript. Nothing left means "nothing heard".
7. When the batch is handled, `voice.handle` gives the agent the transcript as the message text: typed text first, then the words, photos kept, audio parts removed. Everything after that is the normal flow, so the reply language, the commands and the model call are the same as for typed text.

## Which language

Whisper first guesses one of 99 languages. On a two second voice message with an accent that guess is often wrong: a real "Where is my passport?" from an iPhone was heard as Persian (0.71, English 0.16), the words came out as nonsense in Arabic letters with log probability -1.05, and the filter below dropped them, so the person read "I couldn't make out any words". Written as English, the same clip gives the exact sentence with -0.20. So `pick_language` in `src/voice-transcribe.py` decides:

| The guess | What is written |
|---|---|
| A language the bot speaks (en, ar, de, es, fr), 0.7 or more | That language |
| Any other language, 0.9 or more | That language |
| Everything else | The most likely of the five languages, where the one this person is usually answered in counts three times |

If neither the language (under 0.9) nor the words (log probability under -0.6) are sure in a clip of up to 20 seconds, it is written once more in the person's usual language and the surer text wins. The usual language is only a hint: a clear German sentence in an English home stays German. The log line has `lang=` (written) and `heard=` (the first guess and its probability). `test/voice-language.test.mjs` runs this code with the numbers of the real clip.

## Silence and noise

The model makes up sentences on silence and on noise ("you", "Thanks for watching", subtitle credits, a line of the same characters). Three layers stop that, and a doubtful result is "nothing heard", never a guess:

| Layer | What it does |
|---|---|
| Voice activity filter (in the script) | Cuts silence and plain noise before the model sees it. With it, a silent file and a file of loud noise (white, pink and brown) gave no sentence at all in the real check |
| Whisper's numbers (`isDoubtful` in `src/luxor-voice.js`) | A sentence is dropped when the no-speech probability is above 0.6, the average log probability below -1.0, or the compression ratio (the same sounds over and over) above 2.4. For comparison, without the filter silence gave "you" with no-speech 0.94, and noise gave a row of one character with compression 14 to 21; real speech has no-speech 0.0 to 0.2 and log probability -0.15 to -0.6 |
| Known inventions | A sentence that is only a bracket note ("[Music]"), a note sign, subtitle credits or "thanks for watching" is dropped even when its numbers look fine |

## Limits

| Limit | Value |
|---|---|
| Length | 60 seconds of speech per voice message. Longer gets "that voice message is too long, please send a shorter one". A file over 10 MB is the same answer before any download |
| Audio parts in one message | 3. A fourth is answered as "too long" |
| One sender | 30 voice messages per UTC day (in memory, by pseudonym) |
| Whole app | `LUXOR_VOICE_DAILY_CAP` per UTC day, default 200, `0` switches voice messages off |
| VMs at once | 3 for voice (the home list has its own 2). A fourth may wait up to 3 seconds for a place, then the answer is "can't right now". Other chats are never held up: each chat has its own queue, and the slow job of one chat does not block another |
| Time for one voice job | 15 seconds from the request to the transcript (download not included, it has 8 more). The whole answer, with the 2 second wait and the model call, was 6.5 to 7.3 seconds in the real check |

A voice message is counted when it is accepted and given back only when no VM was started for it (download failed, not audio, no free place, no key).

## What the user sees when it does not work

One short honest line in the language of the message (typed text, else the home language, else English), never silence and never the general help text. It always says what to do instead: type it, or tap the microphone key on the iPhone keyboard, which turns speech into text. There are three lines (`VOICE_COPY` in `src/voice.js`, in the five languages of the other fixed texts): "I can't understand voice messages right now" (no key, no snapshot, a limit used up, no free VM, a failure, a time out), "that voice message is too long" and "I couldn't make out any words" (silence, noise, only doubtful sentences). When the same message also has typed text or a photo, that part is answered as usual and the line follows the answer. A voice message from a new sender with voice off makes no home.

## "Forget everything" is never confirmed by voice

A mishearing must not delete a home. While the "forget everything" question is open, a spoken yes (any "yes", "ja", "sí", "oui", "نعم", with or without punctuation) is not taken: the person is asked to type YES, nothing is deleted, and the question stays open. A spoken no, or any other words, cancel the question like typed ones do. Asking to forget everything by voice is fine, the confirmation is what has to be typed.

The other fixed commands match what the model writes ("Help.", "Yes." with a capital letter and a full stop), because the agent already ignores case and punctuation.

## Setup (once)

1. `LUXOR_API_KEY` in `.env` (see above).
2. Make the voice snapshot:

   ```
   node --env-file=.env scripts/luxor-voice-setup.mjs
   ```

   It starts a sandbox (4 CPU cores, 4 GB), makes a Python venv, installs exactly the pinned versions in `scripts/voice-requirements.txt` (wheels only), downloads the "small" model at a fixed commit, checks that everything imports, takes the snapshot, closes the VM, and proves the snapshot: a NEW sandbox from it transcribes a spoken M4A (`scripts/voice-check.m4a`) through the same code the bot uses, and the words have to come back. Progress goes to stderr; the only thing on stdout is the snapshot id (ids are not secret). It takes about 3 minutes and uses 2 sandboxes. Put the id in `.env` as `LUXOR_VOICE_SNAPSHOT_ID` (and in the host's variables), then restart the server.

Why the versions are pinned: with the newest PyAV (19.1.0 on 2026-12-15) faster-whisper 1.2.1 cannot read any audio ("open() got an unexpected keyword argument 'metadata_errors'"). PyAV 15.1.0 installs from a wheel and decodes M4A, so it is held there, together with every other package. Move it only with a faster-whisper that no longer passes that argument.

Without `LUXOR_VOICE_SNAPSHOT_ID` (or without the key) voice messages are off and answered with the "can't right now" line. The server prints one `[config]` warning at boot when the id is malformed or the key is missing.

| Variable | Meaning |
|---|---|
| `LUXOR_API_KEY` | the Luxor key, server side only (shared with the home list) |
| `LUXOR_VOICE_SNAPSHOT_ID` | the snapshot with the speech model inside (from `scripts/luxor-voice-setup.mjs`) |
| `LUXOR_VOICE_DAILY_CAP` | voice messages per UTC day for the whole app. Default 200, `0` switches them off |

## How to verify a real run

- Server log, one line per voice message: `[voice] who=<pseudonym> ok ms=<total> audio=<s>s len=<characters> ready=<ms> run=<ms>`, or `... nothing ...`, or `... skipped reason=<off|limit|too_long|busy|timeout|failed>`. And one `[luxor] voice ok session=<id> ready=<ms> load=<ms> run=<ms> total=<ms> audio=<s>s len=<n> kept=<n> dropped=<n>` (or `voice failed code=<code> step=<step> err=<name>`). Never the transcript, never the audio, never a phone number.
- In the Luxor console the session appears as `voice-<8 hex>` with the tags `wheres-it` and `voice`, and is closed right after.
- Real timings, measured 2026-12-15 (4 to 7 seconds of speech, English, German, French and Spanish M4A files, plus WAV): the sandbox is ready in 0.4 to 0.8 s, the model loads in 1.2 s, the transcription takes 2.0 to 2.3 s (0.9 s for silence), the whole VM job is 4.5 to 5.6 s. A full simulated message (webhook event, 2 s wait, sandbox, brain, send) took 7.3 s for a 7 second statement and 6.5 s for a 2.5 second question.
- The speech model is "small" on purpose: "medium" takes 11 s. English, German, French and Spanish were word perfect on clean speech, with one near miss ("spare keys" heard as "spear keys"); Arabic has small mistakes with this model.

## What the voice tests cover (and what they cannot)

The tests (`npm test`) run against a fake Luxor client and never call Luxor or the model: the VM is closed on success, on every error and on every timeout; its options (the snapshot, no outbound network, the time limit); the exact command; the judgement of Whisper's numbers with the numbers real silence and noise gave; the limits and their refunds; the language of each line; the order of replies in a chat and that a slow chat does not hold up another; the flows save, ask, undo, "which place?", yes and no through the real agent with a fake model; that a spoken yes never deletes. What needs the real service: the model's own output on real recordings and the real timing, which is why the numbers above come from a real run.
