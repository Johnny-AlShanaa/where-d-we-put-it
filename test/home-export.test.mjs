// The exporter (src/home-export.js): checks before a sandbox starts, the limits, the daily budget, refunds.
import assert from 'node:assert/strict';
import test from 'node:test';
import { addItems } from '../src/core/items.js';
import { createHomeFor } from '../src/core/homes.js';
import { createDailyBudget, createHomeExporter, DEFAULT_DAILY_CAP, parseDailyCap } from '../src/home-export.js';
import { LuxorError } from '../src/luxor.js';
import { openDb } from '../src/store.js';
import { fakePdf } from './luxor-fake.mjs';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 11, 14, 10, 0, 0);

function setup({ items = 2, render, configured = () => true, limits, cap = 100 } = {}) {
  const db = openDb(':memory:');
  const clock = { t: T0 };
  const calls = [];
  const home = createHomeFor(db, { senderHash: `hash-${Math.random()}`, chatId: 'chat_1', now: T0 });
  if (items > 0) addItems(db, { home: home.home.id, member: home.member.id, place: 'Garage', items: Array.from({ length: items }, (_, i) => ({ name: `Thing ${i}` })), now: T0 });
  const other = createHomeFor(db, { senderHash: `hash-${Math.random()}`, chatId: 'chat_2', now: T0 });
  addItems(db, { home: other.home.id, member: other.member.id, place: 'Attic', items: [{ name: 'Box' }], now: T0 });
  const budget = createDailyBudget({ cap, now: () => clock.t });
  const fakeRender = render ?? (async (job) => {
    calls.push(job);
    return { pdf: fakePdf(), proof: { sessionId: 'sbx_1', chromeVersion: '131.0.0.0', readyMs: 1200, ms: 3000, fromSnapshot: true } };
  });
  const exporter = createHomeExporter({ render: fakeRender, configured, budget, limits, now: () => clock.t });
  return { db, home: home.home, other: other.home, clock, calls, budget, exporter };
}

test('parseDailyCap: a whole number of 0 or more, anything else is the default', () => {
  assert.equal(DEFAULT_DAILY_CAP, 100);
  for (const [input, expected] of [['100', 100], ['7', 7], [' 7 ', 7], ['0', 0], ['250000', 250000], ['', 100], [undefined, 100], [null, 100], ['abc', 100], ['-5', 100], ['1.5', 100], ['1e3', 100], ['1234567', 100]]) {
    assert.equal(parseDailyCap(input), expected, String(input));
  }
  assert.equal(parseDailyCap('x', 5), 5);
});

test('the daily budget counts lists per UTC day and starts again at midnight', () => {
  const clock = { t: Date.UTC(2026, 11, 14, 23, 0, 0) };
  const budget = createDailyBudget({ cap: 2, now: () => clock.t });
  assert.deepEqual(budget.take(), { ok: true });
  assert.deepEqual(budget.take(), { ok: true });
  assert.equal(budget.used, 2);
  const refused = budget.take();
  assert.equal(refused.ok, false);
  assert.equal(refused.retryAfterSec, 3600, 'one hour to midnight');
  budget.give();
  assert.equal(budget.used, 1);
  assert.equal(budget.take().ok, true);
  clock.t += 2 * HOUR;
  assert.equal(budget.used, 0, 'a new day');
  budget.give();
  assert.equal(budget.used, 0, 'giving back never goes below zero');
  assert.equal(createDailyBudget({ cap: 0 }).take().ok, false, 'a cap of 0 switches lists off');
});

test('start: no key, or nothing saved, is answered before anything is counted', () => {
  const none = setup({ configured: () => false });
  assert.deepEqual(none.exporter.start(none.db, { homeId: none.home.id }), { ok: false, reason: 'not_configured' });
  assert.equal(none.exporter.configured(), false);
  assert.equal(none.budget.used, 0);

  const empty = setup({ items: 0 });
  assert.deepEqual(empty.exporter.start(empty.db, { homeId: empty.home.id, keys: { home: empty.home.id } }), { ok: false, reason: 'empty' });
  assert.equal(empty.budget.used, 0, 'an empty home costs nothing');
  assert.equal(empty.calls.length, 0);
});

test('run: collects the home, renders once with the proof-aware document, returns the PDF with its proof and a dated name', async () => {
  const s = setup({ items: 3 });
  const started = s.exporter.start(s.db, { homeId: s.home.id, lang: 'de', keys: { home: s.home.id } });
  assert.equal(started.ok, true);
  assert.equal(started.items, 3);
  assert.equal(s.calls.length, 0, 'start renders nothing');
  const out = await started.run();
  assert.equal(s.calls.length, 1);
  assert.equal(s.calls[0].optimizeImages, false, 'no photos, no shrinking');
  assert.deepEqual(s.calls[0].files, []);
  assert.deepEqual([...out.pdf], [...fakePdf()]);
  assert.equal(out.filename, 'home-list-2026-12-14.pdf');
  assert.deepEqual(out.counts, { items: 3, places: 1, photos: 0 });
  assert.equal(out.proof.sessionId, 'sbx_1');
  // the document is built from the proof the sandbox gives, in the asker's language
  const html = s.calls[0].html({ sessionId: 'sbx_777', chromeVersion: '131.0.9.9', readyMs: 2500 });
  assert.match(html, /<html lang="de" dir="ltr">/);
  assert.match(html, /sbx_777/);
  assert.match(html, /131\.0\.9\.9/);
  assert.match(html, /Thing 0/);
  assert.doesNotMatch(html, /<bdi>Box<\/bdi>/, "only this home");
});

