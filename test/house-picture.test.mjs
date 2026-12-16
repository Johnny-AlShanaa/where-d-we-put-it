// The data and the limits of "show me the house" (src/house-picture.js): what goes into the page and what never does, the
// placeholder page and its marker, and the maker with its limits and its daily cap. Fake renderer: no network, no key.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { addItems, setCount, setHolder } from '../src/core/items.js';
import { createHomeFor, getMember, joinHome, setMemberName } from '../src/core/homes.js';
import { createDailyBudget } from '../src/home-export.js';
import {
  buildHouseDocument,
  collectHouse,
  createHouseMaker,
  DEFAULT_HOUSE_DAILY_CAP,
  DEMO_HOUSE_PER_IP_HOUR,
  DEMO_HOUSE_PER_SESSION_HOUR,
  HOUSE_MARKER,
  HOUSE_PER_HOME_HOUR,
  HOUSE_SIZE,
  parseHouseDailyCap,
  scriptJson,
} from '../src/house-picture.js';
import { LuxorError } from '../src/luxor.js';
import { openDb } from '../src/store.js';
import { fakeJpeg } from './luxor-fake.mjs';

const T0 = Date.UTC(2026, 11, 16, 10); // 16 Dec 2026, 10:00 UTC
const HOUR = 60 * 60 * 1000;
const thing = (name, extra = {}) => ({ name, description: '', tags: [], seasonal: null, ...extra });

/** A home of three: Anna (owner), Tom, Mia. Things are saved by Anna unless said. */
function family() {
  const db = openDb(':memory:');
  const first = createHomeFor(db, { senderHash: 'h-anna', chatId: 'chat_a', now: T0 });
  setMemberName(db, first.member.id, 'Anna');
  const join = (hash, name) => {
    const m = createHomeFor(db, { senderHash: hash, chatId: `chat_${name}`, now: T0 });
    joinHome(db, m.member, first.home.invite_code, { now: T0 + 1 });
    setMemberName(db, m.member.id, name);
    return getMember(db, m.member.id);
  };
  const f = { db, home: first.home.id, anna: getMember(db, first.member.id), code: first.home.invite_code };
  f.tom = join('h-tom', 'Tom');
  f.mia = join('h-mia', 'Mia');
  f.add = (place, ...items) => addItems(db, { home: f.home, member: f.anna.id, place, items, now: T0 });
  return f;
}

test('collectHouse: the title, the language, the date and, per thing, its name, its place, who holds it and how many', () => {
  const f = family();
  f.db.prepare('UPDATE homes SET name = ? WHERE id = ?').run('  The   Smith   home  ', f.home);
  const { items } = f.add('Garage, top shelf', thing('Camping stove'), thing('Winter tyres'));
  f.add('Office', thing('Passports'));
  setHolder(f.db, { home: f.home, member: f.anna.id, itemId: items[0].id, holder: 'Sam', now: T0 });
  setCount(f.db, { home: f.home, member: f.anna.id, itemId: items[1].id, count: 4, now: T0 });

  const house = collectHouse(f.db, f.home, { lang: 'de', now: T0 });
  assert.deepEqual(Object.keys(house).sort(), ['date', 'items', 'lang', 'title']);
  assert.equal(house.title, 'The Smith home');
  assert.equal(house.lang, 'de');
  assert.equal(house.date, '2026-12-16');
  assert.equal(house.items.length, 3);
  for (const item of house.items) assert.deepEqual(Object.keys(item).sort(), ['count', 'held_by', 'name', 'place']);

  const byName = Object.fromEntries(house.items.map((i) => [i.name, i]));
  assert.equal(byName['Camping stove'].place, 'Garage, top shelf');
  assert.equal(byName['Camping stove'].held_by, 'Sam');
  assert.equal(byName['Camping stove'].count, null);
  assert.equal(byName['Winter tyres'].held_by, null);
  assert.equal(byName['Winter tyres'].count, 4);
  assert.equal(byName.Passports.place, 'Office');
});

