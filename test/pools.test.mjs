// The daily pools of the Luxor jobs (src/pools.js): the web demo has its own pools, so anybody pressing the demo cannot use
// up the lists and pictures that real homes get, and the other way round. No sandbox is started: only start() is used,
// which counts the budget and does the checks before any work.
import assert from 'node:assert/strict';
import test from 'node:test';
import { addItems } from '../src/core/items.js';
import { createHomeFor } from '../src/core/homes.js';
import { createJobs, createPools, DEFAULT_DEMO_HOUSE_CAP, DEFAULT_DEMO_LIST_CAP } from '../src/pools.js';
import { openDb } from '../src/store.js';

const T0 = Date.UTC(2026, 11, 14, 10, 0, 0);

function home(db, n) {
  const made = createHomeFor(db, { senderHash: `hash-pools-${n}`, chatId: `chat_${n}`, now: T0 });
  addItems(db, { home: made.home.id, member: made.member.id, place: 'Garage', items: [{ name: `Thing ${n}` }], now: T0 });
  return made.home;
}

function setup(env = {}) {
  const db = openDb(':memory:');
  const clock = { t: T0 };
  const never = async () => { throw new Error('no sandbox in this test'); };
  const jobs = createJobs({ env, now: () => clock.t, render: { list: never, house: never }, configured: { list: () => true, house: () => true } });
  return { db, clock, ...jobs };
}

// A demo visitor is told apart by a web session and an address; a real home by its id.
const demoKeys = (i) => ({ session: `session-${i}`, ip: `ip-${i}` });
const realKeys = (h) => ({ home: h.id });

test('the defaults: real homes keep 100 lists and 200 pictures a day, the web demo has 50 and 100 of its own', () => {
  const pools = createPools({ env: {} });
  assert.deepEqual([pools.list.cap, pools.house.cap, pools.demoList.cap, pools.demoHouse.cap], [100, 200, 50, 100]);
  assert.equal(DEFAULT_DEMO_LIST_CAP, 50);
  assert.equal(DEFAULT_DEMO_HOUSE_CAP, 100);
  const all = [pools.list, pools.house, pools.demoList, pools.demoHouse];
  assert.equal(new Set(all).size, 4, 'four separate budgets, nothing shared');
});

test('every pool is set by its own variable; a bad value falls back to that pool\'s own default', () => {
  const set = createPools({ env: { LUXOR_DAILY_CAP: '7', LUXOR_HOUSE_DAILY_CAP: '8', DEMO_LUXOR_DAILY_CAP: '9', DEMO_LUXOR_HOUSE_DAILY_CAP: '10' } });
  assert.deepEqual([set.list.cap, set.house.cap, set.demoList.cap, set.demoHouse.cap], [7, 8, 9, 10]);
  const bad = createPools({ env: { LUXOR_DAILY_CAP: 'x', LUXOR_HOUSE_DAILY_CAP: '-1', DEMO_LUXOR_DAILY_CAP: '1.5', DEMO_LUXOR_HOUSE_DAILY_CAP: '' } });
  assert.deepEqual([bad.list.cap, bad.house.cap, bad.demoList.cap, bad.demoHouse.cap], [100, 200, 50, 100]);
  const off = createPools({ env: { DEMO_LUXOR_DAILY_CAP: '0', DEMO_LUXOR_HOUSE_DAILY_CAP: '0' } });
  assert.deepEqual([off.demoList.cap, off.demoHouse.cap, off.list.cap, off.house.cap], [0, 0, 100, 200], '0 switches the demo off and leaves real homes alone');
});

test('a demo exporter and a real exporter draw from different pools: using up the demo list pool leaves real homes their lists', () => {
  const s = setup({ DEMO_LUXOR_DAILY_CAP: '2', LUXOR_DAILY_CAP: '5' });
  const sample = home(s.db, 0);
  for (let i = 1; i <= 2; i++) assert.equal(s.demoExporter.start(s.db, { homeId: sample.id, keys: demoKeys(i) }).ok, true, `demo list ${i}`);
  const refused = s.demoExporter.start(s.db, { homeId: sample.id, keys: demoKeys(3) });
  assert.deepEqual({ ok: refused.ok, reason: refused.reason, scope: refused.scope }, { ok: false, reason: 'limit', scope: 'day' });
  assert.equal(s.pools.list.used, 0, 'the real pool was not touched');
  for (let i = 1; i <= 5; i++) assert.equal(s.homeExporter.start(s.db, { homeId: home(s.db, i).id, keys: realKeys({ id: `real-${i}` }) }).ok, true, `real list ${i}`);
  assert.equal(s.pools.list.used, 5);
  assert.equal(s.pools.demoList.used, 2);
});

