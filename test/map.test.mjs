// The home map (GET /map): which room a place belongs to, where the page gets its home from, and the built page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ELSEWHERE, extraOf, extraRooms, MAX_EXTRA, placeFor, ROOMS, roomName, roomOf } from '../web/map/rooms.mjs';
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