test('collectHouse: no title without a name, English for a language the page does not know, nothing saved is an empty list', () => {
  const f = family();
  const empty = collectHouse(f.db, f.home, { lang: 'xx', now: T0 });
  assert.equal(empty.title, null);
  assert.equal(empty.lang, 'en');
  assert.deepEqual(empty.items, []);
  for (const lang of ['en', 'ar', 'de', 'es', 'fr']) assert.equal(collectHouse(f.db, f.home, { lang, now: T0 }).lang, lang);
  assert.equal(collectHouse(f.db, f.home).lang, 'en');
  assert.match(collectHouse(f.db, f.home).date, /^\d{4}-\d{2}-\d{2}$/);
});

test('collectHouse: a thing kept secret from somebody is never in it, not even for the one who keeps it; no id, phone or member name is', () => {
  const f = family();
  f.add('Shed', thing('Spade'));
  addItems(f.db, {
    home: f.home,
    member: f.anna.id,
    place: 'Attic, behind the blue tarp',
    items: [thing('Skateboard with a red bow')],
    secret: { from: [f.mia.id], names: ['Mia'], until: '2026-12-25' },
    now: T0,
  });
  const house = collectHouse(f.db, f.home, { now: T0 });
  assert.deepEqual(house.items.map((i) => i.name), ['Spade']);
  const text = JSON.stringify(house);
  for (const leak of ['Skateboard', 'Attic', 'blue tarp', f.home, f.anna.id, f.tom.id, f.mia.id, 'Anna', 'Tom', 'Mia', f.code, 'h-anna', 'chat_a']) {
    assert.equal(text.includes(leak), false, `the data holds ${leak}`);
  }

  // when the secret time is over, the thing is a normal one again
  const later = collectHouse(f.db, f.home, { now: Date.UTC(2026, 11, 27) });
  assert.deepEqual(later.items.map((i) => i.name).sort(), ['Skateboard with a red bow', 'Spade']);
});

test('scriptJson: nothing in it can end or break a script element', () => {
  const nasty = { a: '</script><script>alert(1)</script>', b: '<!-- x -->', c: 'line\u2028sep\u2029end', d: '$& $1 $`' };
  const json = scriptJson(nasty);
  assert.equal(json.includes('<'), false);
  assert.equal(json.includes('\u2028'), false);
  assert.equal(json.includes('\u2029'), false);
  assert.deepEqual(JSON.parse(json), nasty, 'the same data comes back');
  assert.equal(scriptJson(null), 'null');
});

test('buildHouseDocument: the data goes in place of the marker, once; a page without it or with it twice is never used', () => {
  const page = `<html><script>window.__HOUSE__ = ${HOUSE_MARKER};</script></html>`;
  const house = { title: null, lang: 'en', date: '2026-12-16', items: [{ name: 'Stove $& </script>', place: 'Garage', held_by: null, count: null }] };
  const doc = buildHouseDocument(house, { page });
  assert.equal(doc.includes(HOUSE_MARKER), false);
  assert.ok(doc.startsWith('<html><script>window.__HOUSE__ = {"title":null'));
  assert.ok(doc.endsWith(';</script></html>'));
  assert.equal(doc.split('</script>').length, 2, 'the name cannot close the script element');
  const inside = /window\.__HOUSE__ = (.*);<\/script>/s.exec(doc)[1];
  assert.deepEqual(JSON.parse(inside), house, '"$&" in a name is not turned into the marker');

  assert.throws(() => buildHouseDocument(house, { page: '<html></html>' }), /exactly once/);
  assert.throws(() => buildHouseDocument(house, { page: `${page}${page}` }), /exactly once/);
});

