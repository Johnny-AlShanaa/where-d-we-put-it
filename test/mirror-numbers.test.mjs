// The public mirror (GET /api/turns) shows only the turns of the numbers in MIRROR_NUMBERS, and turns are kept
// for 7 days. Unit tests for the list parsing and the matcher, the inbound processor, the turns table, the
// retention timer, and the real server as a child process on a free local port (no keys, no network).
// Phone numbers here are made-up test numbers; none of them is ever expected in the database file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInboundProcessor, turnContent } from '../src/inbound.js';
import { pseudonym } from '../src/privacy.js';
import { createNumberMatcher, hashNumbers, parseNumbers } from '../src/core/numbers.js';
import { senderHasher } from '../src/core/invites.js';
import {
  hideOtherTurns,
  insertTurn,
  openDb,
  publicTurns,
  purgeOldTurns,
  startTurnRetention,
  TURN_PURGE_EVERY_MS,
  TURN_RETENTION_MS,
} from '../src/store.js';
import { findInFiles, KEY_A, tempDir } from './protect-helpers.mjs';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
const PAGE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'index.html');
const DAY = 24 * 60 * 60 * 1000;

const LISTED_PHONE = '+14155550199';
const OTHER_PHONE = '+14155550200';
const LISTED_EMAIL = 'q.smith@example.org';

// ---- parseNumbers ----

test('parseNumbers normalizes phones to E.164 and e-mails to lower case, and drops duplicates', () => {
  const { contacts, ignored } = parseNumbers(' +1 (415) 555-0199 , 004915112345678;Q.Smith@Example.ORG\n+14155550199 ');
  assert.deepEqual(contacts, [LISTED_PHONE, '+4915112345678', LISTED_EMAIL]);
  assert.equal(ignored, 0);
});

test('parseNumbers counts entries it cannot use and never returns them', () => {
  const { contacts, ignored } = parseNumbers('+14155550199, 12345, not-a-number, a@b, +1');
  assert.deepEqual(contacts, [LISTED_PHONE]);
  assert.equal(ignored, 4);
});

test('parseNumbers: empty, blank and missing lists have no entries and nothing to warn about', () => {
  for (const value of [undefined, null, '', '   ', ',', ' , ; ,\n']) {
    assert.deepEqual(parseNumbers(value), { contacts: [], ignored: 0 }, JSON.stringify(value));
  }
});

// ---- hashNumbers and createNumberMatcher ----

test('hashNumbers returns the keyed sender hashes, the ones members are stored under, and not the numbers', () => {
  const db = openDb(':memory:');
  const hash = senderHasher(db);
  const { hashes, ignored } = hashNumbers(db, `${LISTED_PHONE}, ${LISTED_EMAIL}, junk`);
  assert.deepEqual([...hashes].sort(), [hash(LISTED_PHONE), hash(LISTED_EMAIL)].sort());
  assert.equal(ignored, 1);
  for (const h of hashes) assert.match(h, /^[0-9a-f]{64}$/);
  assert.equal(hashNumbers(db, '').hashes.size, 0);
  db.close();
});

test('createNumberMatcher matches a sender however it is written, and nobody else', () => {
  const db = openDb(':memory:');
  const isListed = createNumberMatcher(() => db, `${LISTED_PHONE}, ${LISTED_EMAIL}`);
  assert.equal(isListed(LISTED_PHONE), true);
  assert.equal(isListed('+1 415 555 0199'), true, 'spaces are forgiven');
  assert.equal(isListed('0014155550199'), true, 'the 00 prefix is forgiven');
  assert.equal(isListed('Q.SMITH@EXAMPLE.ORG'), true, 'the case of an e-mail is forgiven');
  assert.equal(isListed(OTHER_PHONE), false);
  assert.equal(isListed('someone@example.org'), false);
  for (const odd of ['', undefined, null, 42, {}]) assert.equal(isListed(odd), false, String(odd));
  db.close();
});

test('createNumberMatcher with an empty list never asks for the database and matches nobody', () => {
  let asked = 0;
  for (const list of [undefined, '', '  ', ' , ']) {
    const isListed = createNumberMatcher(() => {
      asked++;
      return openDb(':memory:');
    }, list);
    assert.equal(isListed(LISTED_PHONE), false);
  }
  assert.equal(asked, 0);
});

