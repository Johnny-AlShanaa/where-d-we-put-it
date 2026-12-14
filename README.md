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
| "oops, undo that" (any wording, any language) | Undoes your last change |
| `JOIN TEA-31` | Asks the owner of that home to let you in. The owner gets a one-time 4-digit code, gives it to you, and you text it back. Then the whole family shares one memory |
| `dashboard` (the owner only) | Sends a one-time link to the owner's dashboard (members, invites, join requests, items) |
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

## Privacy

- Phone numbers are never stored. Each sender is an HMAC-SHA256 hash.
- Photos stay on the server. They are never given a public URL.
- `GET /api/turns` shows the last 5 turns with phone numbers and emails redacted.
- Server logs hold no message text: only a pseudonym, lengths, photo count and timing.
- The web tester runs in its own in-memory database and never touches real homes.
- A typed home code never joins anyone by itself: the owner approves each newcomer with a one-time code that is stored only as a hash.

## Endpoints

| Route | What |
|---|---|
| `GET /` | Companion page: one-tap "Text START" button, web tester, live mirror |
| `GET /brand/*` | Logo, icons, font and colour tokens from `public/brand` (`src/brand.js`): svg, png, woff2, css and txt only |
| `GET /api/health` | Health check |
| `GET /api/turns` | Last 5 turns, redacted |
| `POST /api/brain` | Web tester for people without an iPhone. Body `{"text": "...", "session": "..."}`, answer `{"reply": "...", "photos": []}`. Off unless `DEMO_API=1`, and rate limited |
| `POST /webhook` | Signed Linq events |
| `/api/home/*` | The owner's dashboard API (magic link, session cookie, members, invites, join requests, items, photos). See `docs/DASHBOARD_API.md` |
| `/api/demo/home/*` | The same for the web tester's sample home, with no login and no messages. Off unless `DEMO_API=1` |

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
```

`scripts/brain-eval.mjs` runs a set of sample messages against the real model and prints each decision with its latency.

## Layout

```
src/server.js       routes and wiring
src/linq.js         webhook verification, sending, attachments
src/inbound.js      one inbound message from start to finish, text-free log lines
src/agent.js        commands, language, calls the brain, runs actions, builds the reply
src/brain.js        the model call, prompt and decision validation
src/core/           homes, members, invite codes, items, places, history, undo
src/media.js        photo download, type check, storage, Linq upload cache
src/store.js        SQLite schema (node:sqlite)
src/privacy.js      redaction and pseudonyms
src/telemetry.js    hashed user count for the hackathon
src/demo.js         web tester homes
src/demo-guard.js   web tester switch and rate limits
src/brand.js        /brand/ static files and the public base URL
public/index.html   companion page
docs/ARCHITECTURE.md  module contract and data model
```

The only dependency is the Anthropic SDK. No framework, no build step.
