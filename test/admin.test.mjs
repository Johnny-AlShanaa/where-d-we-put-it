// The operator's stats page: who is an admin, the link in chat, the session, the API and the numbers.
// Real HTTP on a local port in the same process, an in-memory database, a fake brain, a fake clock.
// No network, no real phone numbers. The word of the coding assistant is built from pieces, so this file
// does not hold it either.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInboundProcessor } from '../src/inbound.js';
import { createAdminApi } from '../src/admin-api.js';
import { createWindowLimiter } from '../src/demo-guard.js';
import {
  ADMIN_MAX_OPEN_TOKENS,
  ADMIN_SESSION_TTL_MS,
  ADMIN_TOKEN_TTL_MS,
  adminHashes,
  adminStats,
  berlinDays,
  createAdminToken,
  exchangeAdminToken,
  isAdminCommand,
  parseAdminNumbers,
} from '../src/core/admin.js';
import { senderHasher } from '../src/core/invites.js';
import { openDb } from '../src/store.js';
import { chatIdFor, decision, makeWorld } from './helpers.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADMIN = '+10000000009';
const OTHER = '+10000000001';
const PUBLIC = 'https://home.example';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const text = (reply) => reply.parts[0].value;
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const tokenOf = (reply) => /\/admin#t=([A-Za-z0-9_-]{43})$/.exec(text(reply))?.[1];