test('the real page (public/house-picture.html) has the marker exactly once, no network address and no em or en dash', async () => {
  const page = await readFile(new URL('../public/house-picture.html', import.meta.url), 'utf8');
  assert.equal(page.split(HOUSE_MARKER).length, 2);
  assert.equal(/\b(?:https?:)?\/\/[a-z0-9.-]+\.[a-z]{2,}/i.test(page.replace(/http:\/\/www\.w3\.org\/[\w/]+/g, '')), false, 'the page asks the network for nothing');
  assert.equal(/[\u2013\u2014]/.test(page), false);
  assert.equal(page.toLowerCase().includes(['cl', 'aude'].join('')), false);
  assert.match(page, /dataset\.ready\s*=\s*["']1["']/, 'the page says when it is drawn');
  const doc = buildHouseDocument(collectHouse(family().db, 'none', { now: T0 }));
  assert.ok(doc.includes('window.__HOUSE__ = {'));
});

test('HOUSE_SIZE is the size the chat and the page agree on, and the limits are the ones that were asked for', () => {
  assert.deepEqual({ ...HOUSE_SIZE }, { width: 1080, height: 1350 });
  assert.equal(Object.isFrozen(HOUSE_SIZE), true);
  assert.equal(HOUSE_PER_HOME_HOUR, 6);
  assert.equal(DEMO_HOUSE_PER_SESSION_HOUR, 3);
  assert.equal(DEMO_HOUSE_PER_IP_HOUR, 12);
  assert.equal(DEFAULT_HOUSE_DAILY_CAP, 200);
});

test('parseHouseDailyCap: a whole number, 0 switches it off, anything else is the default', () => {
  assert.equal(parseHouseDailyCap(undefined), 200);
  assert.equal(parseHouseDailyCap(''), 200);
  assert.equal(parseHouseDailyCap('50'), 50);
  assert.equal(parseHouseDailyCap(' 7 '), 7);
  assert.equal(parseHouseDailyCap('0'), 0);
  for (const bad of ['-1', '1.5', 'many', '1e3', '9999999']) assert.equal(parseHouseDailyCap(bad), 200, bad);
});

// ---- the maker ----

const PAGE = `<script>window.__HOUSE__ = ${HOUSE_MARKER};</script>`;
const done = (extra = {}) => ({ image: fakeJpeg(), mime: 'image/jpeg', width: 1080, height: 1350, proof: { sessionId: 'sbx_1' }, ...extra });

function maker(f, { render, configured = () => true, cap = 100, limits, clock = { t: T0 } } = {}) {
  const calls = [];
  const budget = createDailyBudget({ cap, now: () => clock.t });
  const m = createHouseMaker({
    page: PAGE,
    budget,
    configured,
    now: () => clock.t,
    limits,
    render:
      render ??
      (async (job) => {
        calls.push(job);
        return done();
      }),
  });
  return { m, calls, budget, clock };
}

test('start and run: the page with the data is drawn at the agreed size and the answer is the picture and the number of things', async () => {
  const f = family();
  f.add('Garage', thing('Camping stove'), thing('Winter tyres'));
  const { m, calls } = maker(f);
  const started = m.start(f.db, { homeId: f.home, lang: 'fr', keys: { home: f.home } });
  assert.equal(started.ok, true);
  assert.equal(started.items, 2);
  assert.equal(calls.length, 0, 'nothing is drawn before run()');
  const hooks = { onStep: () => {}, onPicture: () => {}, signal: new AbortController().signal };
  const out = await started.run(hooks);
  assert.equal(out.items, 2);
  assert.equal(out.mime, 'image/jpeg');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].width, 1080);
  assert.equal(calls[0].height, 1350);
  assert.equal(calls[0].onStep, hooks.onStep);
  assert.equal(calls[0].onPicture, hooks.onPicture);
  assert.equal(calls[0].signal, hooks.signal);
  assert.ok(calls[0].html.includes('Camping stove'));
  assert.ok(calls[0].html.includes('"lang":"fr"'));
});

