// The web sandbox behind POST /api/brain: seeded homes, separation from real senders, cleanup.
// No network: the brain is a fake, the databases are in memory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  createDemoSandbox,
  demoSender,
  DEMO_HELP,
  DEMO_NO_JOIN,
  DEMO_HOME_TTL_MS,
  MAX_DEMO_TEXT,
  SEED,
  SESSION_RE,
} from '../src/demo.js';
import { findHomeByCode } from '../src/core/homes.js';
import { catalog, places } from '../src/core/items.js';
import { fakeBrain, makeWorld, decision } from './helpers.mjs';

import { SYSTEM } from '../src/core/secret.js';
const S1 = 'session-aaaa1111';
const S2 = 'session-bbbb2222';
const HOUR = 60 * 60 * 1000;

function sandboxWorld(opts = {}) {
  const brain = fakeBrain();
  const clock = { t: 1_800_000_000_000 };
  const sandbox = createDemoSandbox({ brain, now: () => clock.t, ...opts });
  const count = (table) => sandbox.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  return { brain, clock, sandbox, count };
}

// ---- the session id ----

test('SESSION_RE and demoSender: valid ids get their own sender, everything else is demo:anon', () => {
  assert.match('abcdefgh', SESSION_RE);
  assert.match('A1_b-2c3D4e5F', SESSION_RE);
  assert.match('x'.repeat(40), SESSION_RE);
  assert.equal(demoSender('abcdefgh'), 'demo:abcdefgh');
  for (const bad of [undefined, null, '', 'short', 'x'.repeat(41), 'has space 123', 'semi;colon1', 'dröp-1234', 12345678, {}, ['abcdefgh']]) {
    assert.equal(demoSender(bad), 'demo:anon', `session ${JSON.stringify(bad)}`);
  }
});

// ---- seeding ----

const SEEDED = SEED.flatMap((e) => e.items).length;

test('the first message creates a home with the sample items, no photos, across places and languages', async () => {
  const w = sandboxWorld();
  w.brain.next = decision({ reply: 'In the garage.' });
  const out = await w.sandbox.reply({ text: 'where are the christmas lights?', session: S1 });
  assert.deepEqual(out, { reply: 'In the garage.', photos: [] });

  assert.equal(w.count('homes'), 1);
  assert.equal(w.count('members'), 2, 'the web visitor and one sample member (for the demo dashboard)');
  assert.equal(w.count('items'), SEEDED);
  assert.equal(w.count('photos'), 0);
  assert.equal(w.sandbox.db.prepare('SELECT COUNT(*) AS n FROM items WHERE photo_id IS NOT NULL').get().n, 0);

  const seen = w.brain.calls[0];
  assert.equal(seen.catalog.length, SEEDED, 'the brain sees all of them');
  const byName = Object.fromEntries(seen.catalog.map((c) => [c.name, c]));
  assert.equal(byName['Christmas lights'].place, 'garage, top shelf');
  assert.equal(byName['Christmas lights'].seasonal, 'christmas');
  assert.equal(byName['Advent wreath'].place, 'attic, box 2');
  assert.equal(byName['Nativity set'].place, 'attic, box 2');
  assert.equal(byName['Passports'].place, 'desk, top drawer');
  assert.equal(byName['Cordless drill'].place, 'basement, red toolbox');
  assert.equal(byName['Winter jackets'].place, 'hall closet');
  assert.equal(byName['Weihnachtsschmuck'].place, 'Dachboden, Kiste 3');
  assert.equal(byName['Spare keys'].place, 'kitchen, jar on the fridge');
  assert.equal(byName['Eggs'].place, 'kitchen, fridge');
  assert.equal(byName['Eggs'].count, 6);
  assert.equal(byName['Milk'].count, 0, 'one thing is used up, so "what do we need to buy?" has an answer');
  assert.ok(seen.places.length >= 7, 'several different places');
  assert.ok(seen.catalog.every((c) => c.tags.length > 0));
  const dates = new Set(seen.catalog.map((c) => c.updated_at));
  assert.ok(dates.size > 3, 'the sample items are not all from the same second');
});