/** Serve an API handler on a local port and give back a small fetch helper. */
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
  /** call(method, path, {body, cookie, headers, contentType}): contentType false sends none. */
  return async function call(method, pathname, { body, cookie, headers = {}, contentType } = {}) {
    const h = { ...headers };
    if (cookie) h.Cookie = cookie;
    const init = { method, headers: h };
    if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
    if (method !== 'GET' && contentType !== false) h['Content-Type'] = contentType ?? 'application/json';
    else if (contentType) h['Content-Type'] = contentType;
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

/** A world with an admin number, the admin API on a local port and a fake clock. */
async function setup(t, { limit, numbers = ADMIN } = {}) {
  const w = await makeWorld();
  t.after(() => w.cleanup());
  w.deps.publicUrl = PUBLIC;
  w.deps.adminNumbers = numbers;
  const logs = [];
  const state = { numbers };
  const limiter = limit ? createWindowLimiter({ limit, windowMs: 10 * MIN, now: () => w.clock.t }) : undefined;
  const api = createAdminApi({ db: w.db, now: () => w.clock.t, numbers: () => state.numbers, limiter, log: (line) => logs.push(line) });
  const call = await serve(t, api.handle);
  return { w, api, call, logs, state };
}

/** The admin asks for the link in chat and trades it for a session. Returns the cookie header value. */
async function login(ctx) {
  const link = await ctx.w.send(ADMIN, 'admin');
  const token = tokenOf(link);
  assert.ok(token, 'the admin got a link');
  const res = await ctx.call('POST', '/api/admin/session', { body: { token } });
  assert.equal(res.status, 200, res.raw);
  return `admin_session=${/admin_session=([^;]+)/.exec(res.headers.get('set-cookie'))[1]}`;
}

// ---- who is an admin ----

test('ADMIN_NUMBERS: comma separated contacts, normalized like every sender; bad entries are only counted', () => {
  const parsed = parseAdminNumbers(' +1 000 000 0009 , Boss@Example.COM;;0010000000011\nnot a contact, ');
  assert.deepEqual(parsed.contacts, ['+10000000009', 'boss@example.com', '+10000000011']);
  assert.equal(parsed.ignored, 1);
  for (const off of [undefined, null, '', '   ', ',,', 'abc', '12']) assert.deepEqual(parseAdminNumbers(off).contacts, [], String(off));
  assert.deepEqual(parseAdminNumbers('+10000000009,+10000000009').contacts, ['+10000000009'], 'no duplicates');
});

test('admin hashes are the same keyed sender hash every member gets, so no raw contact is ever needed', () => {
  const db = openDb(':memory:');
  const hash = senderHasher(db);
  assert.deepEqual([...adminHashes(db, { numbers: ' +1 000 000 0009 ' })], [hash('+10000000009')]);
  assert.deepEqual([...adminHashes(db, { numbers: 'Me@Example.com' })], [hash('me@example.com')]);
  assert.equal(adminHashes(db, { numbers: '' }).size, 0);
  assert.equal(adminHashes(db, {}).size, 0);
  const own = adminHashes(db, { numbers: ADMIN, hash: (s) => `h(${s})` });
  assert.deepEqual([...own], [`h(${ADMIN})`], 'a hash function can be given (the agent passes its own)');
});

test('the words: admin or stats, any case, trimmed, with trailing punctuation, and nothing else', () => {
  for (const yes of ['admin', 'stats', 'Admin', 'STATS', '  admin  ', 'admin!', 'stats.', 'Admin?', 'admin...', 'stats ,']) assert.equal(isAdminCommand(yes), true, yes);
  for (const no of ['', 'administrator', 'admin please', 'my admin', 'admin stats', 'statistics', 'stat', 'dashboard', '/admin', 'admin1', '1admin']) assert.equal(isAdminCommand(no), false, no);
});

// ---- the link in chat ----

test('an admin texting "admin" gets a one-time link after the #, English, 15 minutes, and the brain is never called', async (t) => {
  const { w } = await setup(t);
  const r = await w.send(ADMIN, 'admin');
  assert.match(text(r), new RegExp(`^Here is your admin link\\. It works once, for 15 minutes:\\n${PUBLIC}/admin#t=[A-Za-z0-9_-]{43}$`));
  assert.equal(w.brain.calls.length, 0, 'no brain call');
  assert.equal(r.parts.length, 1);
  assert.equal(r.notify, undefined);
  const token = tokenOf(r);
  assert.equal(Buffer.from(token, 'base64url').length, 32, '32 random bytes');
  assert.ok(!text(r).split('#')[0].includes(token), 'the token is not in the part a server can see');

  const row = w.db.prepare('SELECT * FROM admin_tokens').get();
  assert.equal(row.expires_at - row.created_at, 15 * MIN);
  assert.equal(ADMIN_TOKEN_TTL_MS, 15 * MIN);
  assert.equal(row.used_at, null);
  assert.match(row.token_hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(w.db.prepare('SELECT * FROM admin_tokens').all()).includes(token), 'only the hash is stored');
  assert.equal(count(w.db, 'homes'), 0, 'asking for the link creates no home');
  assert.equal(count(w.db, 'members'), 0);
});

test('the summary (logs and the public mirror) has no token and no word that says what the link is for', async (t) => {
  const { w } = await setup(t);
  const r = await w.send(ADMIN, 'stats');
  const token = tokenOf(r);
  assert.ok(token);
  assert.equal(r.summary, '[link]');
  assert.ok(!r.summary.includes(token));
});

test('stats, any case and punctuation, works too; every call makes a fresh token and at most 5 stay open', async (t) => {
  const { w } = await setup(t);
  const seen = new Set();
  for (const word of ['stats', 'Admin', ' ADMIN! ', 'Stats.', 'admin?', 'stats', 'admin']) {
    const token = tokenOf(await w.send(ADMIN, word));
    assert.ok(token, word);
    seen.add(token);
  }
  assert.equal(seen.size, 7);
  assert.equal(count(w.db, 'admin_tokens'), ADMIN_MAX_OPEN_TOKENS, 'the oldest unused tokens go first');
  assert.equal(w.brain.calls.length, 0);
});

test('without a PUBLIC_URL the reply explains the relative path; a bad address is never trusted', async (t) => {
  const { w } = await setup(t);
  w.deps.publicUrl = '';
  delete process.env.PUBLIC_URL;
  const r = await w.send(ADMIN, 'admin');
  assert.match(text(r), /\/admin#t=[A-Za-z0-9_-]{43}$/);
  assert.match(text(r), /I don't know this app's web address/);
  assert.doesNotMatch(text(r), /https?:\/\//);
  w.deps.publicUrl = 'https://evil.example/path?x=1';
  assert.doesNotMatch(text(await w.send(ADMIN, 'admin')), /evil\.example/);
});

test('an admin who also has a home: the words still give the link, and a pending "forget everything" question is cancelled', async (t) => {
  const { w } = await setup(t);
  w.brain.next = decision({ reply: 'Saved.', actions: [{ type: 'add_items', place: 'garage', use_photo: false, items: [{ name: 'drill' }] }] });
  await w.send(ADMIN, 'the drill is in the garage');
  assert.equal(w.brain.calls.length, 1);
  w.brain.next = decision({ reply: 'Sure?', actions: [{ type: 'forget_all_request' }] });
  await w.send(ADMIN, 'forget everything');
  assert.equal(w.brain.calls.length, 2);

  const r = await w.send(ADMIN, 'admin');
  assert.ok(tokenOf(r), 'the link');
  assert.equal(w.brain.calls.length, 2, 'the brain was not called for it');
  assert.equal(count(w.db, 'pending'), 0, 'the question is cancelled, like any other message cancels it');
  w.brain.next = decision({ reply: 'OK' });
  await w.send(ADMIN, 'yes');
  assert.equal(count(w.db, 'items'), 1, 'a later "yes" wipes nothing');
});

test('not in ADMIN_NUMBERS: "admin" and "stats" go to the brain like any message, no token, no hint', async (t) => {
  const { w } = await setup(t);
  w.brain.next = decision({ reply: 'Saved.' });
  const first = await w.send(OTHER, 'admin'); // a new sender: a home is made and the brain answers
  assert.equal(w.brain.calls.length, 1);
  assert.equal(w.brain.calls[0].text, 'admin');
  assert.match(text(first), /^Saved\./);
  assert.equal(tokenOf(first), undefined);
  const again = await w.send(OTHER, 'Stats!'); // a known member
  assert.equal(w.brain.calls.length, 2);
  assert.equal(text(again), 'Saved.');
  assert.equal(count(w.db, 'admin_tokens'), 0);
  assert.doesNotMatch(JSON.stringify([first, again]), /admin link|\/admin/i);
});

test('ADMIN_NUMBERS unset or empty: nobody is an admin, not even the number that was one before', async (t) => {
  const { w } = await setup(t);
  w.brain.next = decision({ reply: 'Saved.' });
  for (const value of ['', '  ', ',', 'abc']) {
    w.deps.adminNumbers = value;
    const r = await w.send(ADMIN, 'admin');
    assert.match(text(r), /^Saved\./, JSON.stringify(value));
  }
  assert.equal(count(w.db, 'admin_tokens'), 0);

  // with nothing set on the deps, the environment decides
  delete w.deps.adminNumbers;
  const before = process.env.ADMIN_NUMBERS;
  t.after(() => {
    if (before === undefined) delete process.env.ADMIN_NUMBERS;
    else process.env.ADMIN_NUMBERS = before;
  });
  delete process.env.ADMIN_NUMBERS;
  assert.match(text(await w.send(ADMIN, 'admin')), /^Saved\./, 'no env value: off');
  process.env.ADMIN_NUMBERS = ADMIN;
  assert.ok(tokenOf(await w.send(ADMIN, 'admin')), 'env value: on');
});

test('only the exact words from an admin count: other texts, and the words with a photo, go the normal way', async (t) => {
  const { w } = await setup(t);
  w.brain.next = decision({ reply: 'Saved.' });
  for (const other of ['admin please', 'show me the stats', 'administrator']) {
    assert.match(text(await w.send(ADMIN, other)), /^Saved\./, other);
  }
  assert.match(text(await w.send(ADMIN, 'admin', w.photo())), /^Saved\./, 'a photo with the word is a normal message');
  assert.equal(count(w.db, 'admin_tokens'), 0);
});

test('e-mail admins work: the sender is matched after the usual normalization', async (t) => {
  const { w } = await setup(t, { numbers: 'Boss@Example.com, +10000000008' });
  assert.ok(tokenOf(await w.send('boss@example.com', 'admin')));
  assert.ok(tokenOf(await w.send('BOSS@EXAMPLE.COM', 'stats')));
  assert.ok(tokenOf(await w.send('+10000000008', 'admin')));
  assert.equal(w.brain.calls.length, 0);
});

test('through the inbound processor: the link is sent, but the token is in no log line and no mirror entry', async (t) => {
  const { w } = await setup(t);
  const logs = [];
  const recorded = [];
  const delivered = [];
  const processInbound = createInboundProcessor({
    agentDeps: w.deps,
    deliver: async (chatId, parts) => {
      delivered.push({ chatId, parts });
      return { mediaSent: 0, textOnlyFallback: false };
    },
    record: (turn) => recorded.push(turn),
    ping: () => {},
    log: (line) => logs.push(line),
    coalesceMs: 0,
  });
  await processInbound({
    event_type: 'message.received',
    event_id: 'evt_admin_1',
    data: { chat: { id: chatIdFor(ADMIN), is_group: false }, sender_handle: { handle: ADMIN, service: 'iMessage' }, parts: [{ type: 'text', value: 'admin' }] },
  });
  assert.equal(delivered.length, 1);
  const token = /#t=([A-Za-z0-9_-]{43})/.exec(delivered[0].parts[0].value)?.[1];
  assert.ok(token, 'the real message holds the link');
  assert.equal(w.brain.calls.length, 0);
  for (const where of [logs.join('\n'), JSON.stringify(recorded)]) {
    assert.ok(!where.includes(token), 'no token');
    assert.ok(!where.includes('#t='), 'no link part');
    assert.ok(!where.includes(ADMIN), 'no number');
  }
  assert.equal(recorded.length, 2);
  assert.equal(recorded[1].direction, 'out');
  assert.equal(recorded[1].text, '[link]');
  assert.match(logs[1], /^\[turn\] who=u_[0-9a-f]{10} dir=out len=6 media=0 ms=\d+$/);
});

// ---- tokens and sessions: the core ----

test('the tables hold hashes only: no home, no member, no raw token or session', async (t) => {
  const { w } = await setup(t);
  const cols = (table) => w.db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
  assert.deepEqual(cols('admin_tokens'), ['id', 'token_hash', 'created_at', 'expires_at', 'used_at']);
  assert.deepEqual(cols('admin_sessions'), ['id', 'session_hash', 'created_at', 'expires_at']);
  const made = createAdminToken(w.db, { now: w.clock.t });
  const done = exchangeAdminToken(w.db, made.token, { now: w.clock.t });
  assert.equal(done.ok, true);
  const dump = JSON.stringify([w.db.prepare('SELECT * FROM admin_tokens').all(), w.db.prepare('SELECT * FROM admin_sessions').all()]);
  assert.ok(!dump.includes(made.token) && !dump.includes(done.session));
  assert.match(w.db.prepare('SELECT session_hash FROM admin_sessions').get().session_hash, /^[0-9a-f]{64}$/);
  // purposes are separate: the stored token hash is not a session hash and the other way round
  assert.notEqual(w.db.prepare('SELECT token_hash FROM admin_tokens').get().token_hash, w.db.prepare('SELECT session_hash FROM admin_sessions').get().session_hash);
  assert.equal(exchangeAdminToken(w.db, done.session, { now: w.clock.t }).ok, false, 'a session value is not a token');
});

// ---- the session ----

test('no cookie, a garbage cookie and a cookie of another name are all 401, and the cookie is cleared', async (t) => {
  const ctx = await setup(t);
  await login(ctx);
  for (const cookie of [undefined, 'admin_session=abc', `admin_session=${'a'.repeat(43)}`, 'home_session=1', `session=${'b'.repeat(43)}`]) {
    const res = await ctx.call('GET', '/api/admin/stats', { cookie });
    assert.deepEqual([res.status, res.json], [401, { error: 'unauthorized' }], String(cookie));
    assert.match(res.headers.get('set-cookie'), /admin_session=;.*Max-Age=0/);
  }
});

test('POST /api/admin/session trades the token once for an HttpOnly Secure SameSite=Strict cookie (2 hours, Path=/api/admin)', async (t) => {
  const ctx = await setup(t);
  const token = tokenOf(await ctx.w.send(ADMIN, 'admin'));
  const res = await ctx.call('POST', '/api/admin/session', { body: { token } });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.json).sort(), ['expires_at', 'ok']);
  assert.equal(res.json.expires_at, ctx.w.clock.t + ADMIN_SESSION_TTL_MS);
  assert.equal(ADMIN_SESSION_TTL_MS, 2 * HOUR);
  const cookie = res.headers.get('set-cookie');
  assert.match(cookie, /^admin_session=[A-Za-z0-9_-]{43};/);
  for (const part of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/api/admin', 'Max-Age=7200']) assert.ok(cookie.includes(part), part);
  assert.ok(!JSON.stringify(res.json).includes(token));
  assert.equal(res.headers.get('cache-control'), 'no-store');

  const value = /admin_session=([^;]+)/.exec(cookie)[1];
  assert.ok(!JSON.stringify(ctx.w.db.prepare('SELECT * FROM admin_sessions').all()).includes(value), 'the session value is stored only as a hash');
  assert.equal(ctx.w.db.prepare('SELECT used_at FROM admin_tokens').get().used_at, ctx.w.clock.t);

  const stats = await ctx.call('GET', '/api/admin/stats', { cookie: `admin_session=${value}` });
  assert.equal(stats.status, 200);

  const again = await ctx.call('POST', '/api/admin/session', { body: { token } });
  assert.deepEqual([again.status, again.json], [401, { error: 'invalid_token' }], 'one time only');
  assert.equal(again.headers.get('set-cookie'), null);
});

test('the token works for 15 minutes: one second short is fine, after that it is refused like an unknown one', async (t) => {
  const ctx = await setup(t);
  const early = tokenOf(await ctx.w.send(ADMIN, 'admin'));
  ctx.w.clock.t += ADMIN_TOKEN_TTL_MS - 1000;
  assert.equal((await ctx.call('POST', '/api/admin/session', { body: { token: early } })).status, 200);

  const late = tokenOf(await ctx.w.send(ADMIN, 'admin'));
  ctx.w.clock.t += ADMIN_TOKEN_TTL_MS + 1000;
  const res = await ctx.call('POST', '/api/admin/session', { body: { token: late } });
  assert.deepEqual([res.status, res.json], [401, { error: 'invalid_token' }]);
  for (const bad of ['nope', 'a'.repeat(43), '', 42, null, ['x'], undefined]) {
    const r = await ctx.call('POST', '/api/admin/session', { body: { token: bad } });
    assert.deepEqual([r.status, r.json], [401, { error: 'invalid_token' }], JSON.stringify(bad));
  }
});

test('the session lasts 2 hours, then every call says 401 and the expired row is gone', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  assert.equal((await ctx.call('GET', '/api/admin/stats', { cookie })).status, 200);
  ctx.w.clock.t += 2 * HOUR - 1000;
  assert.equal((await ctx.call('GET', '/api/admin/stats', { cookie })).status, 200);
  ctx.w.clock.t += 2000;
  const gone = await ctx.call('GET', '/api/admin/stats', { cookie });
  assert.deepEqual([gone.status, gone.json], [401, { error: 'unauthorized' }]);
  assert.match(gone.headers.get('set-cookie'), /admin_session=;.*Max-Age=0/);
  assert.equal(count(ctx.w.db, 'admin_sessions'), 0);
});

test('logout ends the session, clears the cookie, and doing it twice is fine', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  const out = await ctx.call('POST', '/api/admin/logout', { cookie, body: {} });
  assert.deepEqual([out.status, out.json], [200, { ok: true }]);
  assert.match(out.headers.get('set-cookie'), /admin_session=;.*Max-Age=0/);
  assert.equal(count(ctx.w.db, 'admin_sessions'), 0);
  assert.equal((await ctx.call('GET', '/api/admin/stats', { cookie })).status, 401);
  const twice = await ctx.call('POST', '/api/admin/logout', { cookie, body: {} });
  assert.equal(twice.status, 200);
  const nobody = await ctx.call('POST', '/api/admin/logout', { body: {} });
  assert.equal(nobody.status, 200);
});

