// The moving-day page (GET /move): where it gets its boxes, the sample move it opens with, and the built page itself.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { addItems } from '../src/core/items.js';
import { addBox, hasMove, listMove } from '../src/core/move.js';
import { createDemoSandbox } from '../src/demo.js';
import { seedSampleMove } from '../src/demo-move.js';
import { createHomeFor } from '../src/core/homes.js';
import { openDb } from '../src/store.js';
import { createMoveSource } from '../web/move/source.mjs';
import { fakeBrain } from './helpers.mjs';

const json = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
function source(answers, opts = {}) {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push([init.method ?? 'GET', url, init.headers['X-Demo-Session'] ?? '', init.body ? JSON.parse(init.body) : null]);
    return answers.shift();
  };
  return { calls, move: createMoveSource({ fetch, session: () => 's1234567', ...opts }) };
}
const BOX = { id: 'b1', name: 'Box 1', room: 'Kitchen', state: 'planned', fragile: false, things: [], version: 1, by: 'Sam', at: 1 };

// ---- the page's data source ----

test('a logged in owner works on the real home: every call goes to /api/home, JSON only where something is sent', async () => {
  const { calls, move } = source([json(200, { boxes: [BOX], found: [{ name: 'Box 2', place: 'attic, box 2', things: 2 }], extra: 1 }), json(201, { box: BOX }), json(200, { box: { ...BOX, version: 2 } }), json(200, { ok: true }), json(200, { ok: true })]);
  assert.deepEqual(await move.load(), { boxes: [BOX], found: [{ name: 'Box 2', place: 'attic, box 2', things: 2 }] });
  assert.equal(move.mode, 'home');
  assert.deepEqual(await move.add({ room: 'Kitchen' }), { ok: true, box: BOX });
  assert.deepEqual(await move.change('b1', { state: 'packed' }, 1), { ok: true, box: { ...BOX, version: 2 } });
  assert.deepEqual(await move.remove('b1', 2), { ok: true });
  assert.deepEqual(await move.finish(), { ok: true });
  assert.deepEqual(calls, [
    ['GET', '/api/home/move', '', null],
    ['POST', '/api/home/move/boxes', '', { room: 'Kitchen' }],
    ['PATCH', '/api/home/move/boxes/b1', '', { state: 'packed', version: 1 }],
    ['DELETE', '/api/home/move/boxes/b1', '', { version: 2 }],
    ['DELETE', '/api/home/move', '', {}],
  ]);
});

test('add sends only what is given, and the answers that are not errors are values: taken, full, changed, gone', async () => {
  const { calls, move } = source([json(201, { box: BOX }), json(409, { error: 'name_taken' }), json(409, { error: 'too_many' }), json(409, { error: 'changed', box: { ...BOX, version: 5 } }), json(409, { error: 'not_allowed', box: BOX }), json(404, {}), json(409, { error: 'changed', box: BOX }), json(404, {})]);
  await move.add({ name: 'Fine china', room: 'Kitchen', fragile: true, things: ['plates'] });
  assert.deepEqual(calls[0][3], { room: 'Kitchen', name: 'Fine china', fragile: true, things: ['plates'] });
  assert.deepEqual(await move.add({ name: 'Fine china', room: 'Kitchen' }), { taken: true });
  assert.deepEqual(await move.add({ room: 'Kitchen' }), { full: true });
  assert.deepEqual(await move.change('b1', { state: 'packed' }, 1), { conflict: { ...BOX, version: 5 } });
  assert.deepEqual(await move.change('b1', { state: 'arrived' }, 1), { conflict: BOX });
  assert.deepEqual(await move.change('b 1', { state: 'packed' }, 1), { gone: true });
  assert.equal(calls[5][1], '/api/home/move/boxes/b%201');
  assert.deepEqual(await move.remove('b1', 1), { conflict: BOX });
  assert.deepEqual(await move.remove('b1', 1), { gone: true });
});

test('what the reader changed is by "You", what others changed keeps their name', async () => {
  const { move } = source([json(200, { boxes: [{ ...BOX, mine: true }, { ...BOX, id: 'b2', mine: false }], found: [] }), json(409, { error: 'changed', box: { ...BOX, mine: true } })]);
  assert.deepEqual((await move.load()).boxes.map((b) => b.by), ['You', 'Sam']);
  assert.equal((await move.change('b1', { state: 'packed' }, 1)).conflict.by, 'You');
});

test('a failing server or no connection is an error the page can show, never a made-up answer', async () => {
  const { move } = source([json(500, {}), json(400, {}), json(500, {}), json(502, {}), json(503, {})]);
  await assert.rejects(move.load(), /load 500/);
  await assert.rejects(move.add({ room: 'Kitchen' }), /add 400/);
  await assert.rejects(move.change('b1', {}, 1), /change 500/);
  await assert.rejects(move.remove('b1', 1), /remove 502/);
  await assert.rejects(move.finish(), /finish 503/);
  // the status is on the error: the page sends a change again after a lost connection, and drops it after a plain no
  const refused = source([json(400, {})]).move;
  await assert.rejects(refused.change('b1', {}, 1), { status: 400 });
  const offline = createMoveSource({ fetch: async () => { throw new TypeError('fetch failed'); }, session: () => 's1234567' });
  await assert.rejects(offline.load(), /fetch failed/);
});

