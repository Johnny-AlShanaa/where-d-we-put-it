// The home map (GET /map): which room a place belongs to, where the page gets its home from, and the built page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { GIFT_SHAPES, giftMarkup } from '../web/map/gift.mjs';
import { ELSEWHERE, extraOf, extraRooms, MAX_EXTRA, placeFor, ROOMS, roomName, roomOf } from '../web/map/rooms.mjs';
import { dayAfter, readSecret, secretLine } from '../web/map/secret.mjs';
import { createHomeSource } from '../web/map/source.mjs';

test('places in the words people use hang in the right room', () => {
  const want = {
    attic: ['attic, box 2', 'the loft', 'Dachboden, Kiste 3', 'grenier'],
    bedroom: ['bedroom, nightstand', 'main bedroom', 'bed', 'Schlafzimmer', 'chambre, lit'],
    bathroom: ['bathroom cabinet', 'Bad', 'medicine cabinet', 'ba\u00F1o'],
    office: ['office, desk drawer', 'B\u00FCro, Regal', 'Schreibtisch', 'my desk'],
    living: ['living room, TV cabinet', 'bookshelf', 'Wohnzimmer', 'sal\u00F3n'],
    kitchen: ['kitchen, jar on the fridge', 'fridge', 'K\u00FChlschrank', 'K\u00FCche, Schublade', 'cocina', 'kitchen drawer 2', '\u0627\u0644\u0645\u0637\u0628\u062E, \u062F\u0631\u062C'],
    hall: ['hall closet', 'entrance', 'Flur, Kommode', 'hallway, drawer'],
    basement: ['basement, red toolbox', 'Keller, Regal 2', 'basement, laundry room', 's\u00F3tano'],
    garage: ['garage, top shelf', 'garage, box from the kitchen', 'Werkstatt'],
    car: ['car', 'car, trunk', 'glove box', 'Auto', 'coche', 'the van'],
    garden: ['garden shed', 'shed', 'Balkon', 'balcony', 'jard\u00EDn'],
  };
  for (const [room, places] of Object.entries(want)) for (const place of places) assert.equal(roomOf(place), room, place);
});

test('what no room fits is shown as elsewhere, never in a wrong room', () => {
  for (const place of ['box 7', 'cardboard box', "grandma's house", 'storage unit 12', 'the room', 'vanity', 'carpet roll', '', null, undefined]) assert.equal(roomOf(place), ELSEWHERE.id, String(place));
  assert.equal(roomName('living'), 'Living room');
  assert.equal(roomName('elsewhere'), 'Elsewhere');
  assert.equal(roomName('nothing'), 'Elsewhere');
  assert.equal(new Set(ROOMS.map((r) => r.id)).size, ROOMS.length);
});

test('a room the house does not have gets its own, the same one however it is written', () => {
  const want = {
    'x:kids': ["kids' room, toy box", "the children's room", 'Kinderzimmer, Regal', 'nursery', 'playroom', '\u063A\u0631\u0641\u0629 \u0627\u0644\u0627\u0637\u0641\u0627\u0644'],
    'x:guest': ['guest room', 'G\u00E4stezimmer', 'guest bedroom, closet', "chambre d'amis"],
    'x:2 kitchen': ['second kitchen, drawer', 'the 2nd kitchen', 'zweite K\u00FCche', 'kitchen 2'],
    'x:guest bathroom': ['guest bathroom', 'G\u00E4stebad'],
    'x:up bathroom': ['upstairs bathroom', 'Badezimmer oben'],
    'x:mia bedroom': ["Mia's room", "Mia's bedroom, wardrobe", 'Mias Zimmer', 'cuarto de Mia'],
    'x:dining': ['dining room', 'Esszimmer', 'comedor'],
    'x:hobby room': ['hobby room', 'the hobby room, shelf'],
  };
  for (const [id, places] of Object.entries(want)) for (const place of places) assert.equal(roomOf(place), id, place);
  const kind = (place) => extraOf(place)?.kind ?? null;
  assert.deepEqual(['second kitchen', "Mia's room", 'gym', 'laundry room', 'storage room', 'library'].map(kind), ['kitchen', 'bedroom', 'gym', 'laundry', 'storage', 'room']);
  // a piece of furniture, the first one of two, and what is outside of the house stay where they were
  assert.deepEqual(['small desk', 'kitchen drawer 2', "Tom's desk", 'main bedroom', 'living room', 'second garage', 'hall closet', 'box 7', ''].map(kind), Array(9).fill(null));
});

