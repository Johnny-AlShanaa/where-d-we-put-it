<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="public/brand/logo/lockup-horizontal-dark.svg">
    <img src="public/brand/logo/lockup-horizontal.svg" alt="Where'd We Put It?" width="320">
  </picture>
</p>

# Where'd We Put It?

**A shared memory for everything stored at home, inside iMessage.**

Text a photo of a box and where it went: "Christmas lights, garage, top shelf". Weeks later anyone in your home asks "where are the Christmas lights?", in any language, and gets the place back, with the photo. No app, no login, no form.

The bot is named Tag. In a family group chat you call it by that name: "Tag, where is the charger?"

<a href="https://where-d-we-put-it-production.up.railway.app/map?demo=1"><img src="public/brand/home-map.webp" alt="The live map: a drawn house, cut open, with a paper tag for every saved thing. The tag of the drill is flying to the car." width="820"></a>

## Try it

- **Watch the 58 second demo** on [Vimeo](https://vimeo.com/1256872378/0dab79f277), recorded on a real iPhone.
- **With an iPhone:** text START to **+1 415 294 6714**, or open [the page](https://where-d-we-put-it-production.up.railway.app) and tap "Text START". Any first message works.
- **Without one:** the same page has a chat with a sample home.
- **The live map:** open [the sample home](https://where-d-we-put-it-production.up.railway.app/map?demo=1), type "the drill is in the car now" and watch the tag fly. Then try "the lego is in the kids' room": the house has no kids' room yet, so it grows one.
- **Dinner from the fridge:** text a photo of your fridge, then "What can I cook?". Tag answers with ideas that use only what it saw.
- **A real machine at work:** on the page, press "Draw this house" and watch a Linux sandbox start, draw the sample home and disappear.
- **Moving day:** open [the sample move](https://where-d-we-put-it-production.up.railway.app/move?demo=1), check a box in at the door, then type "which boxes are missing?".

Built by one person for the Merry Shipmas hackathon, Linq challenge "One Text Away".

## What you can text it

**Save and find**

| You send | It does |
|---|---|
| A photo, with or without words | Says what is in it and saves it with the place. Asks for the place if you did not say it |
| "the drill is in the basement, blue case" | Saves the thing and the place |
| "where is the drill?", "wo ist die Bohrmaschine?" | Answers with the place and the photo |
| "what's in the garage?" | Lists what is stored there |
| "I moved the drill to the shed" | Updates the place and keeps the history |
| "I moved the charger", with two chargers saved | Asks which one (with a poll to tap when polls are switched on) and changes nothing before you answer |
| "box 7 is in the garage, it has the Christmas lights" | Saves the box by its number. Ask "what's in box 7?" later. Numbered labels with a QR code to print are at [`/labels`](https://where-d-we-put-it-production.up.railway.app/labels) |
| "I can't find the scissors" | Says what it knows: where they belong, who has them, and who put them there and when |
| A voice message, up to 60 seconds | Understood like typed text |
| "oops, undo that" (any wording, any language) | Takes back your last change. It does not overwrite a newer change that someone else made to the same thing |

**Who has it**

| You send | It does |
|---|---|
| "I lent the drill to Sam" | Remembers who has it, also when the drill was never saved before. Whoever asks for it hears that Sam has it |
| (nothing, two weeks later) | Asks you in private if it is back, and once more two weeks after that. "Remind me in 3 days" picks another time, "no reminder" stops it |
| "Sam gave it back" | The drill is at its place again |

**Presents and secrets**

| You send | It does |
|---|---|
| "a present for Mia is in the attic, don't tell her" | Keeps it secret from Mia: she cannot find it by asking, on the map or anywhere else, and neither can the family group, the PDF list, the picture of the house or the public feed. The reply says who will not see it and until when. A secret ends at 12:00 UTC on the day after its last secret day. If you give a date, that is the last day. If you give none and the message is about a present or Christmas (not a birthday or a wedding) between 15 November and 25 December, the last day is 25 December: the present stays hidden until 12:00 UTC on 26 December (the reply says "before December 26"), then it opens by itself. In any other case it stays hidden until you say "you can tell Mia now". Only the person who saved it can open or change it, and a member can hide only what they saved themselves |
| "is there a present for me?" | Always the same friendly answer, whether one is hidden or not |

**The kitchen**

| You send | It does |
|---|---|
| A photo of the fridge and one of the pantry, then "what can I cook?" or "what am I missing for pancakes?" | Answers from the food you have, with a short recipe, and leaves out what is used up |
| "we're out of milk", "what do we need to buy?", "bought the sugar" | Keeps one shopping list for the whole family |

**Moving house**

| You send | It does |
|---|---|
| "box 3 arrived", "boxes 3 and 5 are here" | Checks the boxes in, says which room they go to and which ones are still missing. The boxes are planned on the page `/move`, where everybody who carries sees the same list |
| "is box 3 here?", "which boxes are missing?" | The true state, also in the family group |
| "where are the plates?" | Box 1 while it is on the way, the kitchen once it is unpacked |

**The family**

| You send | It does |
|---|---|
| `JOIN TEA-31` | Asks the owner of that home to let you in. The owner gets a one-time 4-digit code and gives it to you, you text it back, and you share one memory. If your own home already has saved things, it asks for a YES first |
| `Tag, where is the charger?` in the family's iMessage group | Answers there, only when it is called: by name, by an iMessage mention, or as the one answer to a question it just asked. Everything else said in the group is dropped at once: its text, sender and chat are not stored or counted, and one log line without sender or text is written. Only the id of the incoming event is recorded, so a repeated delivery is not handled twice. Who may ask, and what: see Privacy. "Tag, leave" stops it |
| `group` (the owner, in private) | After a YES, opens one group chat with everybody of the home |
| `dashboard` (the owner) | A one-time link to the home's page: things, members, join requests |
| "send me the list of everything", "inventory for the insurance" | A PDF of everything saved, by place, each thing with its photo |
| "show me the house", "what does our home look like?" | A picture of your drawn home with everything saved in its room, in a few seconds. Private chat only |
| "forget everything" | Asks yes or no first, then erases everything saved in the home from our storage. The members and the home itself stay |

In iMessage it also behaves like a person: typing dots while it works, a heart on a photo it saved and on your "thanks", its answer attached to the message it belongs to, and its own contact card.

## What it is built on

- **Linq** carries everything: private chats, the family group, photos, voice messages, files, reactions, typing, the contact card. Every webhook is checked for its signature before anything else happens.
- **Luxor** runs the heavy jobs, each in a fresh isolated sandbox that is closed right after: headless Chrome turns the home list into a PDF and draws the picture of the house, and an open speech model turns a voice message into words. The audio is never stored. What runs there and how to check a run: [`docs/LUXOR.md`](docs/LUXOR.md).
- **Shelled** made the first version of the label maker (`/labels`), of the live map (`/map`) and of the moving-day page (`/move`: three views, four states per box, a check-in at the door). All three were then fitted to the real data here.
- One small, fast language model reads each message and answers with a checked decision. Node 22 and SQLite do the rest.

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
- Messages and photos have daily limits too, per sender and for the whole app, to protect the model credit. Past a limit the bot answers with a short "try again tomorrow" and does not call the model.

## Privacy

- Phone numbers and e-mail addresses are not stored as such. Each sender is a keyed hash (HMAC-SHA256). Next to it a small hint is kept, so the owner can recognise an entry: the last 2 digits of a phone number, or the first letter and the domain of an e-mail address. The hint is encrypted when `DATA_KEY` is set.
- With `DATA_KEY` set, what users type or send is encrypted at rest: names, places, tags, chat ids, message text (AES-256-GCM, a new IV per value) and photo files. Ids, times, counts and the hashes are not. Existing plain data is encrypted at startup. What is stored, what is encrypted, who else sees it and how long it is kept: `docs/PRIVACY.md`.
- Photos are stored on our server (encrypted when `DATA_KEY` is set) and we never give one a public address. They do leave the server for the work you ask for: Linq, the messaging service, receives the photos you send and the copies we upload to attach to a reply, and keeps what it received under its own terms; the AI model reads a scaled copy of each photo when it is saved; a home list sends the photos to a short-lived sandbox. "Forget everything" erases our storage on the spot, not those copies.
- A redacted copy of every message turn (what was written and what the bot answered) is kept for 7 days as a debugging aid, then deleted ("forget everything" does not remove these copies earlier). The redaction masks e-mail addresses, phone numbers and long digit runs and cuts the text at 200 characters. It does not hide names or places. With `DATA_KEY` set the copy is encrypted.
- `GET /api/turns` shows the last 5 of those turns (up to 6 with `?limit=6`, as our page does), only for the senders listed in `MIRROR_NUMBERS` (the demo phone). Empty list: nothing is shown. Everyone else's turns are never served.
- Server logs hold no message text and no phone numbers: only a pseudonym, lengths, photo counts, timings and error codes. A line for an unexpected error prints the error's own message, which our code does not fill with a user's text.
- In a group chat the bot reads only the messages that call it. Only the owner of a home can link a group to it. After that, everybody in that group chat who calls Tag can ask, member of the home or not, and gets answers from what the home saved and did not keep secret: what is saved, where, who has it, the photo, the boxes of a move, and where a thing belongs and who put it there. A person who is not a member cannot change anything. A secret is never shown in a group, not even to the person who keeps it. The dashboard, join codes, the PDF list, the picture of the house and "forget everything" work in the private chat only.
- The front page, and only that page, loads one script from `app.merryshipmas.com/u.js`, the contest's visitor counter (the tag is added when `MS_PROJECT_SLUG` is set). We give it only the project's name. What the script collects is up to the contest platform, which wrote it. Separately, the server tells the platform that a real person texted: one hashed id per sender (a keyed hash, not the one in the database), the project name and the channel name, never a number, a text or a photo.
- The web tester runs in its own in-memory database and never touches real homes. What you type there goes to the same AI model as every other message.
- The home list is rendered inside a throwaway Luxor sandbox that is closed after every list. It receives only the list's text and photos, never phone numbers, hashes or the invite code, and it has no network for the page. The Luxor key stays on the server (`LUXOR_API_KEY`).
- A typed home code never joins anyone by itself: the owner approves each newcomer with a one-time code that is stored only as a hash.
- The operator's stats page (`docs/ADMIN.md`) shows counts only: never an item, a place, a name, a contact, an id, a message or a photo. It exists only while `ADMIN_NUMBERS` is set, and the admin contacts are compared by the same keyed hash as every member.

## Endpoints

| Route | What |
|---|---|
| `GET /` | Companion page: one-tap "Text START" button, web tester, live mirror |
| `GET /map`, `GET /labels`, `GET /move` | The live home map, the label maker and moving day. With `?demo=1` they show the sample home |
| `GET /brand/*` | Logo, icons, font and colour tokens from `public/brand` (`src/brand.js`): svg, png, webp, woff2, css and txt only |
| `GET /api/health` | Health check (it also reads the database) |
| `GET /favicon.ico`, `GET /robots.txt` | Answered, so browsers and crawlers get a plain reply. Any other unknown path gets a small 404 page |
| `GET /api/turns` | Last 5 turns of the `MIRROR_NUMBERS` senders only, redacted. Nothing when the list is empty |
| `POST /api/brain` | Web tester for people without an iPhone. Body `{"text": "...", "session": "..."}`, answer `{"reply": "...", "photos": []}`. Off unless `DEMO_API=1`, and rate limited |
| `POST /webhook` | Signed Linq events |
| `/api/home/*` | The owner's dashboard API (magic link, session cookie, members, invites, join requests, items, photos, moving a thing on the map, undo). See `docs/DASHBOARD_API.md` |
| `POST /api/home/export` | The home list as a PDF (`application/pdf`, attachment), rendered in a Luxor sandbox. The "Download the home list (PDF)" button of the dashboard. Needs `LUXOR_API_KEY`; 3 an hour per home |
| `/api/admin/*`, `GET /admin` | The operator's stats page: counts only, never anyone's data. A message of exactly `admin` from a contact in `ADMIN_NUMBERS` gets a one-time link; the routes do not exist while `ADMIN_NUMBERS` is empty. See `docs/ADMIN.md` |
| `POST /api/demo/house` | The front page's "Draw this house": the sample home drawn by headless Chrome in a fresh Luxor sandbox, one JSON line per step as it really happens (`application/x-ndjson`), the picture and then `closed`. Off unless `DEMO_API=1`; 3 an hour per session, 12 per address; `503 not_configured` without the key and snapshot |
| `/api/demo/home/*` | The same for the web tester's sample home, with no login and no messages. Off unless `DEMO_API=1`. Its export button (`POST /api/demo/home/export`) allows 2 lists an hour per session |

## Run it locally

Needs Node 22.16 or newer.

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

To encrypt user data, make a key once and keep a copy somewhere safe (`node scripts/new-data-key.mjs --env` adds it to `.env` without printing it).

`scripts/brain-eval.mjs` runs a set of sample messages against the real model and prints each decision with its latency.

The home list needs a Luxor key. Put `LUXOR_API_KEY` in `.env`, then make the Chrome snapshot once (a few minutes) and put the id it prints into `LUXOR_SNAPSHOT_ID`:

```
node --env-file=.env scripts/luxor-setup.mjs
```

Without a key the list is switched off and says so. The picture of the house ("show me the house") needs the key and the snapshot, and `LUXOR_HOUSE_DAILY_CAP` limits the pictures per day (default 200, 0 switches them off). Details, limits and how to check a run: `docs/LUXOR.md`.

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
src/core/           homes, members, invite codes, items, places, history, undo, loans, secrets
src/group.js        the family group chat: who may ask, who may save, when it stays silent
src/reminders.js    "is it back?", two weeks after a thing was lent
src/native.js       typing dots, hearts, replies, polls, the contact card
src/media.js        photo download, type check, storage, Linq upload cache, file upload for the PDF
src/luxor.js        the Luxor Sandbox client: one fresh VM per list, Chrome to PDF, always closed
src/home-list.js    the home list as an A4 HTML document (escaped, five languages)
src/home-export.js  checks and limits for a list (key, empty home, per home and daily caps)
src/house-picture.js  the picture of the house: its data, its page and its limits
src/house-api.js    POST /api/demo/house: the live run, one JSON line per step
src/core/house-ask.js  does a message ask for "show me the house"? (five languages, no model)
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
src/core/move.js    moving day: the boxes of a move and the rules between their states
web/map/, web/labels/, web/move/, web/house-picture/  source of the live map, the label maker, moving day and the house picture, built into public/ by npm run build:pages
docs/ARCHITECTURE.md  module contract and data model
docs/LUXOR.md       what runs in the sandbox, setup, limits, how to verify a run
docs/PRIVACY.md     what is stored, what is encrypted and how, retention, who else sees data
THIRD_PARTY.md      notices for what is copied into the built pages (Preact, the headline font)
```

Three dependencies at run time: the model SDK, the Luxor sandbox SDK and `sharp` for photos. No framework on the server. `/map`, `/labels` and `/move` are small Preact pages (Preact is MIT licensed, see `THIRD_PARTY.md`), built ahead of time into one file each.