test('SEED has a few items and places in two languages, with food to cook from', () => {
  const items = SEED.flatMap((e) => e.items);
  assert.ok(items.length >= 10 && items.length <= 18);
  assert.ok(items.filter((i) => i.tags.includes('food') && i.count !== 0).length >= 5);
  assert.ok(items.some((i) => /Weihnachts/.test(i.name)));
  assert.ok(items.every((i) => i.name && Array.isArray(i.tags)));
  assert.ok(!JSON.stringify(SEED).match(/photo/i), 'no photo reference in the seed');
});

test('the seed is not an action: undo has nothing to revert', async () => {
  const w = sandboxWorld();
  w.brain.next = decision({ reply: 'ok', actions: [{ type: 'undo' }] });
  const out = await w.sandbox.reply({ text: 'oops, take that back', session: S1 }); // a free wording goes to the brain
  assert.match(out.reply, /nothing to undo/i);
  assert.equal(w.count('items'), SEEDED);
  assert.equal(w.count('undo_log'), 0);
  assert.equal(w.brain.calls[0].lastAction, undefined, 'the brain is told there is no last action');
});

test('a change made in one session is remembered there, and not seen by another session', async () => {
  const w = sandboxWorld();
  await w.sandbox.reply({ text: 'hello', session: S1 }); // creates S1
  await w.sandbox.reply({ text: 'hello', session: S2 }); // creates S2
  assert.equal(w.count('homes'), 2);
  assert.equal(w.count('items'), 2 * SEEDED);

  const s1Home = w.sandbox.db.prepare('SELECT home_id FROM members ORDER BY rowid').all()[0].home_id;
  const s1Drill = catalog(w.sandbox.db, s1Home, SYSTEM).find((c) => c.name === 'Cordless drill');
  w.brain.next = decision({ reply: 'Moved.', actions: [{ type: 'move_item', item_id: s1Drill.id, new_place: 'garage' }] });
  await w.sandbox.reply({ text: 'the drill is now in the garage', session: S1 });

  w.brain.next = decision({ reply: 'see catalog' });
  await w.sandbox.reply({ text: 'where is the drill?', session: S1 });
  await w.sandbox.reply({ text: 'where is the drill?', session: S2 });
  const [afterS1, afterS2] = w.brain.calls.slice(-2).map((c) => c.catalog.find((i) => i.name === 'Cordless drill').place);
  assert.equal(afterS1, 'garage');
  assert.equal(afterS2, 'basement, red toolbox');
});

test('the same session keeps its home; without a valid session everybody shares demo:anon', async () => {
  const w = sandboxWorld();
  await w.sandbox.reply({ text: 'hi', session: S1 });
  await w.sandbox.reply({ text: 'hi again', session: S1 });
  assert.equal(w.count('homes'), 1);
  for (const session of [undefined, '', 'bad id', 'x']) await w.sandbox.reply({ text: 'hi', session });
  assert.equal(w.count('homes'), 2, 'S1 plus one shared anonymous home');
  assert.equal(w.count('items'), 2 * SEEDED);
});

test('two requests at once for a new session create one home, not two', async () => {
  const w = sandboxWorld();
  await Promise.all([w.sandbox.reply({ text: 'a', session: S1 }), w.sandbox.reply({ text: 'b', session: S1 })]);
  assert.equal(w.count('homes'), 1);
  assert.equal(w.count('items'), SEEDED);
});

// ---- fixed replies ----

test('empty text, ? and HELP get a fixed help reply without calling the brain', async () => {
  const w = sandboxWorld();
  for (const text of ['', '   ', '?', 'help', 'HELP', 'start', undefined, null]) {
    const out = await w.sandbox.reply({ text, session: S1 });
    assert.deepEqual(out, { reply: DEMO_HELP, photos: [] }, `text ${JSON.stringify(text)}`);
  }
  assert.equal(w.brain.calls.length, 0);
  assert.ok(!/JOIN [A-Z]+-\d\d/.test(DEMO_HELP), 'the web help never shows an invite code');
  assert.ok(DEMO_HELP.length < 700);
  for (const need of ['box 7', 'lent the drill', 'what you can cook', 'list of everything', 'iMessage']) assert.ok(DEMO_HELP.includes(need), need);
});