test('start: an empty home and an unconfigured maker are answered before anything is counted', () => {
  const f = family();
  const empty = maker(f);
  assert.deepEqual(empty.m.start(f.db, { homeId: f.home, keys: { home: f.home } }), { ok: false, reason: 'empty' });
  assert.equal(empty.budget.used, 0);

  f.add('Garage', thing('Stove'));
  const off = maker(f, { configured: () => false });
  assert.equal(off.m.configured(), false);
  assert.deepEqual(off.m.start(f.db, { homeId: f.home, keys: { home: f.home } }), { ok: false, reason: 'not_configured' });
  assert.equal(off.budget.used, 0);
});

test('a daily cap of 0 switches the maker off: not configured, nothing is counted', () => {
  const f = family();
  f.add('Garage', thing('Stove'));
  const { m, budget } = maker(f, { cap: 0 });
  assert.equal(m.configured(), false);
  assert.deepEqual(m.start(f.db, { homeId: f.home, keys: { home: f.home } }), { ok: false, reason: 'not_configured' });
  assert.equal(budget.used, 0);
});

test('a home gets 6 pictures an hour, then the answer says which limit and when; an hour later it may ask again', () => {
  const f = family();
  f.add('Garage', thing('Stove'));
  const { m, clock } = maker(f);
  const keys = { home: f.home };
  for (let i = 0; i < HOUSE_PER_HOME_HOUR; i++) assert.equal(m.start(f.db, { homeId: f.home, keys }).ok, true, `picture ${i + 1}`);
  const seventh = m.start(f.db, { homeId: f.home, keys });
  assert.equal(seventh.ok, false);
  assert.equal(seventh.reason, 'limit');
  assert.equal(seventh.scope, 'home');
  assert.ok(seventh.retryAfterSec > 0 && seventh.retryAfterSec <= 3600);
  clock.t += HOUR + 1000;
  assert.equal(m.start(f.db, { homeId: f.home, keys }).ok, true);
});

test('the web sample: 3 pictures an hour for a session and 12 for an address, and the others are not affected', () => {
  const f = family();
  f.add('Garage', thing('Stove'));
  const limits = { session: { limit: DEMO_HOUSE_PER_SESSION_HOUR, windowMs: HOUR }, ip: { limit: DEMO_HOUSE_PER_IP_HOUR, windowMs: HOUR } };
  const { m } = maker(f, { limits });
  const go = (session, ip) => m.start(f.db, { homeId: f.home, keys: { session, ip } });
  for (let i = 0; i < 3; i++) assert.equal(go('s-one', '10.0.0.1').ok, true);
  const fourth = go('s-one', '10.0.0.1');
  assert.deepEqual([fourth.ok, fourth.reason, fourth.scope], [false, 'limit', 'session']);

  // other sessions of the same address use up the address: 3 + 9 = 12
  for (let i = 0; i < 3; i++) assert.equal(go('s-two', '10.0.0.1').ok, true);
  for (let i = 0; i < 3; i++) assert.equal(go('s-three', '10.0.0.1').ok, true);
  for (let i = 0; i < 3; i++) assert.equal(go('s-four', '10.0.0.1').ok, true);
  const over = go('s-five', '10.0.0.1');
  assert.deepEqual([over.ok, over.reason, over.scope], [false, 'limit', 'ip']);
  assert.equal(go('s-six', '10.0.0.2').ok, true, 'another address is not limited');
});

test('the daily cap of the whole app: used up means "limit" with the time left in the day', () => {
  const f = family();
  f.add('Garage', thing('Stove'));
  const { m } = maker(f, { cap: 2 });
  assert.equal(m.start(f.db, { homeId: f.home, keys: { home: f.home } }).ok, true);
  assert.equal(m.start(f.db, { homeId: f.home, keys: { home: f.home } }).ok, true);
  const third = m.start(f.db, { homeId: f.home, keys: { home: f.home } });
  assert.equal(third.ok, false);
  assert.equal(third.reason, 'limit');
  assert.equal(third.scope, 'day');
  assert.ok(third.retryAfterSec > 0);
});

