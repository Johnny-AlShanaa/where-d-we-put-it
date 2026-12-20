// HTTP server: companion page, judge endpoints and the Linq webhook. No dependencies.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createGroupChat, getChat, nameGroupChat, startTyping, stopTyping, verifyWebhook } from './linq.js';
import { db, DATA_DIR, firstTimeEvent, forgetEvent, hideOtherTurns, openDefaultDb, recentTurns, startTurnRetention } from './store.js';
import { createNumberMatcher, parseNumbers } from './core/numbers.js';
import { startPhotoSweep } from './core/photo-sweep.js';
import { startReminders } from './reminders.js';
import { errorKind, pseudonym } from './privacy.js';
import { createBrain } from './brain.js';
import { createInboundProcessor } from './inbound.js';
import { createNative } from './native.js';
import { clientIp, createDemoGuard, demoApiEnabled } from './demo-guard.js';
import { createDemoSandbox, demoSender, SESSION_RE } from './demo.js';
import { createDemoHouseApi } from './house-api.js';
import { createDemoHomeApi, createHomeApi } from './home-api.js';
import { createAdminApi } from './admin-api.js';
import { parseAdminNumbers } from './core/admin.js';
import { deliverReply } from './deliver.js';
import { parseHiddenLangs } from './lang.js';
import { createJobs } from './pools.js';
import { createSpendCap, limitsFromEnv } from './spend-cap.js';
import { healthCheck } from './health.js';
import { applySecurityHeaders, notFoundAnswer, ROBOTS_TXT } from './web-guard.js';
import { luxorConfigured, pictureConfigured } from './luxor.js';
import { sharedTranscriber, voiceSnapshotId } from './luxor-voice.js';
import { createVoice } from './voice.js';
import { publicBaseUrl, safeBaseUrl, serveBrand } from './brand.js';
import { createShutdown } from './shutdown.js';
import * as media from './media.js';

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const BRAND_DIR = path.join(PUBLIC_DIR, 'brand');
const STARTED = Date.now();

if (process.env.PUBLIC_URL && !safeBaseUrl(process.env.PUBLIC_URL)) {
  console.warn('[config] PUBLIC_URL is not a plain http(s) address (like https://example.com), share links will use relative paths');
}

parseHiddenLangs(process.env.HIDDEN_LANGS); // one boot warning for an unsupported code (never the value)

// The operator's stats page needs ADMIN_NUMBERS (phone numbers or e-mails, comma separated). A bad entry is
// counted in one boot warning, never printed.
{
  const { ignored } = parseAdminNumbers(process.env.ADMIN_NUMBERS);
  if (ignored > 0) console.warn(`[config] ADMIN_NUMBERS: ${ignored} entr${ignored === 1 ? 'y is' : 'ies are'} not a phone number or e-mail and ${ignored === 1 ? 'was' : 'were'} ignored`);
}

if (IS_PROD && !process.env.LINQ_WEBHOOK_SECRET) {
  console.error('LINQ_WEBHOOK_SECRET is required in production. Refusing to start.');
  process.exit(1);
}

// Data protection (docs/PRIVACY.md). Open the database now: a malformed DATA_KEY, a key that does not belong to
// the data, or an encrypted database with no key stops the server here, with a clear message and nothing changed.
// Without a key everything works as before, and production says so once.
try {
  openDefaultDb();
} catch (err) {
  console.error(`[storage] ${err?.message || 'the database could not be opened'}`);
  process.exit(1);
}
if (IS_PROD && !process.env.DATA_KEY?.trim()) console.warn('[config] DATA_KEY is not set: user data is stored unencrypted');
const mirrorList = parseNumbers(process.env.MIRROR_NUMBERS);
if (mirrorList.ignored > 0) console.warn(`[config] MIRROR_NUMBERS: ${mirrorList.ignored} entr${mirrorList.ignored === 1 ? 'y' : 'ies'} ignored, not a phone number or e-mail`);
// Turns are a mirror and a debug aid: older than 7 days they are deleted, now and then once an hour.
startTurnRetention();
hideOtherTurns(mirrorList.contacts.map((contact) => pseudonym(contact))); // a number taken off the list leaves the mirror now
// Photos nothing points to any more are removed at start and every few hours (counts only in the log).
startPhotoSweep({ db, dataDir: DATA_DIR });
// Reminders for things that are lent out: what is due is sent to the member's private chat, now and every minute (an empty run is one indexed query).
startReminders({ db, send: (chatId, parts) => deliverReply(chatId, parts) });