test('without a login the page shows the sample home, with the visitor session, and stays with it', async () => {
  const { calls, move } = source([json(401, {}), json(200, { boxes: [], found: [] }), json(201, { box: BOX })]);
  assert.deepEqual(await move.load(), { boxes: [], found: [] });
  assert.equal(move.mode, 'demo');
  await move.add({ room: 'Kitchen' });
  assert.deepEqual(calls.map((c) => c.slice(0, 3)), [
    ['GET', '/api/home/move', ''],
    ['GET', '/api/demo/home/move', 's1234567'],
    ['POST', '/api/demo/home/move/boxes', 's1234567'],
  ]);
  const forced = source([json(200, { boxes: [], found: [] })], { search: '?demo=1' });
  assert.equal(forced.move.mode, 'demo', 'the front page link asks for the sample home');
  await forced.move.load();
  assert.equal(forced.calls[0][1], '/api/demo/home/move');
});

test('texting the bot from the page works in the sample home only, and says plainly when it is too much', async () => {
  const real = source([json(200, { boxes: [], found: [] })]);
  await real.move.load();
  await assert.rejects(real.move.say('box 3 arrived'), /sample home/);
  const calls = [];
  const fetch = async (url, init) => {
    calls.push([url, JSON.parse(init.body)]);
    return calls.length === 1 ? json(200, { reply: 'Box 3 is here.' }) : json(429, {});
  };
  const demo = createMoveSource({ fetch, session: () => 's1234567', search: '?demo=1' });
  assert.equal(await demo.say('box 3 arrived'), 'Box 3 is here.');
  assert.deepEqual(calls[0], ['/api/brain', { text: 'box 3 arrived', session: 's1234567' }]);
  assert.match(await demo.say('again'), /try again/);
});

// ---- the sample move ----

function sampleHome() {
  const db = openDb(':memory:');
  const { home, member } = createHomeFor(db, { senderHash: 'o', lang: 'en', hint: '***01', now: 1_000_000 });
  return { db, home: home.id, owner: member.id };
}

test('the sample move: eight boxes in every state, made by two people, with things in the places a real move would give', async () => {
  const sandbox = createDemoSandbox({ brain: fakeBrain(), now: () => 1_800_000_000_000 });
  const { homeId, memberId } = sandbox.homeFor('session-aaaa1111');
  sandbox.seedMove(homeId, memberId);
  const { boxes, found } = listMove(sandbox.db, { home: homeId, viewer: memberId, now: 1_800_000_000_000 });
  assert.deepEqual(boxes.map((b) => b.state), ['arrived', 'packed', 'arrived', 'packed', 'unpacked', 'packed', 'planned', 'arrived']);
  assert.deepEqual(new Set(boxes.map((b) => b.state)), new Set(['planned', 'packed', 'arrived', 'unpacked']));
  const one = boxes.find((b) => b.name === 'Box 1');
  assert.equal(one.room, 'Kitchen');
  assert.equal(one.fragile, true);
  assert.deepEqual(one.things.map((t) => t.name), ['plates', 'wine glasses']);
  // the box of the sample home that was already saved is offered, and the new "Box 2" took the next free number
  assert.ok(boxes.some((b) => b.name === 'Box 9' && b.room === 'Kitchen'));
  assert.ok(!boxes.some((b) => b.name === 'Box 2'));
  assert.ok(found.some((b) => b.name === 'Box 2' && b.place === 'attic' && b.things === 2));
  assert.ok(found.some((b) => b.name === 'Kiste 3' && b.place === 'Dachboden'));
  // two people, minutes apart
  const names = new Set(boxes.map((b) => b.by));
  assert.equal(names.size, 2);
  assert.ok(names.has('Anna'));
  const times = boxes.map((b) => b.at);
  assert.ok(Math.max(...times) - Math.min(...times) >= 60_000 && Math.max(...times) <= 1_800_000_000_000);
  // it is not an action: "undo" has nothing of it
  assert.equal(sandbox.db.prepare('SELECT COUNT(*) AS n FROM undo_log WHERE member_id = ?').get(memberId).n, 0);
});

test('the sample things are saved once: no thing of the sample move has the same name twice in the home', async () => {
  const sandbox = createDemoSandbox({ brain: fakeBrain(), now: () => 1_800_000_000_000 });
  const { homeId, memberId } = sandbox.homeFor('session-aaaa1111');
  sandbox.seedMove(homeId, memberId);
  sandbox.seedMove(homeId, memberId);
  const names = sandbox.db.prepare('SELECT name, place FROM items WHERE home_id = ? AND deleted_at IS NULL').all(homeId).map((r) => `${r.name}|${r.place}`);
  assert.equal(new Set(names).size, names.length);
  assert.equal(listMove(sandbox.db, { home: homeId, viewer: memberId }).boxes.length, 8, 'a second call does not make a second move');
});