test('a picture that was not made is given back: cancel, BUSY and NOT_CONFIGURED return the place and the day; a real failure and a success keep it', async () => {
  const f = family();
  f.add('Garage', thing('Stove'));
  let outcome = null;
  const { m, budget } = maker(f, {
    render: async () => {
      if (outcome) throw outcome;
      return done();
    },
  });
  const keys = { home: f.home };
  const take = () => m.start(f.db, { homeId: f.home, keys });

  const cancelled = take();
  assert.equal(budget.used, 1);
  cancelled.cancel();
  cancelled.cancel(); // twice is harmless
  assert.equal(budget.used, 0);

  for (const code of ['BUSY', 'NOT_CONFIGURED']) {
    outcome = new LuxorError(code, 'x');
    const s = take();
    await assert.rejects(s.run(), { code });
    assert.equal(budget.used, 0, `${code} is given back`);
  }
  for (const code of ['TIMEOUT', 'RENDER_FAILED', 'ABORTED']) {
    outcome = new LuxorError(code, 'x');
    const s = take();
    await assert.rejects(s.run(), { code });
  }
  assert.equal(budget.used, 3, 'a sandbox did run for these: they count');

  outcome = null;
  const ok = take();
  await ok.run();
  ok.cancel(); // too late: it was drawn
  assert.equal(budget.used, 4);
});

test('run: a page that cannot take the data is a failure before any sandbox, and the place is given back', async () => {
  const f = family();
  f.add('Garage', thing('Stove'));
  let drew = 0;
  const budget = createDailyBudget({ cap: 10, now: () => T0 });
  const m = createHouseMaker({ page: '<html>no marker</html>', budget, configured: () => true, now: () => T0, render: async () => { drew++; return done(); } });
  const s = m.start(f.db, { homeId: f.home, keys: { home: f.home } });
  await assert.rejects(s.run(), { code: 'RENDER_FAILED', step: 'input' });
  assert.equal(drew, 0);
  assert.equal(budget.used, 0);
});

test('configured follows the renderer: a missing key or snapshot is "not configured" for everybody', () => {
  const f = family();
  let on = false;
  const { m } = maker(f, { configured: () => on });
  assert.equal(m.configured(), false);
  on = true;
  assert.equal(m.configured(), true);
});

test('the files of the picture: no long dash, no brand word, no key-like value; the new variable is in .env.example, empty', async () => {
  const read = (...p) => readFile(new URL(['..', ...p].join('/'), import.meta.url), 'utf8');
  const word = new RegExp(['cl', 'aude'].join(''), 'i');
  const files = [
    ['src', 'house-picture.js'], ['src', 'house-api.js'], ['src', 'core', 'house-ask.js'], ['src', 'luxor.js'], ['src', 'agent.js'], ['src', 'group.js'], ['src', 'demo.js'], ['src', 'home-api.js'], ['src', 'server.js'],
    ['public', 'house-picture.html'], ['docs', 'LUXOR.md'], ['docs', 'ARCHITECTURE.md'], ['docs', 'DASHBOARD_API.md'], ['README.md'], ['.env.example'],
    ['test', 'luxor-picture.test.mjs'], ['test', 'house-picture.test.mjs'], ['test', 'house-chat.test.mjs'], ['test', 'house-api.test.mjs'], ['test', 'house-ask.test.mjs'], ['test', 'luxor-fake.mjs'],
  ];
  for (const file of files) {
    const text = await read(...file);
    assert.equal(/[\u2013\u2014]/.test(text), false, `${file.join('/')} has no em or en dash`);
    assert.equal(word.test(text), false, `${file.join('/')} has no brand word`);
    assert.equal(/\b(?:lx|tk)_[A-Za-z0-9]{12,}/.test(text), false, `${file.join('/')} holds no key-like value`);
  }
  assert.match(await read('.env.example'), /^LUXOR_HOUSE_DAILY_CAP=\r?$/m);
});