// The AI brain. The model id only ever comes from the AI_MODEL env var. If it cannot be created
// (for example no API key yet) the server still starts and answers with the "please try again" reply.
let brain;
try {
  brain = createBrain({ apiKey: process.env.ANTHROPIC_API_KEY, model: process.env.AI_MODEL });
} catch (err) {
  console.error('[brain] not available:', err.message);
  brain = {
    think: async () => {
      throw err;
    },
  };
}

// The home list PDF is rendered in a Luxor sandbox (needs LUXOR_API_KEY; LUXOR_SNAPSHOT_ID makes it fast).
// Real homes (iMessage and the owner's dashboard) share one daily budget (LUXOR_DAILY_CAP lists per UTC day); the web demo (the
// sample home) has a budget of its own (DEMO_LUXOR_DAILY_CAP), so nobody on the public page can use up what real people get, and
// the other way round. See src/pools.js.
// The picture of the house ("show me the house", and the live run on the front page) is drawn in a Luxor sandbox from the
// snapshot (LUXOR_SNAPSHOT_ID, there is no Chrome install path). Real homes have their own daily budget (LUXOR_HOUSE_DAILY_CAP,
// 0 = off) and the sample home and the front page another (DEMO_LUXOR_HOUSE_DAILY_CAP).
const { homeExporter, demoExporter, houseMaker, demoHouseMaker } = createJobs();
if (luxorConfigured() && !pictureConfigured()) console.warn('[config] LUXOR_SNAPSHOT_ID is not set, the picture of the house is switched off');
if (process.env.LUXOR_API_KEY && !luxorConfigured()) console.warn('[config] LUXOR_API_KEY does not look like a Luxor key (it must start with lx_ or tk_), the home list is switched off');
if (process.env.LUXOR_VOICE_SNAPSHOT_ID && !voiceSnapshotId()) console.warn('[config] LUXOR_VOICE_SNAPSHOT_ID does not look like a snapshot id, voice messages are switched off');
else if (voiceSnapshotId() && !luxorConfigured()) console.warn('[config] LUXOR_VOICE_SNAPSHOT_ID is set but LUXOR_API_KEY is not usable, voice messages are switched off');

