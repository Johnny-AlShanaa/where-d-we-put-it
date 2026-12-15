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