test('the house grows by the rooms its things are in: old ones keep their spot, at most six, named as written', () => {
  const at = (...places) => places.map((place) => ({ place }));
  const one = extraRooms(at('kitchen', "the kids' room, toy box", "children's room"));
  assert.deepEqual(one.map((r) => [r.id, r.name]), [['x:kids', "Kids' room"]]);
  const two = extraRooms(at('gym', "Mia's room", 'guest room', "kids' room"), one);
  assert.deepEqual(two.map((r) => r.name), ["Kids' room", 'Guest room', 'Gym', "Mia's room"]);
  assert.deepEqual(extraRooms(at('gym', 'attic'), two).map((r) => r.name), two.map((r) => r.name), 'a room stays when its last thing is carried out');
  const full = extraRooms(at('gym', 'library', 'dining room', 'laundry room', 'storage room'), two);
  assert.deepEqual(full.map((r) => r.name), ["Kids' room", 'Gym', 'Dining room', 'Laundry room', 'Library', 'Storage room'], 'and an empty one makes way when there is no space');
  const many = extraRooms(at('gym', 'library', 'dining room', 'guest room', 'laundry room', 'storage room', 'hobby room', "Mia's room"));
  assert.equal(many.length, MAX_EXTRA);
  assert.deepEqual(extraRooms([]), []);
});

test('a room button moves a thing to a place that is shown in the same room', () => {
  for (const { id, name } of ROOMS) assert.equal(roomOf(name), id, name);
});

test('a thing dropped on a room gets the word this home uses for it, never a piece of furniture', () => {
  assert.equal(placeFor('basement', []), 'basement');
  assert.equal(placeFor('living', ['garage']), 'living room');
  assert.equal(placeFor('basement', ['Keller, Regal 2', 'Keller, Kiste 1', 'basement, red toolbox']), 'Keller');
  assert.equal(placeFor('kitchen', ['fridge', 'fridge, door', 'pantry', 'K\u00FChlschrank']), 'kitchen');
  assert.equal(placeFor('office', ['desk drawer', 'Schreibtisch']), 'office');
  assert.equal(placeFor('garage', ['garage 2, top shelf', 'the old garage behind the house']), 'garage');
  assert.equal(placeFor('x:kids', ['garage', "kids' room, toy box"]), "kids' room");
  const grown = extraRooms([{ place: "kids' room" }, { place: "Mia's room" }]);
  for (const { id } of grown) assert.equal(roomOf(placeFor(id, ['garage'], grown)), id, 'an extra room with nothing in it any more');
  assert.equal(placeFor('x:mia bedroom', [], grown), "Mia's room");
  const turned = extraRooms([{ place: 'kitchen, second' }]);
  assert.deepEqual(turned.map((r) => [r.id, r.name]), [['x:2 kitchen', 'Second kitchen']]);
  assert.equal(placeFor('x:2 kitchen', ['kitchen, second', 'kitchen, fridge'], turned), 'second kitchen');
  assert.equal(placeFor('x:2 kitchen', ['second kitchen, drawer', 'kitchen']), 'second kitchen');
  const home = ['attic, box 2', 'Dachboden, Kiste 3', 'hall closet', "Mia's bedroom, wardrobe", 'car, trunk', 'garden shed', null, undefined, ''];
  for (const { id } of ROOMS) assert.equal(roomOf(placeFor(id, home)), id, id);
});

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
function source(answers, opts = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push([init.method ?? 'GET', url, init.headers['X-Demo-Session'] ?? '', init.body ? JSON.parse(init.body) : null]);
    return answers.shift();
  };
  return { calls, home: createHomeSource({ fetch, session: () => 's1234567', ...opts }) };
}
const DRILL = { id: 'i1', name: 'Drill', place: 'garage', held_by: null, tags: ['tool'], added_by: 'Sam' };