test('the sample move never touches a home that has a move, and a name the home uses is skipped for the next free number', () => {
  const { db, home, owner } = sampleHome();
  addItems(db, { home, member: owner, place: 'attic, box 1', items: [{ name: 'old lamp' }], now: 1_000_000 });
  addItems(db, { home, member: owner, place: 'Box 3', items: [{ name: 'boots' }], now: 1_000_000 });
  seedSampleMove(db, { homeId: home, ownerId: owner, now: 2_000_000 });
  const boxes = listMove(db, { home, viewer: owner }).boxes.map((b) => b.name);
  assert.equal(boxes.length, 8);
  assert.ok(!boxes.includes('Box 1') && !boxes.includes('Box 3'), boxes.join(', '));
  assert.ok(boxes.includes('Box 9') && boxes.includes('Box 10'));
  // the old lamp and the boots were not taken into a sample box
  const lamp = db.prepare('SELECT name, place FROM items WHERE deleted_at IS NULL').all().find((r) => r.name === 'old lamp'); // names are sealed with a key: no SQL filter
  assert.equal(lamp.place, 'attic, box 1');
  const mine = addBox(db, { home, member: owner, room: 'Hall', now: 3_000_000 });
  assert.equal(mine.ok, true);
  assert.equal(hasMove(db, home), true);
});

// ---- the built pages ----

test('public/move.html is the built page: one file, nothing from outside, in step with web/move/', async (t) => {
  const html = (await readFile(new URL('../public/move.html', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  assert.ok(!/<script[^>]+src=|<link[^>]+stylesheet|@import|https?:\/\/(?!where-d-we-put-it-production|www\.w3\.org)/.test(html), 'nothing is loaded from another site');
  assert.match(html, /<title>Moving day/);
  assert.match(html, /<meta name="description" content="[^"]{40,}"/);
  let build;
  try {
    build = await import('../scripts/build-pages.mjs');
  } catch (err) {
    if (err.code === 'ERR_MODULE_NOT_FOUND') return t.skip('esbuild is not installed (npm install --omit=dev)');
    throw err;
  }
  assert.ok((await build.buildPage('move')) === html, 'out of date: run npm run build:pages');
});

test('the dashboard links to the moving-day page, and to its sample version in demo mode', async () => {
  const html = await readFile(new URL('../public/home.html', import.meta.url), 'utf8');
  assert.match(html, /<a id="move-link" href="\/move">/);
  assert.match(html, /\$\('move-link'\)\.href = '\/move\?demo=1'/);
});

// ---- the real server ----

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');

async function startServer(t, extraEnv) {
  const probe = net.createServer();
  const port = await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => resolve(probe.address().port)));
  await new Promise((resolve) => probe.close(resolve));
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-move-'));
  const env = { ...process.env, PORT: String(port), DATA_DIR: dataDir, NODE_ENV: 'development', LINQ_API_KEY: '', LINQ_WEBHOOK_SECRET: '', ANTHROPIC_API_KEY: '', AI_MODEL: '', BRAIN_WARMUP: '0', MS_PROJECT_ID: '', MS_INGEST_KEY: '', MS_PROJECT_SLUG: '', PUBLIC_URL: '', DATA_KEY: '', ...extraEnv };
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], { env, stdio: ['ignore', 'pipe', 'pipe'] });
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
  return `http://127.0.0.1:${port}`;
}

test('the real server: GET /move serves the page with the number and the address filled in, and the sample move works over HTTP', async (t) => {
  const base = await startServer(t, { LINQ_NUMBER: '+14155550100', DEMO_API: '1' });
  const res = await fetch(`${base}/move`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  const html = await res.text();
  assert.doesNotMatch(html, /\{\{[A-Z_]+\}\}/, 'every placeholder is filled in');
  assert.match(html, /<meta name="linq-number" content="\+14155550100">/);
  assert.ok(html.includes(`property="og:image" content="${base}/brand/social-card-1200x630.png"`), 'the share picture has a full address');
  assert.equal((await fetch(`${base}/move`, { method: 'HEAD' })).status, 200);

  // the sample move over the real routes, two visitors' worth of changes on one box
  const get = (p, session = 'session-aaaa1111') => fetch(`${base}/api/demo/home${p}`, { headers: { 'x-demo-session': session } });
  const send = (method, p, body, session = 'session-aaaa1111') => fetch(`${base}/api/demo/home${p}`, { method, headers: { 'x-demo-session': session, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const { boxes } = await (await get('/move')).json();
  assert.equal(boxes.length, 8);
  const five = boxes.find((b) => b.name === 'Box 5');
  assert.equal(five.state, 'packed');
  const first = await send('PATCH', `/move/boxes/${five.id}`, { version: five.version, state: 'arrived' });
  assert.equal(first.status, 200);
  const second = await send('PATCH', `/move/boxes/${five.id}`, { version: five.version, state: 'arrived' });
  assert.equal(second.status, 409);
  const stale = await second.json();
  assert.equal(stale.error, 'changed');
  assert.equal(stale.box.state, 'arrived');
  assert.equal(stale.box.version, five.version + 1);
  assert.equal((await send('DELETE', '/move', {})).status, 200);
  assert.deepEqual((await (await get('/move')).json()).boxes, []);
});