test('createNumberMatcher with a list of nothing usable matches nobody', () => {
  const db = openDb(':memory:');
  const isListed = createNumberMatcher(() => db, 'junk, 123');
  assert.equal(isListed(LISTED_PHONE), false);
  assert.equal(isListed('junk'), false);
  db.close();
});

test('createNumberMatcher asks for the database once, on the first sender, and not at all with an injected hash', () => {
  const db = openDb(':memory:');
  let asked = 0;
  const isListed = createNumberMatcher(() => (asked++, db), LISTED_PHONE);
  assert.equal(asked, 0, 'nothing happens when the matcher is made');
  assert.equal(isListed(LISTED_PHONE), true);
  assert.equal(isListed(OTHER_PHONE), false);
  assert.equal(asked, 1);
  db.close();

  let askedAgain = 0;
  const withHash = createNumberMatcher(() => (askedAgain++, {}), LISTED_PHONE, { hash: (s) => `h:${s}` });
  assert.equal(withHash(LISTED_PHONE), true);
  assert.equal(withHash(OTHER_PHONE), false);
  assert.equal(askedAgain, 0);
});

test('the matcher gives the same answer for a database that holds its salt sealed (DATA_KEY set)', (t) => {
  const plain = openDb(':memory:');
  const sealed = openDb(':memory:', { dataKey: KEY_A });
  t.after(() => {
    plain.close();
    sealed.close();
  });
  const onPlain = createNumberMatcher(() => plain, LISTED_PHONE);
  const onSealed = createNumberMatcher(() => sealed, LISTED_PHONE);
  assert.equal(onPlain(LISTED_PHONE), true);
  assert.equal(onSealed(LISTED_PHONE), true);
  assert.equal(onSealed(OTHER_PHONE), false);
});

// ---- the inbound processor ----

const eventFrom = (sender, id = 'evt_1') => ({
  event_type: 'message.received',
  event_id: id,
  data: { chat: { id: 'chat_9', is_group: false }, sender_handle: { handle: sender, service: 'iMessage' }, parts: [{ type: 'text', value: 'where is the drill' }] },
});

function processorWith(options) {
  const recorded = [];
  const processInbound = createInboundProcessor({
    agentDeps: { fake: true, hash: (s) => `h:${s}` },
    handle: async () => ({ parts: [{ type: 'text', value: 'In the garage.' }], summary: 'In the garage.' }),
    deliver: async () => ({ mediaSent: 0, textOnlyFallback: false }),
    record: (turn) => recorded.push(turn),
    ping: () => {},
    log: () => {},
    coalesceMs: 0,
    ...options,
  });
  return { processInbound, recorded };
}

test('a turn is public (in both directions) only when its sender is on the list', async () => {
  const { processInbound, recorded } = processorWith({ mirrorNumbers: LISTED_PHONE });
  await processInbound(eventFrom(LISTED_PHONE, 'evt_a'));
  await processInbound(eventFrom(OTHER_PHONE, 'evt_b'));
  assert.deepEqual(
    recorded.map((r) => [r.direction, r.public]),
    [['in', true], ['out', true], ['in', false], ['out', false]],
  );
});

test('the operator\'s "admin" and the link it gets back never reach the public feed, even from a listed phone', async () => {
  const recorded = [];
  const processInbound = createInboundProcessor({
    agentDeps: { fake: true, hash: (x) => `h:${x}` },
    handle: async () => ({ parts: [{ type: 'text', value: 'Here is your admin link.' }], summary: '[link]', mirror: false }),
    deliver: async () => ({ mediaSent: 0, textOnlyFallback: false }),
    record: (turn) => recorded.push(turn),
    ping: () => {},
    log: () => {},
    coalesceMs: 0,
    mirrorNumbers: LISTED_PHONE,
  });
  const event = eventFrom(LISTED_PHONE, 'evt_admin');
  event.data.parts = [{ type: 'text', value: 'Admin' }];
  await processInbound(event);
  assert.deepEqual(recorded.map((r) => [r.direction, r.public]), [['in', false], ['out', false]]);
});