// uploadsEnabled: photos may be uploaded to Linq ahead of time (needs the Linq key).
// voiceOn: voice messages work on this server, so the brain says so when somebody asks (src/brain.js, aboutMe).
const transcriber = sharedTranscriber();
const voiceOn = transcriber.configured();
// linq: the calls the family's group chat needs (src/group.js, src/group-open.js: the typing dots, reading the members' numbers to
// open the group, naming it). Without the Linq key there are none, and the bot says honestly that it cannot open a group.
const linq = process.env.LINQ_API_KEY ? { getChat, createGroupChat, nameGroupChat, startTyping, stopTyping } : null;
// The daily cap on the turns that reach the model (src/spend-cap.js). The operator's and the demo phone's numbers are exempt from the
// per sender part, so the only ones who could be blocked by their own use are the strangers.
const spend = createSpendCap({
  limits: limitsFromEnv(),
  isExempt: createNumberMatcher(() => db, [process.env.ADMIN_NUMBERS, process.env.MIRROR_NUMBERS].filter(Boolean).join(',')),
});
const agentDeps = { db, brain, media, dataDir: DATA_DIR, uploadsEnabled: Boolean(process.env.LINQ_API_KEY), exporter: homeExporter, house: houseMaker, voiceOn, linq, spend };
const demoGuard = createDemoGuard();
// Voice messages: speech to text in a Luxor sandbox (needs LUXOR_API_KEY and LUXOR_VOICE_SNAPSHOT_ID, docs/LUXOR.md).
// Without them the feature is off and a voice message gets one short line that says to type it.
const voice = createVoice({ db, transcriber });
// Native iMessage touches (typing dots, tapbacks, polls, our contact card): only with the Linq key, see src/native.js.
const native = process.env.LINQ_API_KEY ? createNative({ db }) : null;
const processInbound = createInboundProcessor({ agentDeps, voice, native, forgetEvent });
// The web sandbox: its own in-memory homes, never mixed with real ones (see src/demo.js).
const demoSandbox = createDemoSandbox({ brain, voiceOn });
// The owner's dashboard API. Messages to members (approve, deny) go out through the same sender as replies.
const homeApi = createHomeApi({ db, send: (chatId, parts) => deliverReply(chatId, parts), dataDir: DATA_DIR, exporter: homeExporter });
// The operator's stats page API (only answers while ADMIN_NUMBERS names someone; counts only, never data).
const adminApi = createAdminApi({ db });
// Its demo twin for the web sandbox: no login, no messages. Own budget (the dashboard calls no model).
const demoApiGuard = createDemoGuard({ perIp: 120, perSession: 600, daily: 5000 });
const demoHomeApi = createDemoHomeApi({
  sandbox: demoSandbox,
  guard: demoApiGuard,
  exporter: demoExporter,
  house: demoHouseMaker,
});
// The live run of "show me the house" for the front page: the sample home drawn step by step in a real sandbox (NDJSON).
const demoHouseApi = createDemoHouseApi({ sandbox: demoSandbox, guard: demoApiGuard, house: demoHouseMaker });

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

/** The 404 answer: a small page for a browser, JSON for the API and for anything that does not ask for HTML (src/web-guard.js). */
function notFound(req, res, pathname) {
  const { status, headers, body } = notFoundAnswer(req, pathname);
  res.writeHead(status, headers);
  res.end(body);
}

