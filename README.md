<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/brand/logo/lockup-horizontal-dark.svg">
    <img src="public/brand/logo/lockup-horizontal.svg" alt="Where'd We Put It?" width="320">
  </picture>
</p>

# Where'd We Put It?

A shared memory for everything stored at home, inside iMessage.

You text a photo of a box and where it went ("Christmas lights, garage, top shelf"). Weeks later anyone in your home texts "where are the Christmas lights?" in any language and gets the place back, with the photo. No app, no login, no form.

Built for the Merry Shipmas hackathon, Linq challenge "One Text Away".

## What you can text it

| You send | It does |
|---|---|
| A photo, with or without words | Describes what is in it and saves it with the place (asks for the place if you did not say it) |
| "the drill is in the basement, blue case" | Saves the item and the place |
| "where is the drill?" or "wo ist die Bohrmaschine?" | Answers with the place and the photo |
| "what's in the garage?" | Lists what is stored there |
| "I moved the drill to the shed" | Updates the place and keeps the history |
| "box 7 is in the garage, it has the Christmas lights" | Saves the box with its number. Ask "what's in box 7?" later. Numbered labels to print are at `/labels` |
| "I lent the drill to Sam" | Remembers who has it. Whoever asks for the drill hears that Sam has it, and "Sam gave it back" returns it to its place |
| (nothing, two weeks after you said who has a thing) | It asks you in private whether the thing is back, and once more two weeks later. Say "remind me in 3 days" to pick the time (minutes and hours work too, like "in 2 hours"), "no reminder" to stop, "remind me again" to turn it back on |
| A photo of the fridge and one of the pantry, then "do we have flour?", "what can I cook?" or "what am I missing for pancakes?" | Answers from the food you have, gives a short recipe, and leaves out what is used up ("we're out of milk") |
| "put sugar on the shopping list", "what do we need to buy?", "bought the sugar" | Keeps the list for the whole family: what you put on it, plus everything that is used up. What you bought goes back to its place |
| "oops, undo that" (any wording, any language) | Undoes your last change |
| `JOIN TEA-31` | Asks the owner of that home to let you in. The owner gets a one-time 4-digit code, gives it to you, and you text it back. Then the whole family shares one memory |
| `dashboard` (the owner only) | Sends a one-time link to the owner's dashboard (members, invites, join requests, items) |
| Open `/map` | The same home as a drawn house: every thing is a tag in its room. Text "the drill is in the car now" and the tag flies to the car. Drag a tag and the bot knows the new place. Put something in a room the house does not have ("the kids' room", "second kitchen", "Mia's room") and the house grows by that room. [Try it with a sample home](https://where-d-we-put-it-production.up.railway.app/map?demo=1) |
| "send me the list of everything", "PDF of our stuff", "inventory for the insurance", "schick mir die Liste" (any member, any language) | Answers with a short note at once, then sends a PDF of everything saved: grouped by place, each thing with its photo, who saved it and when. The PDF is made by headless Chrome inside an isolated Luxor sandbox (see `docs/LUXOR.md`) |
| A voice message (an iPhone voice memo, up to 60 seconds) | Understood like typed text: it saves, answers, undoes. The speech becomes words in an open speech model inside an isolated Luxor sandbox that is closed right after, and the audio is never stored. If it cannot (off, too long, nothing heard), it says so in one line and asks you to type it. Only the final "yes" of "forget everything" must be typed (see `docs/LUXOR.md`) |
| Anything, in iMessage | Typing dots while it works, a heart on a photo it saved and on your "thanks", its answer attached to your message when you wrote again in between, a tap-to-answer poll for "which one?" (`LINQ_POLLS=1`), and its contact card after the first answer |
| `Tag, where is the charger?` in the family's iMessage group chat | The bot answers there, but only when it is called by name (or by a mention, or as the answer to its own question). Everything else said in the group is dropped at once: not stored, not logged, not counted. The owner links a group to the home by calling the bot in it once ("Tag, hi"), anyone in the home can then ask and save, people outside it can only ask, and "Tag, leave" stops it |
| `group` (the owner, in the private chat) | Asks "Reply YES to open it", then the bot opens one group chat with everybody of the home itself and names it. Everyone in the group sees each other's number, which is why it asks first |
| "forget everything" | Asks yes or no first, then wipes the home |

The first message can be anything: a greeting, a photo or a question. The bot creates the home, answers, and tells you the code to share with the rest of the family.

## How it works

```
iPhone (iMessage) -> Linq -> POST /webhook
  verify signature (Standard Webhooks, 300 s replay window), answer 200 at once
  -> agent: fixed commands (welcome, help, join, yes/no) without the model
  -> otherwise one model call with the home's catalog (and the photo, if any)
     returns a validated decision: language, reply, actions, photos to show
  -> actions run in one database transaction (add, move, rename, delete, undo)
  -> reply sent through the Linq API, with the saved photo attached
```

- One model call per message, structured output checked against a schema, one retry on invalid output, hard timeout. Typical reply time is 2 to 4 seconds end to end.
- A photo is read once, when it is saved. Later questions search the saved text, so answers stay fast and cheap.
- Photos are uploaded to Linq ahead of time, so a reply with a photo does not wait for an upload.
- The home list PDF is the one slow job (about 30 seconds). The bot answers at once, then a background job makes the PDF in a fresh Luxor sandbox and sends it to the same chat when it is done. The chat stays usable meanwhile. Each home can ask for 3 lists an hour, and the whole app has a daily cap (`LUXOR_DAILY_CAP`).

## Privacy

- Phone numbers are never stored. Each sender is an HMAC-SHA256 hash.
- With `DATA_KEY` set, everything users type or send is encrypted at rest: names, places, tags, chat ids, message text (AES-256-GCM, a new IV per value) and photo files. Existing plain data is encrypted at startup. What is stored, what is encrypted, who else sees it and how long it is kept: `docs/PRIVACY.md`.
- Photos stay on the server. They are never given a public URL.
- `GET /api/turns` shows the last 5 turns (up to 6 with `?limit=6`, as our page does) of the senders listed in `MIRROR_NUMBERS` (the demo phone), with phone numbers and emails redacted. Empty list: nothing is shown. Turns are deleted after 7 days.
- Server logs hold no message text: only a pseudonym, lengths, photo count and timing.
- The web tester runs in its own in-memory database and never touches real homes.
- The home list is rendered inside a throwaway Luxor sandbox that is closed after every list. It receives only the list's text and photos, never phone numbers, hashes or the invite code, and it has no network for the page. The Luxor key stays on the server (`LUXOR_API_KEY`).
- A typed home code never joins anyone by itself: the owner approves each newcomer with a one-time code that is stored only as a hash.
- The operator's stats page (`docs/ADMIN.md`) shows counts only: never an item, a place, a name, a contact, an id, a message or a photo. It exists only while `ADMIN_NUMBERS` is set, and the admin contacts are compared by the same keyed hash as every member.

## Endpoints

| Route | What |
|---|---|
| `GET /` | Companion page: one-tap "Text START" button, web tester, live mirror |
| `GET /brand/*` | Logo, icons, font and colour tokens from `public/brand` (`src/brand.js`): svg, png, woff2, css and txt only |
| `GET /api/health` | Health check |
| `GET /api/turns` | Last 5 turns of the `MIRROR_NUMBERS` senders only, redacted. Nothing when the list is empty |
| `POST /api/brain` | Web tester for people without an iPhone. Body `{"text": "...", "session": "..."}`, answer `{"reply": "...", "photos": []}`. Off unless `DEMO_API=1`, and rate limited |
| `POST /webhook` | Signed Linq events |
| `/api/home/*` | The owner's dashboard API (magic link, session cookie, members, invites, join requests, items, photos). See `docs/DASHBOARD_API.md` |
| `POST /api/home/export` | The home list as a PDF (`application/pdf`, attachment), rendered in a Luxor sandbox. The "Download the home list (PDF)" button of the dashboard. Needs `LUXOR_API_KEY`; 3 an hour per home |
| `/api/admin/*`, `GET /admin` | The operator's stats page: counts only, never anyone's data. A message of exactly `admin` from a contact in `ADMIN_NUMBERS` gets a one-time link; the routes do not exist while `ADMIN_NUMBERS` is empty. See `docs/ADMIN.md` |
| `/api/demo/home/*` | The same for the web tester's sample home, with no login and no messages. Off unless `DEMO_API=1`. Its export button (`POST /api/demo/home/export`) allows 2 lists an hour per session |

## Run it locally

Needs Node 22.13 or newer.

```
npm install
cp .env.example .env      # then fill in your own keys
npm run dev
```

To receive real iMessages on your machine, forward your Linq webhooks to it:

```
npx @linqapp/cli webhooks listen --forward-to http://localhost:3000/webhook
```

Tests (no network, fake model, in-memory SQLite):

```
npm test
npm run test:encrypted    # the same suite with a throwaway DATA_KEY (test/test-data-key.env)
```

To encrypt user data, make a key once and keep a copy somewhere safe (`node scripts/new-data-key.mjs --env` adds it to `.env` without printing it). Encryption needs Node 22.16 or newer.

`scripts/brain-eval.mjs` runs a set of sample messages against the real model and prints each decision with its latency.

The home list needs a Luxor key. Put `LUXOR_API_KEY` in `.env`, then make the Chrome snapshot once (a few minutes) and put the id it prints into `LUXOR_SNAPSHOT_ID`:

```
node --env-file=.env scripts/luxor-setup.mjs
```

Without a key the list is switched off and says so. Details, limits and how to check a run: `docs/LUXOR.md`.

Voice messages need the same key and their own snapshot (the speech model, a few minutes to build). Run it once and put the id it prints into `LUXOR_VOICE_SNAPSHOT_ID`:

```
node --env-file=.env scripts/luxor-voice-setup.mjs
```

Without the id voice messages are switched off and the bot asks the person to type. `LUXOR_VOICE_DAILY_CAP` limits them per day (default 200).

## Layout

```
src/server.js       routes and wiring
src/shutdown.js     clean stop on a deploy: accepted messages are finished first
railpack.json       start command on Railway: node directly, so the stop signal reaches it
src/linq.js         webhook verification, sending, attachments
src/inbound.js      one inbound message from start to finish, text-free log lines
src/agent.js        commands, language, calls the brain, runs actions, builds the reply
src/brain.js        the model call, prompt and decision validation
src/core/           homes, members, invite codes, items, places, history, undo
src/media.js        photo download, type check, storage, Linq upload cache, file upload for the PDF
src/luxor.js        the Luxor Sandbox client: one fresh VM per list, Chrome to PDF, always closed
src/home-list.js    the home list as an A4 HTML document (escaped, five languages)
src/home-export.js  checks and limits for a list (key, empty home, per home and daily caps)
scripts/luxor-setup.mjs  one-time Chrome snapshot for the sandbox
src/store.js        SQLite schema (node:sqlite), turn mirror and retention
src/core/crypto.js  DATA_KEY: field encryption (AES-256-GCM) and transparent decryption on read
src/core/protect.js startup key check and the one-time encryption of plain data
src/core/photo-files.js  photo files on disk, encrypted when a key is set
src/core/numbers.js  MIRROR_NUMBERS (and any list of numbers) as sender hashes
src/core/food.js     places for food, shopping lists, "egg" and "Eggs"
scripts/new-data-key.mjs  makes a DATA_KEY
src/privacy.js      redaction and pseudonyms
src/telemetry.js    hashed user count for the hackathon
src/demo.js         web tester homes
src/demo-guard.js   web tester switch and rate limits
src/brand.js        /brand/ static files and the public base URL
public/index.html   companion page
docs/ARCHITECTURE.md  module contract and data model
docs/LUXOR.md       what runs in the sandbox, setup, limits, how to verify a run
docs/PRIVACY.md     what is stored, what is encrypted and how, retention, who else sees data
```

The only dependencies are the Anthropic SDK and the Luxor Sandbox SDK (`@luxorai/sandbox`). No framework, no build step.