test('the token exchange is rate limited per address; a refused try uses up nothing', async (t) => {
  const ctx = await setup(t, { limit: 3 });
  const clock = ctx.w.clock;
  const token = tokenOf(await ctx.w.send(ADMIN, 'admin'));
  for (let i = 0; i < 3; i++) {
    const res = await ctx.call('POST', '/api/admin/session', { body: { token: 'x'.repeat(43) }, headers: { 'X-Forwarded-For': '203.0.113.7' } });
    assert.equal(res.status, 401);
  }
  const blocked = await ctx.call('POST', '/api/admin/session', { body: { token }, headers: { 'X-Forwarded-For': '203.0.113.7' } });
  assert.equal(blocked.status, 429);
  assert.deepEqual(blocked.json, { error: 'too_many_requests' });
  assert.ok(Number(blocked.headers.get('retry-after')) > 0);
  assert.equal(blocked.headers.get('set-cookie'), null);
  assert.equal(ctx.w.db.prepare('SELECT used_at FROM admin_tokens').get().used_at, null, 'the real token was not used up by the refused try');
  assert.deepEqual(ctx.logs, ['[api] /api/admin/session over the limit'], 'one line, no token');

  const other = await ctx.call('POST', '/api/admin/session', { body: { token }, headers: { 'X-Forwarded-For': '203.0.113.8' } });
  assert.equal(other.status, 200, 'another address has its own allowance');

  clock.t += 10 * MIN + 1000;
  const later = await ctx.call('POST', '/api/admin/session', { body: { token: 'y'.repeat(43) }, headers: { 'X-Forwarded-For': '203.0.113.7' } });
  assert.equal(later.status, 401, 'the window has passed: allowed again');
});