test('a voice message is in the turns log as "Voice message": no photo, and never its words', async () => {
  const audio = { id: 'v1', url: 'https://cdn.linqapp.com/v1.m4a', mime: 'audio/mp4', filename: 'v1.m4a' };
  const picture = { id: 'p1', url: 'https://cdn.linqapp.com/p1.jpg', mime: 'image/jpeg', filename: 'p1.jpg' };
  assert.deepEqual(turnContent({ text: '', media: [audio] }), { text: 'Voice message', media: 0 });
  assert.deepEqual(turnContent({ text: '', media: [audio, picture] }), { text: 'Voice message', media: 1 });
  assert.deepEqual(turnContent({ text: 'the drill', media: [audio] }), { text: 'the drill', media: 0 });
  assert.deepEqual(turnContent({ text: '', media: [picture] }), { text: '', media: 1 });
  assert.deepEqual(turnContent({ text: 'call +14155550199', media: [] }), { text: 'call [number]', media: 0 });

  const said = 'where is my passport';
  const voice = { prefetch: () => {}, handle: (msg, next) => next({ ...msg, text: said, media: [] }) };
  const { processInbound, recorded } = processorWith({ mirrorNumbers: LISTED_PHONE, voice });
  const event = eventFrom(LISTED_PHONE, 'evt_voice');
  event.data.parts = [{ type: 'media', id: 'v1', url: audio.url, mime_type: 'audio/mp4', size_bytes: 64, filename: 'v1.m4a' }];
  await processInbound(event);
  assert.deepEqual(recorded.map((r) => [r.direction, r.text, r.media]), [['in', 'Voice message', 0], ['out', 'In the garage.', 0]]);
  assert.ok(!JSON.stringify(recorded).includes(said));
});

test('with no list set, no turn is public', async () => {
  const { processInbound, recorded } = processorWith({ mirrorNumbers: '' });
  await processInbound(eventFrom(LISTED_PHONE));
  assert.equal(recorded.length, 2);
  assert.ok(recorded.every((r) => r.public === false));
});

test('an injected check decides, and gets the raw sender handle of the event', async () => {
  const seen = [];
  const { processInbound, recorded } = processorWith({ isMirrorSender: (s) => (seen.push(s), s === OTHER_PHONE) });
  await processInbound(eventFrom(OTHER_PHONE));
  assert.ok(seen.length >= 1 && seen.every((s) => s === OTHER_PHONE));
  assert.ok(recorded.every((r) => r.public === true));
  assert.ok(recorded.every((r) => !('sender' in r)), 'the turn record holds a pseudonym only, never the sender');
});

test('the default check reads the list from the MIRROR_NUMBERS value it is given and hashes with the agent hash', async () => {
  const { processInbound, recorded } = processorWith({ mirrorNumbers: `${LISTED_EMAIL}` });
  await processInbound(eventFrom('Q.Smith@Example.ORG'));
  assert.ok(recorded.every((r) => r.public === true), 'an e-mail sender, written with capitals, is on the list');
});

// ---- the turns table ----

test('publicTurns returns only public turns, newest first, with the fields of the mirror', () => {
  const db = openDb(':memory:');
  const now = Date.now();
  insertTurn(db, { who: 'u_a', direction: 'in', text: 'private question', public: false, at: now - 3000 });
  insertTurn(db, { who: 'u_b', direction: 'in', text: 'where is the drill', public: true, at: now - 2000 });
  insertTurn(db, { who: 'u_b', direction: 'out', text: 'In the garage.', media: 1, public: true, at: now - 1000 });
  insertTurn(db, { who: 'u_a', direction: 'out', text: 'private answer', at: now });
  const turns = publicTurns(db, 5);
  assert.deepEqual(turns.map((x) => x.text), ['In the garage.', 'where is the drill']);
  assert.deepEqual(Object.keys(turns[0]).sort(), ['at', 'direction', 'media', 'text', 'who']);
  assert.equal(turns[0].media, 1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turns').get().n, 4, 'private turns are kept, only not shown');
  db.close();
});

test('hideOtherTurns takes the turns of everyone off the mirror who is not the demo phone any more', () => {
  const db = openDb(':memory:');
  const [demo, former] = [pseudonym(LISTED_PHONE), pseudonym(OTHER_PHONE)];
  insertTurn(db, { who: former, direction: 'in', text: 'where is my passport', public: true });
  insertTurn(db, { who: demo, direction: 'in', text: 'where is the drill', public: true });
  insertTurn(db, { who: former, direction: 'out', text: 'in the desk' });
  assert.equal(hideOtherTurns([demo], db), 1);
  assert.deepEqual(publicTurns(db).map((r) => r.text), ['where is the drill']);
  assert.equal(hideOtherTurns([demo], db), 0);
  assert.equal(hideOtherTurns([], db), 1, 'an empty list hides everything');
  assert.deepEqual(publicTurns(db), []);
  assert.equal(db.prepare('SELECT count(*) AS n FROM turns').get().n, 3, 'hidden, not deleted');
});

test('a turn is private unless it is marked public: the column defaults to 0 and an old row stays hidden', () => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO turns (at, who, direction, text, media) VALUES (?, 'u_old', 'in', 'from before the list', 0)").run(Date.now());
  insertTurn(db, { who: 'u_new', direction: 'in', text: 'no public flag given' });
  assert.deepEqual(db.prepare('SELECT public FROM turns ORDER BY id').all().map((r) => r.public), [0, 0]);
  assert.deepEqual(publicTurns(db, 5), []);
  db.close();
});