test('JOIN in the web tester is answered with a fixed note, never run', async () => {
  const w = sandboxWorld();
  const out = await w.sandbox.reply({ text: 'JOIN MAPLE-42', session: S1 });
  assert.deepEqual(out, { reply: DEMO_NO_JOIN, photos: [] });
  assert.equal(w.brain.calls.length, 0);
  assert.equal(w.count('homes'), 1);
});

test('a brain failure is a friendly reply with photos [], not an error', async () => {
  const w = sandboxWorld();
  w.brain.next = new Error('model is down');
  const out = await w.sandbox.reply({ text: 'where are the keys?', session: S1 });
  assert.match(out.reply, /send it again/i);
  assert.deepEqual(out.photos, []);
});

test('the text is capped before it reaches the brain', async () => {
  const w = sandboxWorld();
  await w.sandbox.reply({ text: 'x'.repeat(MAX_DEMO_TEXT + 500), session: S1 });
  assert.equal(w.brain.calls[0].text.length, MAX_DEMO_TEXT);
});

test('the answer never has photos, even if the brain asks for them', async () => {
  const w = sandboxWorld();
  await w.sandbox.reply({ text: 'hi', session: S1 });
  const id = catalog(w.sandbox.db, w.sandbox.db.prepare('SELECT home_id FROM members').get().home_id, SYSTEM)[0].id;
  w.brain.next = decision({ reply: 'There.', show_photos: [id] });
  const out = await w.sandbox.reply({ text: 'show me', session: S1 });
  assert.deepEqual(out, { reply: 'There.', photos: [] });
});

// ---- separation from real senders ----