test('the home limit: 3 lists an hour per home, other homes are not affected, the hour passing frees one', () => {
  const s = setup();
  const start = (home) => s.exporter.start(s.db, { homeId: home.id, keys: { home: home.id } });
  for (let i = 0; i < 3; i++) assert.equal(start(s.home).ok, true, `list ${i + 1}`);
  s.clock.t += 10 * 60_000;
  const fourth = start(s.home);
  assert.deepEqual({ ok: fourth.ok, reason: fourth.reason, scope: fourth.scope }, { ok: false, reason: 'limit', scope: 'home' });
  assert.equal(fourth.retryAfterSec, 50 * 60, 'the oldest list leaves the window 50 minutes from now');
  assert.equal(start(s.other).ok, true, 'another home has its own count');
  assert.equal(s.budget.used, 4, 'the refused list did not use the daily budget');
  s.clock.t += 51 * 60_000;
  assert.equal(start(s.home).ok, true);
});

test('the daily cap is shared by every exporter on the same budget, and says "day"', () => {
  const s = setup({ cap: 2 });
  const demo = createHomeExporter({ render: async () => ({}), configured: () => true, budget: s.budget, limits: { session: { limit: 5, windowMs: HOUR } }, now: () => s.clock.t });
  assert.equal(s.exporter.start(s.db, { homeId: s.home.id, keys: { home: s.home.id } }).ok, true);
  assert.equal(demo.start(s.db, { homeId: s.home.id, keys: { session: 's1' } }).ok, true);
  const third = s.exporter.start(s.db, { homeId: s.home.id, keys: { home: s.other.id } });
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'limit');
  assert.equal(third.scope, 'day');
  assert.ok(third.retryAfterSec > 0);
  const fourth = demo.start(s.db, { homeId: s.home.id, keys: { session: 's2' } });
  assert.equal(fourth.scope, 'day');
});

test('several keys: every limit is checked first, and a refusal counts nothing anywhere', () => {
  const s = setup();
  const demo = createHomeExporter({ render: async () => ({}), configured: () => true, budget: s.budget, limits: { session: { limit: 2, windowMs: HOUR }, ip: { limit: 1, windowMs: HOUR } }, now: () => s.clock.t });
  const go = (keys) => demo.start(s.db, { homeId: s.home.id, keys });
  assert.equal(go({ session: 's1', ip: 'i1' }).ok, true);
  const byIp = go({ session: 's2', ip: 'i1' });
  assert.equal(byIp.scope, 'ip');
  assert.equal(s.budget.used, 1);
  assert.equal(go({ session: 's2', ip: 'i2' }).ok, true, 's2 was not counted by the refused try');
  assert.equal(go({ session: 's2', ip: 'i3' }).ok, true);
  const bySession = go({ session: 's2', ip: 'i4' });
  assert.equal(bySession.scope, 'session');
  assert.equal(go({ ip: 'i5' }).ok, true, 'a key that is not given is not checked');
  assert.equal(go({}).ok, true);
});

test('a list that never reached a sandbox (all places taken, no key) is given back; a failed one is not', async () => {
  for (const [code, refunded] of [['BUSY', true], ['NOT_CONFIGURED', true], ['RENDER_FAILED', false], ['TIMEOUT', false]]) {
    const s = setup({ render: async () => { throw new LuxorError(code, 'x'); } });
    const started = s.exporter.start(s.db, { homeId: s.home.id, keys: { home: s.home.id } });
    await assert.rejects(started.run(), { code });
    assert.equal(s.budget.used, refunded ? 0 : 1, `${code}: daily budget`);
    let again = 0;
    while (s.exporter.start(s.db, { homeId: s.home.id, keys: { home: s.home.id } }).ok) again++;
    assert.equal(again, refunded ? 3 : 2, `${code}: the rest of the hour`);
  }
});

test('cancel gives the list back once, and never after the job ran', async () => {
  const s = setup();
  const a = s.exporter.start(s.db, { homeId: s.home.id, keys: { home: s.home.id } });
  assert.equal(s.budget.used, 1);
  a.cancel();
  a.cancel();
  assert.equal(s.budget.used, 0, 'given back once');
  const b = s.exporter.start(s.db, { homeId: s.home.id, keys: { home: s.home.id } });
  await b.run();
  b.cancel();
  assert.equal(s.budget.used, 1, 'a list that ran stays counted');
});

test('a collection error is not hidden and nothing is invented', async () => {
  const s = setup({ render: async () => { throw new Error('boom'); } });
  const started = s.exporter.start(s.db, { homeId: s.home.id, keys: { home: s.home.id } });
  await assert.rejects(started.run(), /boom/);
  assert.equal(s.budget.used, 1);
});