test('an existing database from before the mirror list gets the public column, all rows hidden', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'old.db');
  const { DatabaseSync } = await import('node:sqlite');
  const old = new DatabaseSync(file);
  old.exec("CREATE TABLE turns (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, who TEXT NOT NULL, direction TEXT NOT NULL, text TEXT NOT NULL DEFAULT '', media INTEGER NOT NULL DEFAULT 0)");
  old.prepare("INSERT INTO turns (at, who, direction, text) VALUES (?, 'u_x', 'in', 'an old turn')").run(Date.now());
  old.close();
  const db = openDb(file);
  try {
    assert.deepEqual(db.prepare('SELECT public FROM turns').all().map((r) => r.public), [0]);
    assert.deepEqual(publicTurns(db, 5), []);
  } finally {
    db.close();
  }
});

test('the mirror shows the limit when enough recent public turns exist, whatever private turns sit in between', () => {
  const db = openDb(':memory:');
  const now = Date.now();
  for (let i = 0; i < 12; i++) insertTurn(db, { who: 'u_p', direction: 'in', text: `public ${i}`, public: true, at: now - 100_000 + i * 10 });
  for (let i = 0; i < 40; i++) insertTurn(db, { who: 'u_q', direction: 'in', text: `private ${i}`, public: false, at: now - 1000 + i });
  assert.deepEqual(publicTurns(db, 5).map((x) => x.text), ['public 11', 'public 10', 'public 9', 'public 8', 'public 7']);
  db.close();
});

// ---- retention ----

test('purgeOldTurns deletes turns older than 7 days, public or not, and keeps the others', () => {
  const db = openDb(':memory:');
  const now = Date.now();
  insertTurn(db, { who: 'u_a', direction: 'in', text: 'old public', public: true, at: now - 8 * DAY });
  insertTurn(db, { who: 'u_a', direction: 'in', text: 'old private', at: now - 7 * DAY - 1000 });
  insertTurn(db, { who: 'u_a', direction: 'in', text: 'recent', public: true, at: now - 6 * DAY });
  insertTurn(db, { who: 'u_a', direction: 'in', text: 'new', at: now });
  assert.equal(purgeOldTurns(db, { now }), 2);
  assert.deepEqual(db.prepare('SELECT text FROM turns ORDER BY id').all().map((r) => r.text), ['recent', 'new']);
  assert.equal(purgeOldTurns(db, { now }), 0, 'nothing more to delete');
  assert.equal(TURN_RETENTION_MS, 7 * DAY);
  db.close();
});

test('purgeOldTurns works on a database with DATA_KEY the same way', () => {
  const db = openDb(':memory:', { dataKey: KEY_A });
  const now = Date.now();
  insertTurn(db, { who: 'u_a', direction: 'in', text: 'old one', at: now - 9 * DAY });
  insertTurn(db, { who: 'u_a', direction: 'in', text: 'fresh one', at: now - DAY });
  assert.equal(purgeOldTurns(db, { now }), 1);
  assert.deepEqual(db.prepare('SELECT text FROM turns').all().map((r) => r.text), ['fresh one']);
  db.close();
});