test('demo homes live in their own database: a real sender can never join one', async () => {
  const real = await makeWorld();
  const w = sandboxWorld();
  await w.sandbox.reply({ text: 'hi', session: S1 });
  const callsBefore = w.brain.calls.length;
  const demoCode = w.sandbox.db.prepare('SELECT invite_code FROM homes').get().invite_code;

  // a real sender with a real home, texting the demo home's code
  await real.send('+10000000001', 'START');
  const realCode = real.db.prepare('SELECT invite_code FROM homes').get().invite_code;
  assert.equal(findHomeByCode(real.db, demoCode), null, 'the demo code does not exist in the real database');
  const attempt = await real.send('+10000000001', `JOIN ${demoCode}`);
  assert.match(attempt.parts[0].value, /couldn't find that invite code/);
  assert.equal(real.db.prepare('SELECT COUNT(*) AS n FROM homes').get().n, 1, 'nothing was added to the real database');

  // and the other way round: a web visitor cannot reach a real home
  assert.equal(findHomeByCode(w.sandbox.db, realCode), null, 'the real code does not exist in the demo database');
  const web = await w.sandbox.reply({ text: `JOIN ${realCode}`, session: S1 });
  assert.equal(web.reply, DEMO_NO_JOIN);
  assert.equal(w.brain.calls.length, callsBefore, 'the JOIN never reached the brain');

  // a real unknown sender gets a brand new home, not a demo one
  await real.send('+10000000002', 'START');
  assert.equal(real.db.prepare('SELECT COUNT(*) AS n FROM homes').get().n, 2);
  assert.equal(real.db.prepare("SELECT COUNT(*) AS n FROM items").get().n, 0, 'no sample items in the real database');
  await real.cleanup();
});

test('the sandbox never holds the default database or the real data dir', async () => {
  const w = sandboxWorld();
  const store = await import('../src/store.js');
  assert.ok(w.sandbox.db !== store.db);
  const row = w.sandbox.db.prepare('PRAGMA database_list').all()[0];
  assert.ok(row.file === '' || row.file === null, 'in memory, no file on disk');
});

test('src/demo.js has no link to the public turns mirror or the user counter', async () => {
  const src = await readFile(new URL('../src/demo.js', import.meta.url), 'utf8');
  const imports = src.split(/\r?\n/).filter((l) => /^import /.test(l)).join('\n');
  assert.ok(!/telemetry|logTurn|recentTurns/.test(imports), imports);
  assert.ok(!/\bpingTelemetry\b|\blogTurn\(|\bfetch\(|linq/i.test(src.replace(/\/\/.*$/gm, '')), 'no calls to telemetry, the mirror, fetch or Linq');
});

// ---- cleanup after 24 hours ----

test('homes older than 24 hours are deleted lazily on a later request, with everything in them', async () => {
  const w = sandboxWorld();
  await w.sandbox.reply({ text: 'hi', session: S1 });
  assert.equal(w.count('homes'), 1);

  w.clock.t += 23 * HOUR;
  await w.sandbox.reply({ text: 'hi', session: S2 });
  assert.equal(w.count('homes'), 2, 'S1 is not 24 hours old yet');

  w.clock.t += 2 * HOUR; // S1 is 25 hours old, S2 is 2 hours old
  await w.sandbox.reply({ text: 'hi', session: S2 });
  assert.equal(w.count('homes'), 1, 'S1 is gone');
  assert.equal(w.count('members'), 2);
  assert.equal(w.count('join_requests'), 3, 'and the sample requests of S1 went with its home');
  assert.equal(w.count('items'), SEEDED);
  assert.equal(w.count('item_history'), SEEDED);

  // S1 comes back later: a fresh, seeded home
  await w.sandbox.reply({ text: 'hi', session: S1 });
  assert.equal(w.count('homes'), 2);
  assert.equal(w.count('items'), 2 * SEEDED);
});

test('purge is throttled but can be forced, and returns how many homes it removed', async () => {
  const w = sandboxWorld();
  await w.sandbox.reply({ text: 'hi', session: S1 });
  w.clock.t += 1000;
  await w.sandbox.reply({ text: 'hi', session: S2 });
  w.clock.t += DEMO_HOME_TTL_MS - 500; // S1 is just over 24 hours old, S2 is not
  assert.equal(w.sandbox.purge(), 1);
  assert.equal(w.sandbox.homeCount(), 1);
  w.clock.t += 2000; // S2 is now over 24 hours old too, but the last purge was seconds ago
  assert.equal(w.sandbox.purge(), 0, 'called again within a minute: skipped');
  assert.equal(w.sandbox.homeCount(), 1);
  assert.equal(w.sandbox.purge({ force: true }), 1);
  assert.equal(w.sandbox.homeCount(), 0);
});

test('a home with a request in flight is not purged under it', async () => {
  const w = sandboxWorld();
  await w.sandbox.reply({ text: 'hi', session: S1 });
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  w.brain.think = async (input) => {
    w.brain.calls.push(input);
    await gate;
    return decision({ reply: 'late but fine' });
  };
  const pending = w.sandbox.reply({ text: 'where is the drill?', session: S1 });
  await new Promise((r) => setImmediate(r));
  w.clock.t += 30 * HOUR;
  assert.equal(w.sandbox.purge({ force: true }), 0, 'busy home stays');
  release();
  assert.equal((await pending).reply, 'late but fine');
  assert.equal(w.sandbox.purge({ force: true }), 1, 'removed once the request is done');
  assert.equal(w.count('items'), 0, 'no orphan items');
});

test('there is a hard cap on live demo homes: the oldest go first', async () => {
  const w = sandboxWorld({ maxHomes: 3 });
  for (let i = 0; i < 5; i++) {
    w.clock.t += 1000;
    await w.sandbox.reply({ text: 'hi', session: `session-cap-${i}0000` });
  }
  w.sandbox.purge({ force: true });
  assert.equal(w.sandbox.homeCount(), 3);
  assert.equal(w.count('items'), 3 * SEEDED);
  const left = w.sandbox.db.prepare('SELECT created_at FROM homes ORDER BY created_at').all().map((r) => r.created_at);
  assert.deepEqual(left, [w.clock.t - 2000, w.clock.t - 1000, w.clock.t]);
});

test('the places the brain sees are the places of the sample home only', async () => {
  const w = sandboxWorld();
  await w.sandbox.reply({ text: 'hi', session: S1 });
  const home = w.sandbox.db.prepare('SELECT home_id FROM members').get().home_id;
  assert.equal(places(w.sandbox.db, home, SYSTEM).length, SEED.length);
});
