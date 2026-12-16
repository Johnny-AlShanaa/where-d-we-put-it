// The moving-day routes (GET /move, POST /move/boxes, PATCH and DELETE /move/boxes/:id, DELETE /move) under /api/home (the
// owner's dashboard) and /api/demo/home (the sample home): auth, request rules, honest errors, and two people on one box.
// Real HTTP on a local port: no network, no keys.
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { createDemoGuard } from '../src/demo-guard.js';
import { createDemoSandbox } from '../src/demo.js';
import { createDemoHomeApi, createHomeApi } from '../src/home-api.js';
import { MAX_BOXES, hasMove } from '../src/core/move.js';
import { fakeBrain, joinWithApproval, makeWorld } from './helpers.mjs';

const A = '+10000000001';
const B = '+10000000002';
const text = (reply) => reply.parts[0].value;
const S1 = 'session-aaaa1111';
const S2 = 'session-bbbb2222';

async function serve(t, handle) {
  const server = http.createServer((req, res) => {
    handle(req, res, new URL(req.url, 'http://localhost')).then((answered) => {
      if (!answered) {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  return async function call(method, pathname, { body, cookie, headers = {}, contentType } = {}) {
    const h = { ...headers };
    if (cookie) h.Cookie = cookie;
    const init = { method, headers: h };
    if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
    if (method !== 'GET' && contentType !== false) h['Content-Type'] = contentType ?? 'application/json';
    const res = await fetch(`${base}${pathname}`, init);
    const raw = await res.text();
    let json = null;
    try {
      json = JSON.parse(raw);
    } catch {
      // not JSON
    }
    return { status: res.status, json, headers: res.headers, raw };
  };
}

async function setupReal(t) {
  const w = await makeWorld();
  t.after(() => w.cleanup());
  const api = createHomeApi({ db: w.db, send: async () => {}, now: () => w.clock.t, dataDir: w.dataDir, log: () => {} });
  const call = await serve(t, api.handle);
  w.deps.publicUrl = 'https://home.example';
  await w.send(A, 'START');
  const link = await w.send(A, 'dashboard');
  const token = /#t=([A-Za-z0-9_-]{43})$/.exec(text(link))[1];
  const session = await call('POST', '/api/home/session', { body: { token } });
  const cookie = `home_session=${/home_session=([^;]+)/.exec(session.headers.get('set-cookie'))[1]}`;
  return { w, call, cookie };
}

async function setupDemo(t, { enabled = true } = {}) {
  const clock = { t: 1_800_000_000_000 };
  const sandbox = createDemoSandbox({ brain: fakeBrain(), now: () => clock.t });
  const api = createDemoHomeApi({ sandbox, guard: createDemoGuard({ perIp: 1000, perSession: 1000, daily: 10_000, now: () => clock.t }), enabled: () => enabled, log: () => {} });
  const call = await serve(t, api.handle);
  const as = (session) => ({ headers: { 'x-demo-session': session } });
  return { clock, call, as, sandbox };
}

const R = '/api/home';
const D = '/api/demo/home';

test('move routes need the owner session; a wrong method is 405 and a strange id is 404', async (t) => {
  const s = await setupReal(t);
  for (const [method, path] of [['GET', '/move'], ['POST', '/move/boxes'], ['PATCH', '/move/boxes/x'], ['DELETE', '/move/boxes/x'], ['DELETE', '/move']]) {
    assert.equal((await s.call(method, `${R}${path}`, method === 'GET' ? {} : { body: {} })).status, 401, `${method} ${path}`);
  }
  assert.equal((await s.call('PUT', `${R}/move`, { cookie: s.cookie, body: {} })).status, 405);
  assert.equal((await s.call('GET', `${R}/move/boxes`, { cookie: s.cookie })).status, 405);
  assert.equal((await s.call('POST', `${R}/move`, { cookie: s.cookie, body: {} })).status, 405);
  assert.equal((await s.call('PATCH', `${R}/move/boxes/not-a-uuid`, { cookie: s.cookie, body: { version: 1, state: 'packed' } })).status, 404);
  assert.equal((await s.call('DELETE', `${R}/move/boxes/not-a-uuid`, { cookie: s.cookie, body: { version: 1 } })).status, 404);
  const none = await s.call('PATCH', `${R}/move/boxes/00000000-0000-4000-8000-000000000000`, { cookie: s.cookie, body: { version: 1, state: 'packed' } });
  assert.equal(none.status, 404);
  assert.deepEqual(none.json, { error: 'not_found' });
});

test('every change is a JSON request: other content types are 415, bad JSON is 400, a huge body is 413', async (t) => {
  const s = await setupReal(t);
  const opts = (extra) => ({ cookie: s.cookie, body: { room: 'Kitchen' }, ...extra });
  assert.equal((await s.call('POST', `${R}/move/boxes`, opts({ contentType: 'text/plain' }))).status, 415);
  assert.equal((await s.call('POST', `${R}/move/boxes`, opts({ contentType: false }))).status, 415);
  assert.equal((await s.call('DELETE', `${R}/move`, { cookie: s.cookie, contentType: 'text/plain', body: '{}' })).status, 415);
  assert.equal((await s.call('POST', `${R}/move/boxes`, opts({ body: '{"room": ' }))).status, 400);
  assert.equal((await s.call('POST', `${R}/move/boxes`, opts({ body: { room: 'Kitchen', things: ['x'.repeat(100_000)] } }))).status, 413);
  assert.equal(hasMove(s.w.db, s.w.db.prepare('SELECT id FROM homes').get().id), false, 'nothing was saved by any of those');
});

test('a whole move over HTTP: add, step by step to unpacked, take things back, end the move', async (t) => {
  const s = await setupReal(t);
  const empty = await s.call('GET', `${R}/move`, { cookie: s.cookie });
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.json, { boxes: [], found: [] });

  const added = await s.call('POST', `${R}/move/boxes`, { cookie: s.cookie, body: { room: 'Kitchen', fragile: true, things: ['plates', 'glasses'] } });
  assert.equal(added.status, 201);
  const box = added.json.box;
  assert.equal(box.name, 'Box 1');
  assert.equal(box.state, 'planned');
  assert.equal(box.version, 1);
  assert.deepEqual(box.things.map((x) => x.name), ['plates', 'glasses']);

  const send = async (b, patch) => (await s.call('PATCH', `${R}/move/boxes/${box.id}`, { cookie: s.cookie, body: { version: b.version, ...patch } }));
  const packed = await send(box, { state: 'packed' });
  assert.equal(packed.status, 200);
  assert.equal(packed.json.box.state, 'packed');
  assert.equal(packed.json.box.version, 2);

  // the things sit in the box's place while it is here, and in the room after it is unpacked
  const arrived = await send(packed.json.box, { state: 'arrived' });
  assert.equal(arrived.json.box.version, 3);
  assert.deepEqual(arrived.json.box.things.map((x) => x.name), ['plates', 'glasses']);
  const places = s.w.db.prepare('SELECT name, place FROM items WHERE deleted_at IS NULL').all().map((r) => `${r.name}: ${r.place}`);
  assert.ok(places.includes('plates: Kitchen, Box 1'), places.join(' | '));

  const unpacked = await send(arrived.json.box, { state: 'unpacked' });
  assert.equal(unpacked.json.box.state, 'unpacked');
  const after = s.w.db.prepare('SELECT name, place FROM items WHERE deleted_at IS NULL').all().map((r) => `${r.name}: ${r.place}`);
  assert.ok(after.includes('plates: Kitchen'), after.join(' | '));

  const read = await s.call('GET', `${R}/move`, { cookie: s.cookie });
  assert.equal(read.json.boxes.length, 1);
  assert.equal(read.json.boxes[0].version, 4);

  const done = await s.call('DELETE', `${R}/move`, { cookie: s.cookie, body: {} });
  assert.deepEqual(done.json, { ok: true });
  assert.deepEqual((await s.call('GET', `${R}/move`, { cookie: s.cookie })).json.boxes, []);
  const kept = s.w.db.prepare('SELECT name, place FROM items WHERE deleted_at IS NULL').all().map((r) => `${r.name}: ${r.place}`);
  assert.ok(kept.includes('plates: Kitchen'), 'the things keep the places they have');
});

test('bad requests are told apart: a taken name and a full move are 409, the rest is 400 with the reason', async (t) => {
  const s = await setupReal(t);
  const post = (body) => s.call('POST', `${R}/move/boxes`, { cookie: s.cookie, body });
  assert.equal((await post({})).json.error, 'invalid_room');
  assert.equal((await post({ room: '   ' })).status, 400);
  assert.equal((await post({ room: 'Kitchen', name: '' })).json.error, 'invalid_name');
  assert.equal((await post({ room: 'Kitchen', things: 'plates' })).json.error, 'invalid_things');
  assert.equal((await post({ room: 'Kitchen', fragile: 'yes' })).json.error, 'invalid_body');
  const first = await post({ room: 'Kitchen', name: 'Fine china' });
  assert.equal(first.status, 201);
  const again = await post({ room: 'Kitchen', name: ' fine   CHINA ' });
  assert.equal(again.status, 409);
  assert.deepEqual(again.json, { error: 'name_taken' });
  const id = first.json.box.id;
  const patch = (body) => s.call('PATCH', `${R}/move/boxes/${id}`, { cookie: s.cookie, body });
  assert.equal((await patch({ state: 'packed' })).json.error, 'invalid_body', 'a version is needed');
  assert.equal((await patch({ version: '1', state: 'packed' })).status, 400);
  assert.equal((await patch({ version: 1, state: 'shipped' })).status, 400);
  assert.equal((await patch({ version: 1, room: '' })).json.error, 'invalid_room');
  assert.equal((await patch({ version: 1, add: 'plates' })).json.error, 'invalid_things');
  const jump = await patch({ version: 1, state: 'arrived' });
  assert.equal(jump.status, 409);
  assert.equal(jump.json.error, 'not_allowed');
  assert.equal(jump.json.box.state, 'planned', 'the box as it is comes back');
  assert.equal(jump.json.box.version, 1, 'and nothing was changed');
  // a room that is too long is cut to 60 characters, like every name here
  const long = await post({ room: 'x'.repeat(200) });
  assert.equal(long.status, 201);
  assert.equal(long.json.box.room.length, 60);
  // fill the move up: the next box is 409 too_many
  for (let i = 2; i < MAX_BOXES; i++) assert.equal((await post({ room: 'Hall' })).status, 201, `box ${i + 1}`);
  const full = await post({ room: 'Hall' });
  assert.equal(full.status, 409);
  assert.deepEqual(full.json, { error: 'too_many' });
});

test('two people on one box: the second one with an old version gets 409 changed and the box as it is now', async (t) => {
  const s = await setupReal(t);
  await joinWithApproval(s.w, A, B);
  const added = await s.call('POST', `${R}/move/boxes`, { cookie: s.cookie, body: { room: 'Bedroom', things: ['bedding'] } });
  const box = added.json.box;
  // the page of the owner shows version 1; the other person texts "box 1 packed" first
  const chat = await s.w.send(B, 'box 1 packed');
  assert.match(text(chat), /Box 1/);
  const stale = await s.call('PATCH', `${R}/move/boxes/${box.id}`, { cookie: s.cookie, body: { version: box.version, state: 'packed' } });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'changed');
  assert.equal(stale.json.box.state, 'packed');
  assert.equal(stale.json.box.version, 2);
  // the page shows it, takes the new version and goes on
  const next = await s.call('PATCH', `${R}/move/boxes/${box.id}`, { cookie: s.cookie, body: { version: stale.json.box.version, state: 'arrived' } });
  assert.equal(next.status, 200);
  assert.equal(next.json.box.state, 'arrived');
  // an old version cannot remove a box either
  const old = await s.call('DELETE', `${R}/move/boxes/${box.id}`, { cookie: s.cookie, body: { version: 1 } });
  assert.equal(old.status, 409);
  assert.equal(old.json.error, 'changed');
  // and a box that already arrived is not removable even with the right version
  const arrivedNow = next.json.box;
  const no = await s.call('DELETE', `${R}/move/boxes/${box.id}`, { cookie: s.cookie, body: { version: arrivedNow.version } });
  assert.equal(no.status, 409);
  assert.equal(no.json.error, 'not_allowed');
  assert.equal(no.json.box.state, 'arrived');
});

test('a box that is planned or packed can be removed, and its things stay where they are', async (t) => {
  const s = await setupReal(t);
  const added = await s.call('POST', `${R}/move/boxes`, { cookie: s.cookie, body: { room: 'Garage', things: ['bike pump'] } });
  const box = added.json.box;
  const gone = await s.call('DELETE', `${R}/move/boxes/${box.id}`, { cookie: s.cookie, body: { version: box.version } });
  assert.deepEqual(gone.json, { ok: true });
  assert.equal((await s.call('DELETE', `${R}/move/boxes/${box.id}`, { cookie: s.cookie, body: { version: 1 } })).status, 404);
  const kept = s.w.db.prepare('SELECT name, place FROM items WHERE deleted_at IS NULL').all().map((r) => `${r.name}: ${r.place}`);
  assert.deepEqual(kept, ['bike pump: Box 1']);
  assert.equal((await s.call('DELETE', `${R}/move/boxes/${box.id}`, { cookie: s.cookie, body: {} })).status, 400, 'a version is needed');
});

// ---- the sample home ----

test('demo: a session id is needed, DEMO_API must be on, and the first read makes the sample move of eight boxes', async (t) => {
  const off = await setupDemo(t, { enabled: false });
  assert.equal((await off.call('GET', `${D}/move`, off.as(S1))).status, 404);
  const d = await setupDemo(t);
  assert.equal((await d.call('GET', `${D}/move`)).status, 400);
  const res = await d.call('GET', `${D}/move`, d.as(S1));
  assert.equal(res.status, 200);
  assert.equal(res.json.boxes.length, 8);
  // natural order; the sample home already keeps things in "attic, box 2", so the sample "Box 2" is "Box 9"
  assert.deepEqual(res.json.boxes.map((b) => [b.name, b.state]), [['Box 1', 'arrived'], ['Box 3', 'packed'], ['Box 4', 'arrived'], ['Box 5', 'packed'], ['Box 6', 'unpacked'], ['Box 7', 'packed'], ['Box 8', 'planned'], ['Box 9', 'arrived']]);
  assert.ok(res.json.found.some((b) => b.name === 'Box 2'), 'the box that was already saved is offered, not taken');
});

test('demo: the sample move is made once, by the page, and each session has its own', async (t) => {
  const d = await setupDemo(t);
  const snapshot = await d.call('GET', D, d.as(S1));
  assert.equal(snapshot.status, 200);
  const home = d.sandbox.homeFor(S1);
  assert.equal(hasMove(d.sandbox.db, home.homeId), false, 'reading the home does not start a move');
  const first = await d.call('GET', `${D}/move`, d.as(S1));
  assert.equal(first.json.boxes.length, 8);
  assert.equal(hasMove(d.sandbox.db, home.homeId), true);
  const ids = first.json.boxes.map((b) => b.id);
  const second = await d.call('GET', `${D}/move`, d.as(S1));
  assert.deepEqual(second.json.boxes.map((b) => b.id), ids, 'the second read is the same move');
  // another visitor is another home with a move of its own
  const other = await d.call('GET', `${D}/move`, d.as(S2));
  assert.equal(other.json.boxes.length, 8);
  assert.notEqual(other.json.boxes[0].id, ids[0]);
  // the move ends: it does not come back by itself
  assert.deepEqual((await d.call('DELETE', `${D}/move`, { ...d.as(S1), body: {} })).json, { ok: true });
  assert.deepEqual((await d.call('GET', `${D}/move`, d.as(S1))).json.boxes, []);
  assert.equal((await d.call('GET', `${D}/move`, d.as(S2))).json.boxes.length, 8, 'the other visitor still has theirs');
});

test('demo: a reset brings the sample home back, and with it a fresh sample move on the next read', async (t) => {
  const d = await setupDemo(t);
  const first = await d.call('GET', `${D}/move`, d.as(S1));
  const box = first.json.boxes.find((b) => b.state === 'planned');
  assert.equal((await d.call('PATCH', `${D}/move/boxes/${box.id}`, { ...d.as(S1), body: { version: box.version, state: 'packed' } })).status, 200);
  assert.equal((await d.call('POST', `${D}/reset`, { ...d.as(S1), body: {} })).status, 200);
  const again = await d.call('GET', `${D}/move`, d.as(S1));
  assert.equal(again.json.boxes.length, 8);
  assert.equal(again.json.boxes.find((b) => b.name === box.name).state, 'planned', 'a fresh sample, not the one that was changed');
});

test('demo: two page versions of one box: the old one gets 409 changed, another visitor cannot reach the box at all', async (t) => {
  const d = await setupDemo(t);
  const read = await d.call('GET', `${D}/move`, d.as(S1));
  const three = read.json.boxes.find((b) => b.name === 'Box 3');
  assert.equal(three.state, 'packed');
  const patch = (b, body, session = S1) => d.call('PATCH', `${D}/move/boxes/${b.id}`, { ...d.as(session), body: { version: b.version, ...body } });
  // visitor one marks it arrived; the same page, still holding the old version, tries to change the room
  const arrived = await patch(three, { state: 'arrived' });
  assert.equal(arrived.status, 200);
  const stale = await patch(three, { room: 'Office' });
  assert.equal(stale.status, 409);
  assert.equal(stale.json.error, 'changed');
  assert.equal(stale.json.box.state, 'arrived');
  assert.equal(stale.json.box.room, 'Bedroom');
  const moved = await patch(stale.json.box, { room: 'Office' });
  assert.equal(moved.status, 200);
  assert.equal(moved.json.box.room, 'Office');
  // another session cannot reach this box at all: its own home has none of these ids
  assert.equal((await patch(three, { state: 'packed' }, S2)).status, 404);
  // add a box on the page, then fill it, then take it out
  const added = await d.call('POST', `${D}/move/boxes`, { ...d.as(S1), body: { room: 'Hall', things: ['umbrella'] } });
  assert.equal(added.status, 201);
  assert.equal(added.json.box.name, 'Box 10');
  const removed = await d.call('DELETE', `${D}/move/boxes/${added.json.box.id}`, { ...d.as(S1), body: { version: added.json.box.version } });
  assert.deepEqual(removed.json, { ok: true });
  assert.equal((await d.call('GET', `${D}/move`, d.as(S1))).json.boxes.length, 8);
});

test('demo: the sample move is the same shape as a real one: boxes know who changed them and when', async (t) => {
  const d = await setupDemo(t);
  const { boxes } = (await d.call('GET', `${D}/move`, d.as(S1))).json;
  for (const b of boxes) {
    assert.match(b.id, /^[0-9a-f-]{36}$/);
    assert.ok(Number.isInteger(b.version) && b.version >= 1);
    assert.ok(typeof b.by === 'string' && b.by.length > 0, `${b.name} has a name behind its last change`);
    assert.ok(b.at <= d.clock.t, 'nothing happened in the future');
  }
  assert.ok(new Set(boxes.map((b) => b.by)).size >= 2, 'two people made this move');
});