test('a state-changing request without a JSON content type is 415; bad JSON is 400; unknown paths and wrong methods are told apart', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  for (const route of ['/api/admin/session', '/api/admin/logout']) {
    for (const contentType of [false, 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x']) {
      const res = await ctx.call('POST', route, { cookie, body: contentType === false ? undefined : 'token=abc', contentType });
      assert.deepEqual([res.status, res.json], [415, { error: 'unsupported_media_type' }], `${route} ${contentType}`);
    }
  }
  assert.equal((await ctx.call('POST', '/api/admin/session', { body: 'not json' })).status, 400);
  assert.equal((await ctx.call('POST', '/api/admin/session', { body: '[1]' })).status, 400);
  assert.equal((await ctx.call('POST', '/api/admin/session', { body: 'x'.repeat(30_000) })).status, 413);
  assert.deepEqual((await ctx.call('POST', '/api/admin/stats', { cookie, body: {} })).json, { error: 'method_not_allowed' });
  assert.deepEqual((await ctx.call('GET', '/api/admin/session')).json, { error: 'method_not_allowed' });
  assert.deepEqual((await ctx.call('GET', '/api/admin/nothing', { cookie })).json, { error: 'not_found' });
  assert.deepEqual((await ctx.call('GET', '/api/admin', { cookie })).json, { error: 'not_found' });
});

test('every answer is no-store and says no-referrer; nothing sensitive is logged', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  for (const res of [
    await ctx.call('GET', '/api/admin/stats', { cookie }),
    await ctx.call('GET', '/api/admin/stats'),
    await ctx.call('POST', '/api/admin/session', { body: { token: 'z'.repeat(43) } }),
    await ctx.call('POST', '/api/admin/logout', { cookie, body: {} }),
    await ctx.call('POST', '/api/admin/logout', { contentType: 'text/plain', body: 'x' }),
    await ctx.call('GET', '/api/admin/nothing'),
  ]) {
    assert.equal(res.headers.get('cache-control'), 'no-store');
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(res.headers.get('access-control-allow-origin'), null, 'no CORS');
  }
  assert.deepEqual(ctx.logs, [], 'the API logs nothing per request');
});

test('with the feature off the API does not answer at all (the server falls through to its plain 404), and a live session stops working', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  assert.equal(ctx.api.enabled(), true);
  assert.equal((await ctx.call('GET', '/api/admin/stats', { cookie })).status, 200);
  for (const value of ['', undefined, '   ', 'not a number']) {
    ctx.state.numbers = value;
    assert.equal(ctx.api.enabled(), false, String(value));
    for (const [method, route] of [['GET', '/api/admin/stats'], ['POST', '/api/admin/session'], ['POST', '/api/admin/logout'], ['GET', '/api/admin/x']]) {
      const res = await ctx.call(method, route, { cookie, body: method === 'POST' ? {} : undefined });
      assert.deepEqual([res.status, res.raw], [404, '{}'], `${method} ${route} ${String(value)}`);
      assert.equal(res.headers.get('set-cookie'), null);
    }
  }
  ctx.state.numbers = ADMIN;
  assert.equal((await ctx.call('GET', '/api/admin/stats', { cookie })).status, 200, 'back on: the session that was not ended works again');
});

// ---- the numbers ----

const NOW = Date.UTC(2026, 11, 15, 10, 0, 0); // 15 Dec 2026, 11:00 in Berlin
const T0 = Date.UTC(2026, 11, 14, 23, 0, 0); // the start of 15 Dec in Berlin