async function companionPage(req, res) {
  let html = await readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const number = process.env.LINQ_NUMBER || '';
  const slug = process.env.MS_PROJECT_SLUG || '';
  const tracker = slug
    ? `<script defer src="https://app.merryshipmas.com/u.js" data-project="${slug.replace(/[^\w-]/g, '')}"></script>`
    : '';
  // Absolute address for the share tags: PUBLIC_URL, else the request. When there is none the image
  // path stays relative and the og:url tag is left out.
  const base = publicBaseUrl(process.env.PUBLIC_URL, req.headers);
  if (!base) html = html.replace(/[ \t]*<meta property="og:url" content="\{\{BASE_URL\}\}\/">\r?\n?/, '');
  html = html
    .replaceAll('{{BASE_URL}}', base)
    .replaceAll('{{LINQ_NUMBER}}', number.replace(/[^\d+]/g, ''))
    .replace('{{MS_TRACKER}}', tracker);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

/** public/home.html when the dashboard UI exists, else a plain 404. The page is never cached or referred on. */
async function homePage(res) {
  let html;
  try {
    html = await readFile(path.join(PUBLIC_DIR, 'home.html'), 'utf8');
  } catch {
    return json(res, 404, { error: 'not found' });
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(html);
}

/** public/admin.html, only while the admin feature is on. Never cached, never referred, never indexed. */
async function adminPage(res) {
  let html;
  try {
    html = await readFile(path.join(PUBLIC_DIR, 'admin.html'), 'utf8');
  } catch {
    return json(res, 404, { error: 'not found' });
  }
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(html);
}

/**
 * public/box.html: what the QR code on a box label opens. The same page for every box: the name is in the # part, so
 * it stays on the phone; the page writes the question and opens Messages.
 */
async function boxPage(res) {
  await pageWithNumber(res, 'box.html');
}

/**
 * public/labels.html: the label maker (built from web/labels/). Anyone can print numbered labels; "My boxes" asks
 * GET /api/home with the login the visitor already has.
 */
async function labelsPage(res) {
  await pageWithNumber(res, 'labels.html');
}

/** public/map.html: the home as a drawn house (built from web/map/), with the visitor's own login or the sample home. */
async function mapPage(req, res) {
  await pageWithNumber(res, 'map.html', publicBaseUrl(process.env.PUBLIC_URL, req.headers)); // the share picture needs a full address
}

/** public/move.html: moving day, the boxes of a move (built from web/move/), with the visitor's own login or the sample home. */
async function movePage(req, res) {
  await pageWithNumber(res, 'move.html', publicBaseUrl(process.env.PUBLIC_URL, req.headers));
}

async function pageWithNumber(res, file, base = '') {
  const number = (process.env.LINQ_NUMBER || '').replace(/[^\d+]/g, '');
  const html = (await readFile(path.join(PUBLIC_DIR, file), 'utf8')).replaceAll('{{LINQ_NUMBER}}', number).replaceAll('{{BASE_URL}}', base);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache', // the number can change, the printed labels cannot
    'Referrer-Policy': 'no-referrer',
    'X-Robots-Tag': 'noindex, nofollow',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(html);
}

async function handleWebhook(req, res) {
  const receivedAt = Date.now();
  const raw = await readBody(req);
  const secret = process.env.LINQ_WEBHOOK_SECRET;
  if (secret) {
    const check = verifyWebhook(secret, raw, req.headers);
    if (!check.ok) {
      console.warn('[webhook] rejected:', check.reason);
      return json(res, 401, { error: 'invalid signature' });
    }
  } else {
    console.warn('[webhook] no LINQ_WEBHOOK_SECRET set, accepting unverified event (development only)');
  }

  let event;
  try {
    event = JSON.parse(raw.toString('utf8'));
  } catch {
    return json(res, 400, { error: 'invalid json' });
  }

  // Answer Linq fast (10 s timeout), then do the work.
  json(res, 200, { ok: true });

  // poll.vote.added: a tap on one of our polls, turned into the option's text by processInbound (src/native.js).
  if (event.event_type !== 'message.received' && event.event_type !== 'poll.vote.added') return;
  // A broken event store must not lose the message: handle it (a repeat is then possible, which is the lesser harm).
  let first = true;
  try {
    first = firstTimeEvent(event.event_id);
  } catch (err) {
    console.error(`[webhook] the event store failed: ${errorKind(err)}`);
  }
  if (!first) return;
  // The kind of the failure only (src/inbound.js already forgot the event id and told the person when nothing had been sent).
  shutdown.track(processInbound(event, receivedAt)).catch((err) => console.error('[agent] failed:', errorKind(err)));
}

/**
 * POST /api/brain: the web sandbox. Body {text | message, session?}, answer {reply, photos: []}.
 * Never calls Linq, never writes the public turns mirror, never pings the user counter.
 */
async function handleDemo(req, res) {
  let body;
  try {
    body = JSON.parse((await readBody(req, 20_000)).toString('utf8') || '{}');
  } catch {
    return json(res, 400, { error: 'invalid json' });
  }
  if (body === null || typeof body !== 'object') body = {};
  const text = typeof body.text === 'string' ? body.text : typeof body.message === 'string' ? body.message : '';
  const session = typeof body.session === 'string' && SESSION_RE.test(body.session) ? body.session : null;

  // A valid session has its own daily allowance; everything else shares one per address.
  const ip = clientIp(req);
  const verdict = demoGuard.check(ip, session ?? `anon:${ip}`);
  if (!verdict.ok) {
    console.warn(`[api] /api/brain over the ${verdict.scope} limit`);
    return json(res, 429, { error: 'too many requests, try again later' }, { 'Retry-After': String(verdict.retryAfterSec) });
  }

  const started = Date.now();
  const answer = await demoSandbox.reply({ text, session });
  console.log(`[demo] who=${pseudonym(demoSender(session))} len=${text.length} ms=${Date.now() - started}`);
  return json(res, 200, answer);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    // HEAD (link checkers, uptime monitors) is answered like GET: Node leaves the body out by itself.
    const method = req.method === 'HEAD' ? 'GET' : req.method;
    const route = `${method} ${url.pathname}`;
    applySecurityHeaders(res, url); // HSTS and nosniff everywhere, the frame headers on the pages of a real home (src/web-guard.js)

    if (route === 'GET /' || route === 'GET /index.html') return await companionPage(req, res);
    // Logo, icons, font and colours only (public/brand). Never photos or anything else on disk.
    if (method === 'GET' && url.pathname.startsWith('/brand/')) {
      if (await serveBrand(res, BRAND_DIR, url.pathname.slice('/brand/'.length))) return;
      return notFound(req, res, url.pathname);
    }
    // Browsers ask for this by themselves, whatever the page says: the same icon the pages name.
    if (route === 'GET /favicon.ico') {
      if (await serveBrand(res, BRAND_DIR, 'favicon.svg')) return;
      return notFound(req, res, url.pathname);
    }
    if (route === 'GET /robots.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
      return res.end(ROBOTS_TXT);
    }
    if (route === 'GET /api/health') {
      const { status, body } = healthCheck({ db, startedAt: STARTED }); // asks the database (SELECT 1), no model and no network
      return json(res, status, body);
    }
    if (route === 'GET /api/turns') return json(res, 200, { turns: recentTurns(url.searchParams.get('limit')) });
    if (route === 'POST /api/brain') {
      // Reaches the real model, so it is off unless DEMO_API=1, and rate limited when on.
      if (!demoApiEnabled()) return json(res, 404, { error: 'not found' });
      return await handleDemo(req, res);
    }
    if (route === 'POST /webhook' || route === 'POST /api/linq/webhook') return await handleWebhook(req, res);
    if (await homeApi.handle(req, res, url)) return;
    if (await demoHomeApi.handle(req, res, url)) return;
    if (await demoHouseApi.handle(req, res, url)) return;
    if (await adminApi.handle(req, res, url)) return;
    // The dashboard page the magic link opens (the token is in the # part and never reaches this server).
    if (route === 'GET /home') return await homePage(res);
    if (route === 'GET /box') return await boxPage(res);
    if (route === 'GET /labels') return await labelsPage(res);
    if (route === 'GET /map') return await mapPage(req, res);
    if (route === 'GET /move') return await movePage(req, res);
    // The operator's page (the token is in the # part too). With the feature off it is a plain 404 like any other path.
    if (route === 'GET /admin' && adminApi.enabled()) return await adminPage(res);

    notFound(req, res, url.pathname);
  } catch (err) {
    console.error('[http]', err.message);
    if (!res.headersSent) json(res, 500, { error: 'server error' });
  }
});

/**
 * One neutral call at boot, never sent to anyone, so the model side prepares the structured output
 * schema before the first real user waits for it. Logs one line: ok or the error code, and the time.
 */
function warmUpBrain() {
  if (!process.env.ANTHROPIC_API_KEY || !process.env.AI_MODEL || process.env.BRAIN_WARMUP === '0') return;
  const started = Date.now();
  brain.think({ text: 'hello', catalog: [], places: [] }).then(
    () => console.log(`[warmup] ok ${Date.now() - started}ms`),
    (err) => console.warn(`[warmup] error ${err?.code || 'UNKNOWN'} ${Date.now() - started}ms`),
  );
}

const shutdown = createShutdown({ server });
process.on('SIGTERM', shutdown.stop);

server.listen(PORT, () => {
  console.log(`Listening on http://localhost:${PORT}  (webhook: POST /webhook)`);
  warmUpBrain();
});