test('a logged in owner sees the real home; only what the map needs is kept', async () => {
  const { calls, home } = source([json(200, { items: [DRILL] }), json(200, {}), json(409, { error: 'place_changed', place: 'car' }), json(404, {}), json(500, {})]);
  assert.deepEqual(await home.load(), { items: [{ id: 'i1', name: 'Drill', place: 'garage', held_by: null }] });
  assert.equal(home.mode, 'home');
  assert.deepEqual(await home.move('i1', 'attic', 'garage'), { ok: true });
  assert.deepEqual(await home.move('i1', 'attic', 'garage'), { conflict: 'car' });
  assert.deepEqual(await home.move('i 1', 'attic'), { gone: true });
  await assert.rejects(home.move('i1', 'attic'), /move 500/);
  assert.deepEqual(calls.slice(0, 4), [
    ['GET', '/api/home', '', null],
    ['PATCH', '/api/home/items/i1', '', { place: 'attic', from: 'garage' }],
    ['PATCH', '/api/home/items/i1', '', { place: 'attic', from: 'garage' }],
    ['PATCH', '/api/home/items/i%201', '', { place: 'attic' }],
  ]);
});

test('without a login the map shows the sample home and stays with it', async () => {
  const { calls, home } = source([json(401, {}), json(200, { items: [] }), json(200, { items: [DRILL] }), json(200, { undone: true }), json(409, { error: 'nothing_to_undo' })]);
  assert.deepEqual(await home.load(), { items: [] });
  assert.equal(home.mode, 'demo');
  await home.load();
  assert.deepEqual(await home.undo(), { ok: true });
  assert.deepEqual(await home.undo(), { ok: false });
  assert.deepEqual(calls.map((c) => c.slice(0, 3)), [
    ['GET', '/api/home', ''],
    ['GET', '/api/demo/home', 's1234567'],
    ['GET', '/api/demo/home', 's1234567'],
    ['POST', '/api/demo/home/undo', 's1234567'],
    ['POST', '/api/demo/home/undo', 's1234567'],
  ]);
});

test('?demo=1 is the sample home even for a logged in owner; a text goes to the same sample home', async () => {
  const { calls, home } = source([json(200, { items: [] }), json(200, { reply: 'Got it.' }), json(429, {}), json(503, {})], { search: '?demo=1' });
  assert.equal(home.mode, 'demo');
  await home.load();
  assert.deepEqual(await home.say('the drill is in the car now'), { reply: 'Got it.' });
  assert.match((await home.say('x')).reply, /try again in a few minutes/);
  await assert.rejects(home.say('x'), /say 503/);
  assert.deepEqual(calls[1], ['POST', '/api/brain', '', { text: 'the drill is in the car now', session: 's1234567' }]);
});

test('a secret thing says who cannot see it and from which day they can, in one calm line', () => {
  const line = (from, until, mine = true) => secretLine({ from, until, mine });
  // until is the last secret day: the thing opens the day after, a month name and no year
  assert.equal(line(['Mia'], '2026-12-25'), "Mia can't see this before December 26.");
  assert.equal(line(['Mia', 'Leo'], '2026-12-25'), "Mia and Leo can't see this before December 26.");
  assert.equal(line(['Mia', 'Leo', 'Sam'], '2026-12-25'), "Mia, Leo and Sam can't see this before December 26.");
  assert.equal(line([], '2026-12-25'), 'Only you can see this before December 26.');
  assert.equal(line(['Mia'], null, true), "Mia can't see this until you say so.");
  assert.equal(line(['Mia'], null, false), "Mia can't see this until it is told.");
  assert.equal(line([], null, true), 'Only you can see this until you say so.');
  assert.equal(line([], null, false), 'Only you can see this until it is told.');
  assert.equal(line(['Mia'], '2026-12-25', false), "Mia can't see this before December 26.", 'a date reads the same for everybody who may see it');
  // no secret, no line
  for (const none of [null, undefined, false, 0, '', 'yes', true]) assert.equal(secretLine(none), '', String(none));
  // a date that is no day is never turned into another one
  assert.equal(line(['Mia'], '2026-02-30'), "Mia can't see this yet.");
  assert.equal(line([], 'soon'), 'Only you can see this for now.');
  assert.equal(line(['Mia'], '2026-12-25T00:00:00Z'), "Mia can't see this yet.");
});