/** A small helper kit that writes rows straight into the tables, so every timestamp is exact. */
function kit(db) {
  const hash = senderHasher(db);
  let seq = 0;
  const id = () => crypto.randomUUID();
  const k = {
    hash,
    home({ created, name = null }) {
      const homeId = id();
      db.prepare('INSERT INTO homes (id, name, invite_code, created_at) VALUES (?, ?, ?, ?)').run(homeId, name, `CODE-${++seq}`, created);
      return homeId;
    },
    member(homeId, { role = 'member', lang = null, preferred = null, joined, sender, name = null, chat = null }) {
      const memberId = id();
      db.prepare(
        'INSERT INTO members (id, home_id, sender_hash, chat_id, display_name, role, lang, preferred_lang, joined_at, hint) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(memberId, homeId, hash(sender ?? `+2000000${String(++seq).padStart(4, '0')}`), chat, name, role, lang, preferred, joined, '***00');
      return memberId;
    },
    item(homeId, { created, updated = created, deleted = null, photo = null, name = 'thing', place = 'somewhere' }) {
      const itemId = id();
      db.prepare(
        'INSERT INTO items (id, home_id, name, description, place, tags, photo_id, created_at, updated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ).run(itemId, homeId, name, 'desc', place, '[]', photo, created, updated, deleted);
      return itemId;
    },
    history(itemId, action, at) {
      db.prepare('INSERT INTO item_history (item_id, action, from_place, to_place, by_member, at) VALUES (?, ?, ?, ?, ?, ?)').run(itemId, action, 'a', 'b', 'm', at);
    },
    photo(homeId, at) {
      const photoId = id();
      db.prepare('INSERT INTO photos (id, home_id, path, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(photoId, homeId, `/p/${photoId}.jpg`, 'image/jpeg', 10, at);
      return photoId;
    },
    turn(direction, at) {
      db.prepare('INSERT INTO turns (at, who, direction, text, media) VALUES (?, ?, ?, ?, 0)').run(at, 'u_0123456789', direction, 'message text');
    },
    join(homeId, status, created, expires = created + 15 * MIN) {
      db.prepare(
        'INSERT INTO join_requests (id, home_id, sender_hash, chat_id, hint, code_hash, created_at, expires_at, attempts, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)',
      ).run(id(), homeId, hash(`+3000000${String(++seq).padStart(4, '0')}`), null, '***11', 'x'.repeat(64), created, expires, status);
    },
    invite(homeId) {
      db.prepare('INSERT INTO invites (home_id, sender_hash, lang, name, hint, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
        homeId,
        hash(`+4000000${String(++seq).padStart(4, '0')}`),
        'en',
        null,
        '***22',
        NOW,
      );
    },
  };
  return k;
}

/** The fixed world the numbers tests run on. */
function seedWorld(db) {
  const k = kit(db);
  const adminHash = k.hash(ADMIN);

  // A: one person, one live thing, one thing deleted 2 days ago, an old photo no thing uses, one invite
  const A = k.home({ created: NOW - 20 * DAY });
  k.member(A, { role: 'owner', lang: 'en', joined: NOW - 20 * DAY });
  const a1 = k.item(A, { created: NOW - 20 * DAY });
  const a2 = k.item(A, { created: NOW - 20 * DAY, updated: NOW - 2 * DAY, deleted: NOW - 2 * DAY });
  k.history(a2, 'delete', NOW - 2 * DAY);
  k.history(a1, 'add', T0 - 13 * DAY - 1); // one millisecond before the first day: not in the 14 days
  k.history(a1, 'add', T0 - 13 * DAY); // the first millisecond of the first day
  k.history(a1, 'add', T0 - DAY - 1); // the last millisecond of 13 Dec
  k.history(a1, 'add', T0 - DAY); // the first millisecond of 14 Dec
  k.history(a1, 'add', NOW); // today
  k.history(a1, 'rename', NOW);
  k.photo(A, NOW - 20 * DAY);
  k.invite(A);
  k.join(A, 'approved', NOW - 5 * DAY);
  k.join(A, 'pending', NOW - MIN, NOW + 14 * MIN);
  k.join(A, 'pending', NOW - 20 * MIN, NOW - 5 * MIN); // ran out: a person sees "expired"
  k.join(A, 'expired', NOW - 2 * DAY);
  k.join(A, 'locked', NOW - 20 * DAY);
  k.join(A, 'denied', NOW - 40 * DAY); // older than 30 days

  // B: three people, seven things (three with a photo), made on 12 Dec
  const B = k.home({ created: NOW - 3 * DAY - 5 * HOUR });
  k.member(B, { role: 'owner', lang: 'de-DE', joined: NOW - 3 * DAY - 5 * HOUR });
  k.member(B, { lang: 'fr', joined: NOW - 3 * DAY });
  k.member(B, { lang: null, preferred: 'es', joined: NOW - 3 * DAY });
  const photos = [k.photo(B, NOW - 3 * DAY), k.photo(B, NOW - 3 * DAY), k.photo(B, NOW - 3 * DAY)];
  for (let i = 0; i < 7; i++) {
    const item = k.item(B, { created: NOW - 3 * DAY, photo: photos[i] ?? null });
    k.history(item, 'add', NOW - 3 * DAY); // 12 Dec
    if (i < 2) k.history(item, 'move', NOW - 2 * DAY); // 13 Dec
  }
  k.invite(B);

  // C: made at the very start of 14 Dec, empty
  const C = k.home({ created: T0 - DAY });
  k.member(C, { role: 'owner', joined: T0 - DAY });

  // D: six people, 22 things, nothing in the last 7 days
  const D = k.home({ created: NOW - 30 * DAY });
  k.member(D, { role: 'owner', lang: 'en', joined: NOW - 30 * DAY });
  k.member(D, { lang: 'EN-us', joined: NOW - 30 * DAY });
  k.member(D, { lang: 'zh-Hans-CN', joined: NOW - 30 * DAY });
  k.member(D, { lang: 'zh', joined: NOW - 30 * DAY });
  k.member(D, { lang: 'klingon', joined: NOW - 30 * DAY });
  k.member(D, { joined: NOW - 30 * DAY });
  for (let i = 0; i < 22; i++) {
    const item = k.item(D, { created: NOW - 30 * DAY });
    k.history(item, 'add', NOW - 30 * DAY);
  }

  // E: two people, one thing saved 10 days ago, the home made 12 days ago
  const E = k.home({ created: T0 - 12 * DAY + 5 * HOUR });
  k.member(E, { role: 'owner', lang: 'de', joined: NOW - 12 * DAY });
  k.member(E, { lang: 'de-DE', joined: NOW - 12 * DAY });
  const e1 = k.item(E, { created: NOW - 10 * DAY });
  k.history(e1, 'add', NOW - 10 * DAY);

  // T: a test home, its owner is the admin. None of this may show up anywhere.
  const Tt = k.home({ created: T0 - DAY + HOUR });
  const owner = k.member(Tt, { role: 'owner', lang: 'ja', joined: NOW - DAY });
  db.prepare('UPDATE members SET sender_hash = ? WHERE id = ?').run(adminHash, owner);
  k.member(Tt, { lang: 'ja', joined: NOW - DAY });
  const tPhotos = [k.photo(Tt, NOW - DAY), k.photo(Tt, NOW - DAY)];
  for (let i = 0; i < 30; i++) {
    const item = k.item(Tt, { created: NOW - DAY, photo: tPhotos[i] ?? null });
    k.history(item, 'add', NOW - DAY);
    k.history(item, 'move', NOW - HOUR);
  }
  k.invite(Tt);
  k.invite(Tt);
  k.join(Tt, 'approved', NOW - 2 * DAY);

  // messages
  for (const at of [NOW - HOUR, NOW - 2 * HOUR, NOW - 3 * HOUR, T0 - 1, T0 - 13 * DAY, T0 - 13 * DAY + HOUR, T0 - 13 * DAY - 1]) k.turn('in', at);
  for (const at of [NOW - HOUR, NOW - 2 * HOUR, T0 - 1, T0 - 30 * DAY]) k.turn('out', at);
  return { adminHash, A, B, C, D, E, T: Tt };
}

const zeroDays = () => {
  const out = [];
  for (let i = 2; i <= 15; i++) out.push({ day: `2026-12-${String(i).padStart(2, '0')}`, new_homes: 0, items_added: 0, items_moved: 0, messages_in: 0, messages_out: 0 });
  return out;
};

test('the numbers: test homes are left out and counted, everything else is computed right', () => {
  const db = openDb(':memory:');
  const world = seedWorld(db);
  const stats = adminStats(db, { now: NOW, hashes: new Set([world.adminHash]) });

  assert.equal(stats.generated_at, NOW);
  assert.equal(stats.test_homes_excluded, 1);
  assert.deepEqual(stats.homes, {
    total: 5, // A B C D E
    storing: 4, // A B D E (C has nothing, T is a test home)
    active_7d: 3, // A (a thing deleted 2 days ago), B, C (a member joined). D and E did nothing in 7 days
    by_size: { '1': 2, '2': 1, '3-5': 1, '6+': 1 },
  });
  assert.deepEqual(stats.people, { members: 13, joined_by_code: 8, invites_open: 2 });
  assert.deepEqual(stats.things, {
    items: 31, // 1 + 7 + 22 + 1 (the deleted one and the test home's are not counted)
    with_photo: 3,
    photos: 4, // B 3, and the old one of A that no thing uses
    per_home: { '0': 1, '1-5': 2, '6-20': 1, '21+': 1 },
  });
  assert.deepEqual(stats.joins_30d, { pending: 1, approved: 1, expired: 2, locked: 1, denied: 0 });
  assert.deepEqual(stats.languages, { de: 3, en: 3, unknown: 3, zh: 2, es: 1, fr: 1 });
  assert.deepEqual(Object.keys(stats.languages), ['de', 'en', 'unknown', 'zh', 'es', 'fr'], 'biggest first, ties by code');

  const days = zeroDays();
  // index 0 is 2 Dec and index 13 is 15 Dec (today)
  days[0].items_added = 1; // the first millisecond of 2 Dec; the one a millisecond earlier is 1 Dec and not counted
  days[0].messages_in = 2; // same for the messages: two inside, one a millisecond too early
  days[1].new_homes = 1; // E, 3 Dec
  days[3].items_added = 1; // E's thing, 5 Dec
  days[10].new_homes = 1; // B, 12 Dec
  days[10].items_added = 7;
  days[11].items_moved = 2; // 13 Dec
  days[11].items_added = 1; // the last millisecond of 13 Dec
  days[12].new_homes = 1; // C, the first millisecond of 14 Dec
  days[12].items_added = 1; // the first millisecond of 14 Dec
  days[12].messages_in = 1; // the last millisecond of 14 Dec
  days[12].messages_out = 1;
  days[13].items_added = 1; // today
  days[13].messages_in = 3;
  days[13].messages_out = 2;
  assert.equal(stats.daily.length, 14);
  assert.deepEqual(stats.daily, days);
});

test('the same numbers without any admin: nothing is a test home, and the admin home counts like any other', () => {
  const db = openDb(':memory:');
  seedWorld(db);
  const stats = adminStats(db, { now: NOW });
  assert.equal(stats.test_homes_excluded, 0);
  assert.equal(stats.homes.total, 6);
  assert.equal(stats.people.members, 15);
  assert.equal(stats.things.items, 61);
  assert.equal(stats.languages.ja, 2);
  assert.equal(stats.joins_30d.approved, 2);
});

test('an empty app is all zeros, with 14 days and the four size buckets', () => {
  const db = openDb(':memory:');
  const stats = adminStats(db, { now: NOW });
  assert.deepEqual(stats.homes, { total: 0, storing: 0, active_7d: 0, by_size: { '1': 0, '2': 0, '3-5': 0, '6+': 0 } });
  assert.deepEqual(stats.people, { members: 0, joined_by_code: 0, invites_open: 0 });
  assert.deepEqual(stats.things, { items: 0, with_photo: 0, photos: 0, per_home: { '0': 0, '1-5': 0, '6-20': 0, '21+': 0 } });
  assert.deepEqual(stats.joins_30d, { pending: 0, approved: 0, expired: 0, locked: 0, denied: 0 });
  assert.deepEqual(stats.languages, {});
  assert.deepEqual(stats.daily, zeroDays());
  assert.equal(stats.test_homes_excluded, 0);
});

test('an admin who is only a member of a real home does not make it a test home; only the OWNER counts', () => {
  const db = openDb(':memory:');
  const k = kit(db);
  const home = k.home({ created: NOW - DAY });
  k.member(home, { role: 'owner', joined: NOW - DAY });
  k.member(home, { sender: ADMIN, joined: NOW - DAY });
  const stats = adminStats(db, { now: NOW, hashes: adminHashes(db, { numbers: ADMIN }) });
  assert.equal(stats.test_homes_excluded, 0);
  assert.equal(stats.homes.total, 1);
  assert.equal(stats.people.members, 2);
});

test('messages of the demo phone line (public turns) are not counted as use', () => {
  const db = openDb(':memory:');
  const k = kit(db);
  const now = Date.UTC(2026, 11, 15, 12, 0);
  k.turn('in', now - 60_000);
  db.prepare("INSERT INTO turns (at, who, direction, text, media, public) VALUES (?, 'u_0123456789', 'in', '', 0, 1)").run(now - 30_000);
  const { daily } = adminStats(db, { now });
  assert.equal(daily.at(-1).messages_in, 1);
});

test('the day of a row is its Europe/Berlin calendar day, not its UTC day', () => {
  const db = openDb(':memory:');
  const k = kit(db);
  const now = Date.UTC(2026, 11, 15, 23, 30); // 16 Dec 00:30 in Berlin
  k.turn('in', Date.UTC(2026, 11, 15, 23, 10)); // 16 Dec 00:10 in Berlin
  k.turn('in', Date.UTC(2026, 11, 15, 22, 50)); // 15 Dec 23:50 in Berlin
  const { daily } = adminStats(db, { now });
  assert.equal(daily.at(-1).day, '2026-12-16');
  assert.equal(daily.at(-2).day, '2026-12-15');
  assert.equal(daily[0].day, '2026-12-03');
  assert.equal(daily.at(-1).messages_in, 1);
  assert.equal(daily.at(-2).messages_in, 1);
});

test('Berlin days follow the clock changes: 23 hours in spring, 25 in autumn, always 14 days, oldest first', () => {
  const spring = berlinDays(Date.UTC(2026, 2, 31, 10));
  assert.equal(spring.length, 14);
  assert.equal(spring[0].day, '2026-03-18');
  assert.equal(spring.at(-1).day, '2026-03-31');
  const short = spring.find((d) => d.day === '2026-03-29');
  assert.equal(short.end - short.start, 23 * HOUR);
  assert.equal(short.start, Date.UTC(2026, 2, 28, 23), 'midnight in Berlin is 23:00 UTC before the change');
  assert.equal(spring.find((d) => d.day === '2026-03-30').start, Date.UTC(2026, 2, 29, 22), 'and 22:00 UTC after it');

  const autumn = berlinDays(Date.UTC(2026, 9, 28, 12));
  const long = autumn.find((d) => d.day === '2026-10-25');
  assert.equal(long.end - long.start, 25 * HOUR);
  for (const days of [spring, autumn]) {
    for (let i = 1; i < days.length; i++) assert.equal(days[i].start, days[i - 1].end, 'no gap and no overlap');
  }
});

test('the languages are base codes only: de-DE is de, anything that is not a language code is unknown', () => {
  const db = openDb(':memory:');
  const k = kit(db);
  const home = k.home({ created: NOW });
  k.member(home, { role: 'owner', lang: 'de-DE', joined: NOW });
  k.member(home, { lang: 'DE', joined: NOW });
  k.member(home, { lang: 'pt_BR', joined: NOW });
  k.member(home, { lang: 'Maple Street 4', joined: NOW });
  k.member(home, { lang: '', preferred: 'fr', joined: NOW });
  k.member(home, { lang: null, preferred: null, joined: NOW });
  assert.deepEqual(adminStats(db, { now: NOW }).languages, { de: 2, unknown: 2, fr: 1, pt: 1 });
});

test('the join counts: a pending request past its time is expired, only the last 30 days count', () => {
  const db = openDb(':memory:');
  const k = kit(db);
  const home = k.home({ created: NOW });
  k.join(home, 'pending', NOW - 30 * DAY + MIN, NOW - 30 * DAY + 16 * MIN); // inside, ran out
  k.join(home, 'approved', NOW - 30 * DAY - MIN); // just outside
  k.join(home, 'denied', NOW);
  assert.deepEqual(adminStats(db, { now: NOW }).joins_30d, { pending: 0, approved: 0, expired: 1, locked: 0, denied: 1 });
});

// ---- privacy ----

/** Every key is a plain name (or a bucket or a language code) and every value a finite number, except the day strings. */
function assertOnlyCounts(value, at = '$') {
  if (Array.isArray(value)) value.forEach((v, i) => assertOnlyCounts(v, `${at}[${i}]`));
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      assert.match(k, /^[a-z0-9_+-]+$/, `${at}: key ${k}`);
      assertOnlyCounts(v, `${at}.${k}`);
    }
  } else if (typeof value === 'number') assert.ok(Number.isFinite(value) && value >= 0, at);
  else {
    assert.match(at, /^\$\.daily\[\d+\]\.day$/, `${at}: only the day strings are text`);
    assert.match(value, /^\d{4}-\d{2}-\d{2}$/, at);
  }
}

test('privacy: seeded with distinctive private strings, none of them is anywhere in the stats; only numbers, day strings and language codes', async (t) => {
  const ctx = await setup(t);
  const { w } = ctx;
  const secrets = [];
  const note = (...s) => secrets.push(...s);

  // real homes through the real flow: phone numbers, chat ids, items, places, photos, display names, invite codes
  const people = ['+10000000001', '+10000000002', '+10000000003'];
  w.brain.next = (input) =>
    decision({
      reply: 'Saved.',
      actions: [{ type: 'add_items', place: 'Zephyr Cellar Shelf 9', use_photo: Boolean(input.images?.length), items: [{ name: 'Quokka Lantern 7Q', description: 'Wobbly Vermilion Description', tags: ['tag-pelican-77'] }] }],
    });
  await w.send(people[0], 'the quokka lantern is in the zephyr cellar', w.photo());
  await w.send(people[1], 'secret message text about the pelican');
  await w.send(people[2], 'another private sentence');
  note('Quokka Lantern 7Q', 'Zephyr Cellar Shelf 9', 'Wobbly Vermilion Description', 'tag-pelican-77', 'pelican', 'zephyr', 'quokka', 'private sentence', ...people);
  for (const p of people) note(chatIdFor(p));

  // a test home too (the admin), with its own strings
  await w.send(ADMIN, 'the admin lamp is in the admin shed');
  note(ADMIN);

  // names, hints, home names, invite codes, join requests: set by hand
  w.db.prepare("UPDATE members SET display_name = 'Ottoline Fairweather'").run();
  w.db.prepare("UPDATE homes SET name = 'The Marmalade Estate'").run();
  note('Ottoline', 'Fairweather', 'Marmalade');
  for (const r of w.db.prepare('SELECT invite_code FROM homes').all()) note(r.invite_code);
  w.db.prepare("INSERT INTO invites (home_id, sender_hash, lang, name, hint, created_at) SELECT id, 'h-invite-1', 'en', 'Granny Wilhelmina', '***77', ? FROM homes LIMIT 1").run(w.clock.t);
  note('Granny Wilhelmina', '***77');
  w.db.prepare("INSERT INTO turns (at, who, direction, text, media) VALUES (?, 'u_deadbeef01', 'in', 'turns text with a Walrus Passphrase', 0)").run(w.clock.t);
  note('Walrus Passphrase', 'u_deadbeef01');
  // ids of everything
  for (const table of ['homes', 'members', 'items', 'photos']) for (const r of w.db.prepare(`SELECT id FROM ${table}`).all()) note(r.id);
  for (const r of w.db.prepare('SELECT hint FROM members WHERE hint IS NOT NULL').all()) note(r.hint);
  for (const r of w.db.prepare('SELECT sender_hash FROM members').all()) note(r.sender_hash);
  for (const r of w.db.prepare('SELECT path FROM photos').all()) note(r.path);

  const cookie = await login(ctx);
  const res = await ctx.call('GET', '/api/admin/stats', { cookie });
  assert.equal(res.status, 200);
  const body = res.raw;
  assert.ok(secrets.length > 25, `${secrets.length} private strings were seeded`);
  for (const secret of secrets) assert.ok(!body.toLowerCase().includes(String(secret).toLowerCase()), `the stats must not contain ${JSON.stringify(secret)}`);
  assert.doesNotMatch(body, /\*\*\*|chat_|@|\+\d{6,}|[0-9a-f]{8}-[0-9a-f]{4}-/i, 'no hint, chat id, e-mail, phone number or id shape');

  // the exact top-level keys
  assert.deepEqual(Object.keys(res.json).sort(), ['daily', 'generated_at', 'homes', 'joins_30d', 'languages', 'people', 'test_homes_excluded', 'things']);
  assert.deepEqual(Object.keys(res.json.homes).sort(), ['active_7d', 'by_size', 'storing', 'total']);
  assert.deepEqual(Object.keys(res.json.people).sort(), ['invites_open', 'joined_by_code', 'members']);
  assert.deepEqual(Object.keys(res.json.things).sort(), ['items', 'per_home', 'photos', 'with_photo']);
  assert.deepEqual(Object.keys(res.json.joins_30d), ['pending', 'approved', 'expired', 'locked', 'denied']);
  for (const row of res.json.daily) assert.deepEqual(Object.keys(row), ['day', 'new_homes', 'items_added', 'items_moved', 'messages_in', 'messages_out']);

  assertOnlyCounts(res.json);
  assert.deepEqual(Object.keys(res.json.languages).filter((k) => !/^(?:[a-z]{2,3}|unknown)$/.test(k)), []);
  assert.equal(res.json.test_homes_excluded, 1);
  assert.equal(res.json.homes.total, 3);
});

test('privacy: the numbers do not depend on any text column, so they are the same when those hold only scrambled data', () => {
  const db = openDb(':memory:');
  const world = seedWorld(db);
  const opts = { now: NOW, hashes: new Set([world.adminHash]) };
  const before = adminStats(db, opts);

  // what a storage layer that encrypts the text columns leaves in them: opaque bytes, not words
  db.exec(`
    UPDATE items SET name = 'enc:' || hex(randomblob(12)), description = 'enc:' || hex(randomblob(12)), place = 'enc:' || hex(randomblob(12)), tags = 'enc:' || hex(randomblob(12));
    UPDATE members SET display_name = 'enc:' || hex(randomblob(12)), chat_id = 'enc:' || hex(randomblob(12)), hint = 'enc:' || hex(randomblob(6));
    UPDATE homes SET name = 'enc:' || hex(randomblob(12));
    UPDATE turns SET text = 'enc:' || hex(randomblob(12));
    UPDATE item_history SET from_place = 'enc:' || hex(randomblob(12)), to_place = 'enc:' || hex(randomblob(12));
    UPDATE photos SET path = 'enc:' || hex(randomblob(12));
    UPDATE join_requests SET chat_id = 'enc:' || hex(randomblob(12)), hint = 'enc:' || hex(randomblob(6));
    UPDATE invites SET name = 'enc:' || hex(randomblob(12)), hint = 'enc:' || hex(randomblob(6));
  `);
  assert.deepEqual(adminStats(db, opts), before);
});

test('privacy: the SQL of the stats names no text column at all', async () => {
  const source = await readFile(path.join(ROOT, 'src', 'core', 'admin.js'), 'utf8');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/\s\/\/ .*$/gm, '');
  const forbidden = ['name', 'place', 'description', 'tags', 'display_name', 'chat_id', 'invite_code', 'hint', 'text', 'path', 'from_place', 'to_place', 'seasonal', 'payload', 'summary', 'inverse', 'who', 'code_hash', 'mime'];
  for (const word of forbidden) assert.equal(new RegExp(`\\b${word}\\b`, 'i').test(code), false, `src/core/admin.js must not use the column ${word}`);
});

test('the API serves the stats of the live database, with test homes taken from ADMIN_NUMBERS on every request', async (t) => {
  const ctx = await setup(t);
  const k = kit(ctx.w.db);
  const home = k.home({ created: ctx.w.clock.t - DAY });
  k.member(home, { role: 'owner', sender: ADMIN, joined: ctx.w.clock.t - DAY });
  const cookie = await login(ctx);
  const first = await ctx.call('GET', '/api/admin/stats', { cookie });
  assert.equal(first.json.test_homes_excluded, 1);
  assert.equal(first.json.homes.total, 0);
  assert.equal(first.json.generated_at, ctx.w.clock.t);
  ctx.state.numbers = `${ADMIN}, +10000000008`;
  const second = await ctx.call('GET', '/api/admin/stats', { cookie });
  assert.equal(second.json.test_homes_excluded, 1, 'still the same one');
  ctx.state.numbers = '+10000000008';
  const third = await ctx.call('GET', '/api/admin/stats', { cookie });
  assert.equal(third.json.test_homes_excluded, 0, 'no longer an admin: the home counts');
  assert.equal(third.json.homes.total, 1);
});