test('using up the real list pool leaves the demo its lists', () => {
  const s = setup({ LUXOR_DAILY_CAP: '2', DEMO_LUXOR_DAILY_CAP: '3' });
  const a = home(s.db, 1);
  const b = home(s.db, 2);
  assert.equal(s.homeExporter.start(s.db, { homeId: a.id, keys: realKeys(a) }).ok, true);
  assert.equal(s.homeExporter.start(s.db, { homeId: b.id, keys: realKeys(b) }).ok, true);
  const refused = s.homeExporter.start(s.db, { homeId: a.id, keys: { home: 'a-third-home' } });
  assert.deepEqual({ ok: refused.ok, scope: refused.scope }, { ok: false, scope: 'day' });
  for (let i = 1; i <= 3; i++) assert.equal(s.demoExporter.start(s.db, { homeId: a.id, keys: demoKeys(i) }).ok, true, `demo list ${i}`);
  assert.equal(s.pools.demoList.used, 3);
  assert.equal(s.pools.list.used, 2);
});

test('the same for the picture of the house: the demo has its own pool, real homes keep theirs, both ways', () => {
  const s = setup({ DEMO_LUXOR_HOUSE_DAILY_CAP: '2', LUXOR_HOUSE_DAILY_CAP: '3' });
  const sample = home(s.db, 0);
  for (let i = 1; i <= 2; i++) assert.equal(s.demoHouseMaker.start(s.db, { homeId: sample.id, keys: demoKeys(i) }).ok, true, `demo picture ${i}`);
  const demoRefused = s.demoHouseMaker.start(s.db, { homeId: sample.id, keys: demoKeys(3) });
  assert.deepEqual({ ok: demoRefused.ok, reason: demoRefused.reason, scope: demoRefused.scope }, { ok: false, reason: 'limit', scope: 'day' });
  assert.equal(s.pools.house.used, 0);
  for (let i = 1; i <= 3; i++) assert.equal(s.houseMaker.start(s.db, { homeId: sample.id, keys: { home: `real-${i}` } }).ok, true, `real picture ${i}`);
  const realRefused = s.houseMaker.start(s.db, { homeId: sample.id, keys: { home: 'real-4' } });
  assert.deepEqual({ ok: realRefused.ok, scope: realRefused.scope }, { ok: false, scope: 'day' });
  assert.equal(s.pools.demoHouse.used, 2, 'the real homes did not use the demo pool');
});

test('the lists and the pictures are separate pools too, for both audiences', () => {
  const s = setup({ DEMO_LUXOR_DAILY_CAP: '1', DEMO_LUXOR_HOUSE_DAILY_CAP: '1' });
  const sample = home(s.db, 0);
  assert.equal(s.demoExporter.start(s.db, { homeId: sample.id, keys: demoKeys(1) }).ok, true);
  assert.equal(s.demoExporter.start(s.db, { homeId: sample.id, keys: demoKeys(2) }).ok, false, 'list pool used up');
  assert.equal(s.demoHouseMaker.start(s.db, { homeId: sample.id, keys: demoKeys(3) }).ok, true, 'the picture pool is untouched');
});

test('a demo pool of 0 switches the demo off (not configured) and real homes still work', () => {
  const s = setup({ DEMO_LUXOR_DAILY_CAP: '0', DEMO_LUXOR_HOUSE_DAILY_CAP: '0' });
  const sample = home(s.db, 0);
  assert.equal(s.demoHouseMaker.configured(), false, 'a picture pool of 0 means not configured');
  const list = s.demoExporter.start(s.db, { homeId: sample.id, keys: demoKeys(1) });
  assert.deepEqual({ ok: list.ok, reason: list.reason, scope: list.scope }, { ok: false, reason: 'limit', scope: 'day' }, 'a list pool of 0 refuses every list');
  assert.deepEqual(s.demoHouseMaker.start(s.db, { homeId: sample.id, keys: demoKeys(1) }), { ok: false, reason: 'not_configured' });
  assert.equal(s.homeExporter.start(s.db, { homeId: sample.id, keys: realKeys(sample) }).ok, true);
  assert.equal(s.houseMaker.start(s.db, { homeId: sample.id, keys: realKeys(sample) }).ok, true);
});

test('every pool starts again at the next UTC day', () => {
  const s = setup({ DEMO_LUXOR_DAILY_CAP: '1', LUXOR_DAILY_CAP: '1' });
  const a = home(s.db, 1);
  assert.equal(s.demoExporter.start(s.db, { homeId: a.id, keys: demoKeys(1) }).ok, true);
  assert.equal(s.homeExporter.start(s.db, { homeId: a.id, keys: realKeys(a) }).ok, true);
  assert.equal(s.demoExporter.start(s.db, { homeId: a.id, keys: demoKeys(2) }).ok, false);
  s.clock.t = Date.UTC(2026, 11, 15, 0, 0, 1);
  assert.equal(s.demoExporter.start(s.db, { homeId: a.id, keys: demoKeys(3) }).ok, true);
  assert.equal(s.homeExporter.start(s.db, { homeId: a.id, keys: { home: 'a-new-day' } }).ok, true);
});