test('the day after is counted on the date alone: month ends, the year end, leap days', () => {
  const want = {
    '2026-12-25': 'December 26', '2026-12-31': 'January 1', '2026-01-31': 'February 1', '2026-02-28': 'March 1', '2026-04-30': 'May 1',
    '2028-02-28': 'February 29', '2028-02-29': 'March 1', '2100-02-28': 'March 1', '2026-09-09': 'September 10', '2026-07-31': 'August 1',
  };
  for (const [until, open] of Object.entries(want)) assert.equal(dayAfter(until), open, until);
  for (const bad of ['2026-02-29', '2026-13-01', '2026-00-10', '2026-12-32', '2026-12-00', '26-12-25', '2026-1-5', '', null, undefined, 20261225]) assert.equal(dayAfter(bad), null, String(bad));
});

test('no time zone moves the day: the same words from Auckland to Honolulu, also over the nights the clocks change', () => {
  const days = ['2026-12-25', '2026-03-28', '2026-03-07', '2026-10-24', '2026-10-31', '2026-12-31', '2028-02-28'];
  const code = `import { dayAfter } from './web/map/secret.mjs'; console.log(JSON.stringify(${JSON.stringify(days)}.map(dayAfter)));`;
  const results = ['UTC', 'Pacific/Auckland', 'Pacific/Kiritimati', 'Pacific/Honolulu', 'America/Los_Angeles', 'Europe/Berlin', 'Asia/Kolkata'].map((TZ) => {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', code], { cwd: new URL('..', import.meta.url), env: { ...process.env, TZ }, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  });
  assert.equal(results[0], JSON.stringify(['December 26', 'March 29', 'March 8', 'October 25', 'November 1', 'January 1', 'February 29']));
  assert.equal(new Set(results).size, 1, results.join(' | '));
});

test('what the page keeps of a secret is exactly who, until and mine', () => {
  assert.equal(readSecret(null), null);
  assert.equal(readSecret(undefined), null);
  assert.equal(readSecret('x'), null);
  assert.equal(readSecret(true), null);
  assert.deepEqual(readSecret({ from: ['Mia', ' Leo ', '', 7, null], until: '2026-12-25', mine: true, extra: 'x' }), { from: ['Mia', 'Leo'], until: '2026-12-25', mine: true });
  assert.deepEqual(readSecret({ from: [], until: null, mine: false }), { from: [], until: null, mine: false });
  assert.deepEqual(readSecret({}), { from: [], until: null, mine: false });
  assert.deepEqual(readSecret({ from: 'Mia', until: 5, mine: 'yes' }), { from: [], until: null, mine: false }, 'a wrong shape never claims more than it is');
});

test('a secret thing keeps its secret on the way to the map, and the others get no field', async () => {
  const gift = { id: 'i2', name: 'Present for Mia', place: 'attic', held_by: null, tags: [], secret: { from: ['Mia'], until: '2026-12-25', mine: true, note: 'x' } };
  const all = { id: 'i3', name: 'Ring', place: 'office', held_by: 'Sam', secret: { from: [], until: null, mine: true } };
  const { home } = source([json(200, { items: [DRILL, { ...DRILL, id: 'i4', secret: null }, gift, all] })]);
  assert.deepEqual(await home.load(), {
    items: [
      { id: 'i1', name: 'Drill', place: 'garage', held_by: null },
      { id: 'i4', name: 'Drill', place: 'garage', held_by: null },
      { id: 'i2', name: 'Present for Mia', place: 'attic', held_by: null, secret: { from: ['Mia'], until: '2026-12-25', mine: true } },
      { id: 'i3', name: 'Ring', place: 'office', held_by: 'Sam', secret: { from: [], until: null, mine: true } },
    ],
  });
});

test('the small present is one drawing of four shapes in the palette of the page, with nothing from outside', () => {
  assert.equal(GIFT_SHAPES.length, 4);
  const markup = giftMarkup();
  assert.match(markup, /^<svg class="gift" viewBox="0 0 16 16" aria-hidden="true" focusable="false">(<path class="g-(?:bow|box|rib)" d="[^"<>]+"\/>){4}<\/svg>$/);
  assert.ok(!/https?:|<script|\bon\w+=/i.test(markup));
  const css = readFileSync(new URL('../web/map/App.css', import.meta.url), 'utf8');
  for (const rule of ['.gift', '.g-box', '.g-rib', '.g-bow', '.name-row', '.secret-line']) assert.ok(css.includes(`${rule} {`), rule);
});

test('the dashboard (public/home.html) says it in the same words and draws the same present', async () => {
  const html = await readFile(new URL('../public/home.html', import.meta.url), 'utf8');
  const block = /\/\/ secret-line:start[^\n]*\n([\s\S]*?)\/\/ secret-line:end/.exec(html)?.[1];
  assert.ok(block, 'the page has its marked block');
  const page = vm.runInNewContext(`${block}; ({ secretLine, dayAfter })`);
  const cases = [
    { from: ['Mia'], until: '2026-12-25', mine: true }, { from: ['Mia', 'Leo'], until: '2026-12-31', mine: true }, { from: ['Mia', 'Leo', 'Sam', 'Oma'], until: '2028-02-28', mine: false },
    { from: [], until: '2026-12-25', mine: true }, { from: ['Mia'], until: null, mine: true }, { from: ['Mia'], until: null, mine: false }, { from: [], until: null, mine: true },
    { from: [], until: null, mine: false }, { from: ['Mia'], until: '2026-02-30', mine: true }, { from: [], until: 'soon', mine: true }, { from: ['Mia', ' ', 3], until: '2026-12-25' },
    { from: 'Mia' }, {}, null, undefined, false, 'x', true,
  ];
  for (const c of cases) assert.equal(page.secretLine(c), secretLine(c), JSON.stringify(c));
  for (const d of ['2026-12-25', '2026-12-31', '2028-02-29', '2100-02-28', '2026-02-29', '', null, undefined, 20261225]) assert.equal(page.dayAfter(d), dayAfter(d), String(d));
  assert.match(html, /secret && h\('p', \{ class: 'meta held secret' \}, svg\('gift', 'gift'\)/, 'the line sits with the other facts of the card');
  // the same drawing as the map: every shape of it is in the page's symbol
  const symbol = /<symbol id="gift" viewBox="0 0 16 16">([\s\S]*?)<\/symbol>/.exec(html)?.[1] ?? '';
  assert.equal(symbol, GIFT_SHAPES.map(([cls, d]) => `<path class="${cls}" d="${d}"/>`).join(''));
});

test('public/map.html is the built page: one file, nothing from outside, in step with web/map/', async (t) => {
  const html = (await readFile(new URL('../public/map.html', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  assert.ok(!/<script[^>]+src=|<link[^>]+stylesheet|@import|https?:\/\/(?!where-d-we-put-it-production|www\.w3\.org)/.test(html), 'nothing is loaded from another site');
  let build;
  try {
    build = await import('../scripts/build-pages.mjs');
  } catch (err) {
    if (err.code === 'ERR_MODULE_NOT_FOUND') return t.skip('esbuild is not installed (npm install --omit=dev)');
    throw err;
  }
  assert.ok((await build.buildPage('map')) === html, 'out of date: run npm run build:pages');
});