test('purgeOldTurns takes another age when asked', () => {
  const db = openDb(':memory:');
  const now = Date.now();
  insertTurn(db, { who: 'u_a', direction: 'in', text: 'two days old', at: now - 2 * DAY });
  assert.equal(purgeOldTurns(db, { now, maxAgeMs: DAY }), 1);
  db.close();
});

test('startTurnRetention purges at once, then every hour, never keeps the process alive, and can be stopped', () => {
  const db = openDb(':memory:');
  const clock = { t: Date.now() };
  insertTurn(db, { who: 'u_a', direction: 'in', text: 'old', at: clock.t - 8 * DAY });
  const timers = [];
  const cleared = [];
  let unrefs = 0;
  const handle = startTurnRetention({
    db,
    now: () => clock.t,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, unref: () => unrefs++ };
      timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => cleared.push(timer),
  });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turns').get().n, 0, 'the first purge ran before anything else');
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, TURN_PURGE_EVERY_MS);
  assert.equal(TURN_PURGE_EVERY_MS, 60 * 60 * 1000);
  assert.equal(unrefs, 1, 'the timer does not keep the process alive');

  // a turn that is fresh now is old after 8 more days: the next round removes it
  insertTurn(db, { who: 'u_a', direction: 'in', text: 'fresh', at: clock.t });
  timers[0].fn();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turns').get().n, 1, 'not old yet');
  clock.t += 8 * DAY;
  timers[0].fn();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM turns').get().n, 0);

  handle.stop();
  assert.deepEqual(cleared, [timers[0]]);
  db.close();
});

test('a failing purge is ignored and the next round tries again', () => {
  const db = openDb(':memory:');
  const timers = [];
  startTurnRetention({ db: { prepare: () => { throw new Error('database is locked'); } }, setTimer: (fn) => (timers.push(fn), { unref() {} }), clearTimer() {} });
  assert.doesNotThrow(() => timers[0]());
  db.close();
});

// ---- the companion page ----

test('the companion page no longer invites visitors to see their own message in the feed', async () => {
  const html = await readFile(PAGE, 'utf8');
  assert.ok(!/Text the number above and watch your message appear/.test(html));
  assert.match(html, /Your own messages stay private and never appear here/);
  assert.match(html, /demo phone/i);
});

// ---- the real server ----

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const waitFor = async (check, what, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

/**
 * Start the real server on a fresh data folder. `seed(db)` may add rows first; `env` is added to the
 * server environment (DATA_KEY is always set explicitly, so the test run's own value never leaks in).
 */
async function startServer(t, { env = {}, seed } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-mirrornum-'));
  const file = path.join(dataDir, 'app.db');
  const key = env.DATA_KEY ?? '';
  if (seed) {
    const d = openDb(file, { dataKey: key });
    seed(d);
    d.close();
  }
  const port = await freePort();
  const childEnv = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    NODE_ENV: 'development',
    LINQ_API_KEY: '',
    LINQ_WEBHOOK_SECRET: '',
    ANTHROPIC_API_KEY: '',
    AI_MODEL: '',
    BRAIN_WARMUP: '0',
    MS_PROJECT_ID: '',
    MS_INGEST_KEY: '',
    MS_PROJECT_SLUG: '',
    LINQ_NUMBER: '',
    PUBLIC_URL: '',
    MIRROR_HIDDEN_SCRIPTS: '',
    MIRROR_NUMBERS: '',
    TURNS_SALT: '',
    DATA_KEY: '',
    ...env,
  };
  delete childEnv.DEMO_API;
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  let output = '';
  child.stderr.on('data', (c) => (output += c));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start: ${output.slice(0, 300)}`)), 15_000);
    child.stdout.on('data', (c) => {
      output += c;
      if (output.includes('Listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => reject(new Error(`server exited early (${code}): ${output.slice(0, 300)}`)));
  });
  t.after(async () => {
    child.kill();
    await exited;
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const base = `http://127.0.0.1:${port}`;
  return {
    dir: dataDir,
    output: () => output,
    turns: async () => (await (await fetch(`${base}/api/turns`)).json()).turns,
    rows: () => {
      const view = openDb(file, { dataKey: key });
      try {
        return view.prepare('SELECT direction, text, public FROM turns ORDER BY id').all();
      } finally {
        view.close();
      }
    },
    webhook: (sender, text, id) =>
      fetch(`${base}/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          event_type: 'message.received',
          event_id: id,
          data: { chat_id: `chat_${id}`, from: sender, message: { parts: [{ type: 'text', value: text }] } },
        }),
      }),
  };
}

for (const [label, key] of [['without DATA_KEY', ''], ['with DATA_KEY', KEY_A]]) {
  test(`${label}: the mirror shows only the turns of MIRROR_NUMBERS, and the numbers are never stored`, async (t) => {
    const server = await startServer(t, { env: { DATA_KEY: key, MIRROR_NUMBERS: `+1 (415) 555-0199, ${LISTED_EMAIL}` } });
    assert.deepEqual(await server.turns(), [], 'nothing before the first message');
    for (const [sender, text, id] of [
      [LISTED_PHONE, 'where is the listed drill', 'evt_listed'],
      [OTHER_PHONE, 'where is the private drill', 'evt_other'],
      ['Q.Smith@Example.ORG', 'where is the emailed drill', 'evt_email'],
    ]) {
      assert.equal((await server.webhook(sender, text, id)).status, 200);
    }
    await waitFor(() => server.rows().filter((r) => r.direction === 'in').length === 3, 'the three turns to be stored');

    const shown = (await server.turns()).map((x) => x.text).sort();
    assert.deepEqual(shown, ['where is the emailed drill', 'where is the listed drill']);
    assert.ok(!JSON.stringify(await server.turns()).includes('private drill'));

    const flags = Object.fromEntries(server.rows().filter((r) => r.direction === 'in').map((r) => [r.text, r.public]));
    assert.deepEqual(flags, { 'where is the listed drill': 1, 'where is the private drill': 0, 'where is the emailed drill': 1 });

    const found = await findInFiles(server.dir, ['14155550199', '14155550200', LISTED_EMAIL, 'Q.Smith@Example.ORG']);
    assert.deepEqual(found, [], 'no number or address of the list or of a sender is stored');
  });
}

test('with MIRROR_NUMBERS unset the mirror stays empty, however many people write', async (t) => {
  const server = await startServer(t);
  assert.equal((await server.webhook(LISTED_PHONE, 'hello there', 'evt_one')).status, 200);
  await waitFor(() => server.rows().length >= 1, 'the turn to be stored');
  assert.deepEqual(await server.turns(), []);
  assert.deepEqual(server.rows().filter((r) => r.direction === 'in').map((r) => r.public), [0]);
  assert.ok(!/\[config\] MIRROR_NUMBERS/.test(server.output()), 'an empty list is fine, nothing to warn about');
});

test('entries of MIRROR_NUMBERS that are not numbers are ignored with one warning that holds a count and no entry', async (t) => {
  const server = await startServer(t, { env: { MIRROR_NUMBERS: `${LISTED_PHONE}, nonsense-entry, 12` } });
  const lines = server.output().split('\n').filter((l) => l.includes('MIRROR_NUMBERS'));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /2 entries ignored/);
  assert.ok(!/nonsense-entry/.test(lines[0]) && !lines[0].includes('4155550199'));
});

test('at startup turns older than 7 days are deleted, newer ones stay, and a phone taken off the list leaves the mirror', async (t) => {
  const now = Date.now();
  const salt = 'mirror-test-salt';
  const who = (sender) => 'u_' + createHmac('sha256', salt).update(sender).digest('hex').slice(0, 10);
  const server = await startServer(t, {
    env: { MIRROR_NUMBERS: LISTED_PHONE, TURNS_SALT: salt },
    seed: (d) => {
      insertTurn(d, { who: who(LISTED_PHONE), direction: 'in', text: 'eight days old', public: true, at: now - 8 * DAY });
      insertTurn(d, { who: who(LISTED_PHONE), direction: 'in', text: 'private and old', at: now - 30 * DAY });
      insertTurn(d, { who: who(LISTED_PHONE), direction: 'in', text: 'six days old', public: true, at: now - 6 * DAY });
      insertTurn(d, { who: who(OTHER_PHONE), direction: 'in', text: 'from a phone taken off the list', public: true, at: now - DAY });
    },
  });
  assert.deepEqual(server.rows().map((r) => [r.text, r.public]), [['six days old', 1], ['from a phone taken off the list', 0]]);
  assert.deepEqual((await server.turns()).map((x) => x.text), ['six days old']);
});
