// The owner's dashboard: the magic link in chat, the session, the endpoints and the demo twin.
// Real HTTP on a local port, in the same process, with a fake database world, a fake sender and a
// fake clock. No network, no real phone numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { writeFile } from 'node:fs/promises';
import { COPY } from '../src/agent.js';
import { createDemoGuard, createWindowLimiter } from '../src/demo-guard.js';
import { SEED, createDemoSandbox } from '../src/demo.js';
import { createDemoHomeApi, createHomeApi } from '../src/home-api.js';
import { createDashboardToken, endSession, exchangeToken, getSession, MAX_OPEN_TOKENS, SESSION_TTL_MS, TOKEN_TTL_MS } from '../src/core/dashboard.js';
import { addInvite } from '../src/core/invites.js';
import { parseHiddenLangs } from '../src/lang.js';
import { chatIdFor, decision, fakeBrain, homeCodeOfChat, itemRowsNamed, joinWithApproval, makeWorld, memberRowByChat } from './helpers.mjs';

const A = '+10000000001'; // owner of the first home
const B = '+10000000002';
const C = '+10000000003';
const D = '+10000000004'; // owner of the second home
const E = '+10000000005';
const PUBLIC = 'https://home.example';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const ALL_LANGS = [
  { code: 'en', label: 'English' },
  { code: 'de', label: 'German' },
  { code: 'es', label: 'Spanish' },
  { code: 'fr', label: 'French' },
  { code: 'ar', label: 'Arabic' },
];

const text = (reply) => reply.parts[0].value;
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const memberOf = (w, sender) => memberRowByChat(w.db, chatIdFor(sender));
const homeCode = (w, owner) => homeCodeOfChat(w.db, chatIdFor(owner));
const tokenOf = (reply) => /#t=([A-Za-z0-9_-]{43})$/.exec(text(reply))?.[1];
const addAction = (place, names, extra = {}) => ({ type: 'add_items', place, use_photo: false, items: names.map((name) => ({ name })), ...extra });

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
  return async function call(method, path, { body, cookie, headers = {}, contentType } = {}) {
    const h = { ...headers };
    if (cookie) h.Cookie = cookie;
    const init = { method, headers: h };
    if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
    if (method !== 'GET' && contentType !== false) h['Content-Type'] = contentType ?? 'application/json';
    else if (contentType) h['Content-Type'] = contentType;
    const res = await fetch(`${base}${path}`, init);
    const raw = Buffer.from(await res.arrayBuffer());
    let json = null;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      // not JSON (a photo)
    }
    return { status: res.status, json, headers: res.headers, raw };
  };
}

/** A world with the owner A, the dashboard API on a local port, a fake sender and a fake clock. */
async function setup(t, { hidden = [], send, limiter } = {}) {
  const w = await makeWorld();
  t.after(() => w.cleanup());
  w.deps.publicUrl = PUBLIC;
  const sent = [];
  const logs = [];
  const state = { hidden };
  const api = createHomeApi({
    db: w.db,
    send: send ?? (async (chatId, parts) => void sent.push({ chatId, text: parts[0].value })),
    now: () => w.clock.t,
    dataDir: w.dataDir,
    hiddenLangs: () => state.hidden,
    limiter,
    log: (line) => logs.push(line),
  });
  const call = await serve(t, api.handle);
  await w.send(A, 'START');
  return { w, call, sent, logs, state };
}

/** The owner asks for the link in chat and trades it for a session. Returns the cookie header value. */
async function login(ctx, owner = A) {
  const link = await ctx.w.send(owner, 'dashboard');
  const token = tokenOf(link);
  assert.ok(token, 'the owner got a link');
  const res = await ctx.call('POST', '/api/home/session', { body: { token } });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  return `home_session=${/home_session=([^;]+)/.exec(res.headers.get('set-cookie'))[1]}`;
}

// ---- the magic link in chat ----

test('"dashboard" gives the owner a link with a one-time token after the #, valid 15 minutes, stored hashed', async (t) => {
  const { w } = await setup(t);
  const r = await w.send(A, 'dashboard');
  assert.match(text(r), new RegExp(`^Here is your dashboard link\\. It works once, for 15 minutes:\\n${PUBLIC}/home#t=[A-Za-z0-9_-]{43}$`));
  const token = tokenOf(r);
  assert.equal(Buffer.from(token, 'base64url').length, 32, '32 random bytes');
  assert.ok(!r.summary.includes(token), 'the log and mirror summary has no token');
  assert.match(r.summary, /\[link\]/);
  assert.ok(!text(r).split('#')[0].includes(token), 'the token is not in the part a server can see');

  const row = w.db.prepare('SELECT * FROM dashboard_tokens').get();
  assert.equal(row.expires_at - row.created_at, 15 * MIN);
  assert.equal(row.used_at, null);
  assert.match(row.token_hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(w.db.prepare('SELECT * FROM dashboard_tokens').all()).includes(token), 'only the hash is stored');
  assert.equal(r.notify, undefined);
});

test('the dashboard word works in German, Spanish, French and Arabic, and a language word picks the reply language', async (t) => {
  const { w } = await setup(t);
  const cases = [
    ['settings', /^Here is your dashboard link/],
    ['Einstellungen', /^Hier ist dein Dashboard-Link/],
    ['ajustes', /^Aquí está el enlace de tu panel/],
    ['paramètres', /^Voici le lien de ton tableau de bord/],
    ['tableau de bord', /^Voici le lien/],
    ['\u0644\u0648\u062d\u0629 \u0627\u0644\u062a\u062d\u0643\u0645', /^\u0647\u0630\u0627 \u0631\u0627\u0628\u0637 \u0644\u0648\u062d\u0629/],
    ['  Dashboard!  ', /^Here is your dashboard link/],
  ];
  for (const [word, expected] of cases) {
    const r = await w.send(A, word);
    assert.match(text(r), expected, word);
    assert.ok(tokenOf(r), word);
  }
  assert.equal(count(w.db, 'dashboard_tokens'), MAX_OPEN_TOKENS, 'at most 5 unused tokens are kept per owner');
});

test('a sentence that only contains the word is a normal message, not a link request', async (t) => {
  const { w } = await setup(t);
  w.brain.next = decision({ reply: 'Saved.' });
  const r = await w.send(A, 'dashboard cables are in the drawer');
  assert.equal(text(r), 'Saved.');
  assert.equal(count(w.db, 'dashboard_tokens'), 0);
});

test('only the owner gets a link: a member is told politely and no token is made', async (t) => {
  const { w } = await setup(t);
  await w.send(B, 'START');
  await joinWithApproval(w, A, B);
  const r = await w.send(B, 'dashboard');
  assert.equal(text(r), 'Only the owner of the home can open the dashboard.');
  assert.equal(count(w.db, 'dashboard_tokens'), 0);
  const de = await w.send(B, 'Einstellungen');
  assert.match(text(de), /^Nur die Person, der das Zuhause gehört/);
  assert.equal(count(w.db, 'dashboard_tokens'), 0);
});

test('without PUBLIC_URL the reply explains the relative path; a bad address is never trusted', async (t) => {
  const { w } = await setup(t);
  w.deps.publicUrl = '';
  delete process.env.PUBLIC_URL;
  const r = await w.send(A, 'dashboard');
  assert.match(text(r), /\/home#t=[A-Za-z0-9_-]{43}$/);
  assert.match(text(r), /I don't know this app's web address/);
  assert.doesNotMatch(text(r), /https?:\/\//);
  w.deps.publicUrl = 'https://evil.example/path?x=1';
  assert.doesNotMatch(text(await w.send(A, 'dashboard')), /evil\.example/);
});

test('every token is different and a token of one owner never opens another home', async (t) => {
  const { w, call } = await setup(t);
  await w.send(D, 'START');
  const tA = tokenOf(await w.send(A, 'dashboard'));
  const tD = tokenOf(await w.send(D, 'dashboard'));
  assert.notEqual(tA, tD);
  const sessionA = await call('POST', '/api/home/session', { body: { token: tA } });
  const cookie = `home_session=${/home_session=([^;]+)/.exec(sessionA.headers.get('set-cookie'))[1]}`;
  const me = await call('GET', '/api/home', { cookie });
  assert.equal(me.json.home.invite_code, homeCode(w, A));
  assert.equal(me.json.me.member_id, memberOf(w, A).id);
});

// ---- the session ----

test('POST /api/home/session trades the token once for an HttpOnly Secure SameSite=Strict cookie (2 hours)', async (t) => {
  const { w, call } = await setup(t);
  const token = tokenOf(await w.send(A, 'dashboard'));
  const res = await call('POST', '/api/home/session', { body: { token } });
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.json).sort(), ['expires_at', 'ok']);
  assert.equal(res.json.expires_at, w.clock.t + SESSION_TTL_MS);
  assert.equal(SESSION_TTL_MS, 2 * HOUR);
  const cookie = res.headers.get('set-cookie');
  assert.match(cookie, /^home_session=[A-Za-z0-9_-]{43};/);
  for (const part of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/api/home', 'Max-Age=7200']) assert.ok(cookie.includes(part), part);
  assert.ok(!JSON.stringify(res.json).includes(token));

  const value = /home_session=([^;]+)/.exec(cookie)[1];
  const stored = w.db.prepare('SELECT * FROM dashboard_sessions').all();
  assert.equal(stored.length, 1);
  assert.ok(!JSON.stringify(stored).includes(value), 'the session value is stored only as a hash');
  assert.equal(w.db.prepare('SELECT used_at FROM dashboard_tokens').get().used_at, w.clock.t);

  const again = await call('POST', '/api/home/session', { body: { token } });
  assert.equal(again.status, 401, 'one time only');
  assert.deepEqual(again.json, { error: 'invalid_token' });
  assert.equal(again.headers.get('set-cookie'), null);
});

test('an expired, unknown or malformed token is refused with the same answer', async (t) => {
  const { w, call } = await setup(t);
  const token = tokenOf(await w.send(A, 'dashboard'));
  w.clock.t += TOKEN_TTL_MS + 1000;
  const late = await call('POST', '/api/home/session', { body: { token } });
  assert.deepEqual([late.status, late.json], [401, { error: 'invalid_token' }]);
  for (const bad of ['nope', 'a'.repeat(43), '', 42, null, ['x'], undefined]) {
    const res = await call('POST', '/api/home/session', { body: { token: bad } });
    assert.deepEqual([res.status, res.json], [401, { error: 'invalid_token' }], JSON.stringify(bad));
  }
  assert.equal(count(w.db, 'dashboard_sessions'), 0);
});

test('a token that is one second short of 15 minutes still works', async (t) => {
  const { w, call } = await setup(t);
  const token = tokenOf(await w.send(A, 'dashboard'));
  w.clock.t += TOKEN_TTL_MS - 1000;
  assert.equal((await call('POST', '/api/home/session', { body: { token } })).status, 200);
});

test('the session lasts 2 hours, then every call says unauthorized and clears the cookie', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  assert.equal((await ctx.call('GET', '/api/home', { cookie })).status, 200);
  ctx.w.clock.t += 2 * HOUR - 1000;
  assert.equal((await ctx.call('GET', '/api/home', { cookie })).status, 200);
  ctx.w.clock.t += 2000;
  const gone = await ctx.call('GET', '/api/home', { cookie });
  assert.deepEqual([gone.status, gone.json], [401, { error: 'unauthorized' }]);
  assert.match(gone.headers.get('set-cookie'), /home_session=;.*Max-Age=0/);
  assert.equal(count(ctx.w.db, 'dashboard_sessions'), 0, 'the expired row is gone');
});

test('no cookie, a garbage cookie and a cookie of another name are all unauthorized', async (t) => {
  const ctx = await setup(t);
  await login(ctx);
  for (const cookie of [undefined, 'home_session=abc', `home_session=${'a'.repeat(43)}`, 'other=1', `session=${'b'.repeat(43)}`]) {
    const res = await ctx.call('GET', '/api/home', { cookie });
    assert.deepEqual([res.status, res.json], [401, { error: 'unauthorized' }], String(cookie));
  }
});

test('logout ends the session; logging out twice is fine', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  const out = await ctx.call('POST', '/api/home/logout', { cookie, body: {} });
  assert.deepEqual([out.status, out.json], [200, { ok: true }]);
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  assert.equal((await ctx.call('GET', '/api/home', { cookie })).status, 401);
  assert.equal((await ctx.call('POST', '/api/home/logout', { cookie, body: {} })).status, 200);
  assert.equal((await ctx.call('POST', '/api/home/logout', { body: {} })).status, 200);
});

test('the token exchange is limited per address: 10 in 10 minutes, then 429 with Retry-After', async (t) => {
  const clock = { t: 1_800_000_000_000 };
  const ctx = await setup(t, { limiter: createWindowLimiter({ now: () => clock.t }) });
  const bad = () => ctx.call('POST', '/api/home/session', { body: { token: 'a'.repeat(43) }, headers: { 'x-forwarded-for': '203.0.113.7' } });
  for (let i = 1; i <= 10; i++) assert.equal((await bad()).status, 401, `try ${i}`);
  const limited = await bad();
  assert.deepEqual([limited.status, limited.json], [429, { error: 'too_many_requests' }]);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);

  // a good token from the blocked address is not tried either
  const token = tokenOf(await ctx.w.send(A, 'dashboard'));
  const still = await ctx.call('POST', '/api/home/session', { body: { token }, headers: { 'x-forwarded-for': '203.0.113.7' } });
  assert.equal(still.status, 429);
  // another address has its own allowance, and so does the same one 10 minutes later
  const other = await ctx.call('POST', '/api/home/session', { body: { token }, headers: { 'x-forwarded-for': '203.0.113.8' } });
  assert.equal(other.status, 200);
  clock.t += 10 * MIN + 1000;
  assert.equal((await bad()).status, 401);
});

test('core: exchangeToken, getSession and endSession, including a member who is not the owner any more', async (t) => {
  const { w } = await setup(t);
  const owner = memberOf(w, A);
  const made = createDashboardToken(w.db, owner, { now: w.clock.t });
  const traded = exchangeToken(w.db, made.token, { now: w.clock.t });
  assert.equal(traded.ok, true);
  assert.equal(getSession(w.db, traded.session, { now: w.clock.t }).ok, true);
  w.db.prepare(`UPDATE members SET role = 'member' WHERE id = ?`).run(owner.id);
  assert.deepEqual(getSession(w.db, traded.session, { now: w.clock.t }), { ok: false, reason: 'owner_only' });
  endSession(w.db, traded.session);
  assert.deepEqual(getSession(w.db, traded.session, { now: w.clock.t }), { ok: false, reason: 'unauthorized' });
  assert.deepEqual(createDashboardToken(w.db, owner.id, { now: w.clock.t }), { ok: false, reason: 'owner_only' });
  // a token made while owner is useless once the member stopped being the owner
  w.db.prepare(`UPDATE members SET role = 'owner' WHERE id = ?`).run(owner.id);
  const again = createDashboardToken(w.db, owner, { now: w.clock.t });
  w.db.prepare(`UPDATE members SET role = 'member' WHERE id = ?`).run(owner.id);
  assert.deepEqual(exchangeToken(w.db, again.token, { now: w.clock.t }), { ok: false, reason: 'invalid_token' });
});

// ---- who may use it ----

test('owner only: a session of someone who is not the owner (any more) gets 403 and changes nothing', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  ctx.w.db.prepare(`UPDATE members SET role = 'member' WHERE id = ?`).run(memberOf(ctx.w, A).id);
  for (const [method, path, body] of [
    ['GET', '/api/home'],
    ['POST', '/api/home/invites', { contact: '+10000000077', lang: 'de' }],
    ['DELETE', '/api/home/items/00000000-0000-4000-8000-000000000000'],
  ]) {
    const res = await ctx.call(method, path, { cookie, body });
    assert.deepEqual([res.status, res.json], [403, { error: 'owner_only' }], `${method} ${path}`);
  }
  assert.equal(count(ctx.w.db, 'invites'), 0);
});

test('a session whose owner left the home is unauthorized and deleted', async (t) => {
  const ctx = await setup(t);
  await ctx.w.send(B, 'START');
  await joinWithApproval(ctx.w, A, B);
  const cookie = await login(ctx);
  // the owner moves to another home: B becomes the owner of the old one, A's access ends
  await ctx.w.send(D, 'START');
  await joinWithApproval(ctx.w, D, A);
  const res = await ctx.call('GET', '/api/home', { cookie });
  assert.equal(res.status, 401);
  assert.equal(count(ctx.w.db, 'dashboard_sessions'), 0);
});

test('the content type guard: every state-changing request needs application/json, else 415', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  const cases = [
    ['POST', '/api/home/invites', { contact: '+10000000077', lang: 'de' }],
    ['DELETE', '/api/home/invites/1'],
    ['POST', '/api/home/requests/00000000-0000-4000-8000-000000000000/approve'],
    ['PATCH', '/api/home/members/00000000-0000-4000-8000-000000000000', { preferred_lang: 'de' }],
    ['DELETE', '/api/home/members/00000000-0000-4000-8000-000000000000'],
    ['DELETE', '/api/home/items/00000000-0000-4000-8000-000000000000'],
    ['PATCH', '/api/home/items/00000000-0000-4000-8000-000000000000', { place: 'attic' }],
    ['POST', '/api/home/undo', {}],
    ['POST', '/api/home/logout', {}],
    ['POST', '/api/home/session', { token: 'a'.repeat(43) }],
  ];
  for (const [method, path, body] of cases) {
    for (const contentType of [false, 'text/plain', 'application/x-www-form-urlencoded', 'multipart/form-data; boundary=x', 'application/jsonp', 'text/json']) {
      const res = await ctx.call(method, path, { cookie, body: body === undefined ? undefined : typeof body === 'object' ? JSON.stringify(body) : body, contentType });
      assert.deepEqual([res.status, res.json], [415, { error: 'unsupported_media_type' }], `${method} ${path} ${contentType}`);
    }
  }
  assert.equal(count(ctx.w.db, 'invites'), 0);
  // a charset after the type is fine, and a read needs no content type
  const ok = await ctx.call('POST', '/api/home/invites', { cookie, body: { contact: '+10000000077', lang: 'de' }, contentType: 'application/json; charset=utf-8' });
  assert.equal(ok.status, 201);
  assert.equal((await ctx.call('GET', '/api/home', { cookie })).status, 200);
});

test('a broken body is a 400, a huge one a 413, and a body that is not an object is a 400', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  for (const body of ['{not json', '[1,2]', 'null', '"text"', '42']) {
    const res = await ctx.call('POST', '/api/home/invites', { cookie, body });
    assert.deepEqual([res.status, res.json], [400, { error: 'invalid_json' }], body);
  }
  const big = await ctx.call('POST', '/api/home/invites', { cookie, body: JSON.stringify({ contact: 'x'.repeat(30_000), lang: 'de' }) });
  assert.deepEqual([big.status, big.json], [413, { error: 'body_too_large' }]);
});

test('unknown routes are 404 and wrong methods 405, under /api/home only', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  assert.deepEqual((await ctx.call('GET', '/api/home/nothing', { cookie })).json, { error: 'not_found' });
  const wrong = await ctx.call('PUT', '/api/home', { cookie, body: {} });
  assert.deepEqual([wrong.status, wrong.json], [405, { error: 'method_not_allowed' }]);
  assert.equal((await ctx.call('GET', '/api/homework')).status, 404, 'not part of the dashboard API, left to the server');
  assert.equal((await ctx.call('GET', '/api/home/session', { cookie })).status, 405);
});

// ---- reading ----

test('GET /api/home has exactly the agreed keys and field names, times in epoch milliseconds', async (t) => {
  const ctx = await setup(t);
  const { w } = ctx;
  await w.send(B, 'START');
  await joinWithApproval(w, A, B);
  w.brain.next = decision({ actions: [addAction('hall closet', ['umbrella', 'scarf'])] });
  await w.send(A, 'umbrella and scarf in the hall closet');
  w.brain.next = decision({ actions: [addAction('shed', ['spade'], { use_photo: true })] });
  await w.send(B, 'spade in the shed', w.photo());
  addInvite(w.db, { homeId: memberOf(w, A).home_id, contact: '+10000000077', lang: 'de', name: 'Oma', now: w.clock.t });
  await w.send(C, 'START');
  await w.send(C, `JOIN ${homeCode(w, A)}`);
  const cookie = await login(ctx);

  const res = await ctx.call('GET', '/api/home', { cookie });
  assert.equal(res.status, 200);
  const body = res.json;
  assert.deepEqual(Object.keys(body).sort(), ['export_ready', 'home', 'invites', 'items', 'languages', 'me', 'members', 'requests']);
  assert.deepEqual(body.home, { name: null, invite_code: homeCode(w, A) });
  assert.deepEqual(body.me, { member_id: memberOf(w, A).id, role: 'owner' });
  assert.deepEqual(body.languages, ALL_LANGS);

  assert.equal(body.members.length, 2);
  for (const m of body.members) assert.deepEqual(Object.keys(m), ['id', 'display_name', 'name', 'number', 'hint', 'role', 'lang', 'preferred_lang', 'joined_at', 'can_delete', 'can_erase']);
  const [first, second] = body.members;
  assert.deepEqual([first.display_name, first.role, first.hint], ['Member 1', 'owner', '***01']);
  assert.deepEqual([second.display_name, second.role, second.hint], ['Member 2', 'member', '***02']);
  assert.ok(Number.isInteger(first.joined_at) && first.joined_at > 1e12, 'epoch milliseconds');

  assert.equal(body.invites.length, 1);
  assert.deepEqual(Object.keys(body.invites[0]), ['id', 'hint', 'name', 'lang', 'created_at', 'can_delete', 'can_erase']);
  assert.deepEqual([body.invites[0].hint, body.invites[0].name, body.invites[0].lang], ['***77', 'Oma', 'de']);

  assert.equal(body.requests.length, 2, "B's approved request and C's pending one, newest first");
  for (const r of body.requests) assert.deepEqual(Object.keys(r), ['id', 'hint', 'created_at', 'expires_at', 'status']);
  assert.deepEqual(body.requests.map((r) => [r.hint, r.status]), [['***03', 'pending'], ['***02', 'approved']]);
  assert.equal(body.requests[0].expires_at - body.requests[0].created_at, 15 * MIN);

  assert.equal(body.items.length, 3);
  for (const item of body.items) assert.deepEqual(Object.keys(item), ['id', 'name', 'place', 'description', 'has_photo', 'saved_by', 'updated_at', 'held_by', 'held_since', 'count', 'secret']);
  const spade = body.items.find((i) => i.name === 'spade');
  assert.deepEqual([spade.has_photo, spade.saved_by, spade.place], [true, 'Member 2', 'shed']);
  assert.equal(body.items.find((i) => i.name === 'umbrella').has_photo, false);
  assert.equal(body.items.find((i) => i.name === 'umbrella').saved_by, 'Member 1');
  assert.ok(Number.isInteger(spade.updated_at));
});

test('an empty home: one member, nothing else, every list is an array', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  const { json } = await ctx.call('GET', '/api/home', { cookie });
  assert.equal(json.members.length, 1);
  assert.deepEqual([json.invites, json.requests, json.items], [[], [], []]);
});

test('a request shows as expired once its 15 minutes are over, and the code is never in the answer', async (t) => {
  const ctx = await setup(t);
  const { w } = ctx;
  await w.send(B, 'START');
  const asked = await w.send(B, `JOIN ${homeCode(w, A)}`);
  const pin = /\b(\d{4})\b/.exec(asked.notify[0].parts[0].value)[1];
  const cookie = await login(ctx);
  assert.equal((await ctx.call('GET', '/api/home', { cookie })).json.requests[0].status, 'pending');
  w.clock.t += 16 * MIN;
  const { json } = await ctx.call('GET', '/api/home', { cookie });
  assert.equal(json.requests[0].status, 'expired');
  assert.ok(!JSON.stringify(json).includes(`"${pin}"`) && !JSON.stringify(json).includes('code_hash'));
  // a locked request shows as locked
  w.clock.t += HOUR;
  const again = await w.send(B, `JOIN ${homeCode(w, A)}`);
  const wrong = String((Number(/\b(\d{4})\b/.exec(again.notify[0].parts[0].value)[1]) + 1) % 10000).padStart(4, '0');
  for (let i = 0; i < 3; i++) await w.send(B, wrong);
  assert.equal((await ctx.call('GET', '/api/home', { cookie: await relog(ctx) })).json.requests[0].status, 'locked');
});

async function relog(ctx) {
  ctx.w.clock.t += 1000;
  return login(ctx);
}

test('the answers never hold a phone number, an e-mail, a hash, a chat id or a token', async (t) => {
  const ctx = await setup(t);
  const { w } = ctx;
  await w.send(B, 'START');
  await joinWithApproval(w, A, B);
  w.brain.next = decision({ actions: [addAction('desk', ['passport'])] });
  await w.send(B, 'passport in the desk');
  assert.equal(addInvite(w.db, { homeId: memberOf(w, A).home_id, contact: '+4915123456789', lang: 'fr', name: 'Papa', now: w.clock.t }).ok, true);
  assert.equal(addInvite(w.db, { homeId: memberOf(w, A).home_id, contact: 'Mom@Example.COM', lang: 'es', now: w.clock.t }).ok, true);
  await w.send(C, 'START');
  await w.send(C, `JOIN ${homeCode(w, A)}`);
  const cookie = await login(ctx);

  const bodies = [];
  const read = await ctx.call('GET', '/api/home', { cookie });
  bodies.push(read);
  const snapshot = read.json;
  bodies.push(await ctx.call('POST', '/api/home/invites', { cookie, body: { contact: '+4930123456789', lang: 'de' } }));
  bodies.push(await ctx.call('POST', '/api/home/invites', { cookie, body: { contact: 'nobody', lang: 'de' } }));
  bodies.push(await ctx.call('PATCH', `/api/home/members/${snapshot.members[1].id}`, { cookie, body: { preferred_lang: 'es' } }));
  bodies.push(await ctx.call('POST', `/api/home/requests/${snapshot.requests[0].id}/deny`, { cookie, body: {} }));
  bodies.push(await ctx.call('GET', '/api/home', { cookie }));
  const dump = bodies.map((b) => b.raw.toString('utf8')).join('\n');

  for (const secret of ['4915123456789', '15123456789', '4930123456789', '10000000001', '10000000002', '10000000003', 'mom@example', 'Mom@', 'chat_1', 'chat_2', 'chat_3', 'sender_hash', 'code_hash', 'token_hash', 'home_session']) {
    assert.ok(!dump.toLowerCase().includes(secret.toLowerCase()), `the answers must not contain ${secret}`);
  }
  assert.ok(!/[0-9a-f]{64}/.test(dump), 'no hash');
  assert.ok(dump.includes('***89') && dump.includes('m***@example.com'), 'hints only');
});

// ---- the languages the owner may pick (HIDDEN_LANGS) ----

test('parseHiddenLangs reads comma separated codes, ignores unknown ones with one warning and no values', () => {
  const warnings = [];
  assert.deepEqual(parseHiddenLangs('ar', (m) => warnings.push(m)), ['ar']);
  assert.deepEqual(parseHiddenLangs(' AR , de ,ar', (m) => warnings.push(m)), ['ar', 'de']);
  assert.deepEqual(parseHiddenLangs('', (m) => warnings.push(m)), []);
  assert.deepEqual(parseHiddenLangs(undefined, (m) => warnings.push(m)), []);
  assert.equal(warnings.length, 0);
  assert.deepEqual(parseHiddenLangs('ar,klingon', (m) => warnings.push(m)), ['ar']);
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes('klingon'), 'the warning never prints the value');
});

test('languages[] has English labels, in a fixed order, and hides the codes of HIDDEN_LANGS', async (t) => {
  const ctx = await setup(t, { hidden: ['ar'] });
  const cookie = await login(ctx);
  const langs = async () => (await ctx.call('GET', '/api/home', { cookie })).json.languages;
  assert.deepEqual(await langs(), ALL_LANGS.filter((l) => l.code !== 'ar'));
  ctx.state.hidden = [];
  assert.deepEqual(await langs(), ALL_LANGS);
  ctx.state.hidden = ['ar', 'fr'];
  assert.deepEqual((await langs()).map((l) => l.code), ['en', 'de', 'es']);
});

test('a hidden language still shows for a home where someone uses it: member lang, member default or invite', async (t) => {
  const ctx = await setup(t, { hidden: ['ar'] });
  const { w } = ctx;
  const cookie = await login(ctx);
  const has = async () => (await ctx.call('GET', '/api/home', { cookie })).json.languages.some((l) => l.code === 'ar');
  assert.equal(await has(), false);

  // the last detected language of a member (a regional code counts too)
  w.db.prepare(`UPDATE members SET lang = 'ar-SA' WHERE id = ?`).run(memberOf(w, A).id);
  assert.equal(await has(), true);
  w.db.prepare(`UPDATE members SET lang = 'en' WHERE id = ?`).run(memberOf(w, A).id);
  assert.equal(await has(), false);

  // the default language of a member, set through the API (a hidden code is still accepted)
  const owner = memberOf(w, A);
  const set = await ctx.call('PATCH', `/api/home/members/${owner.id}`, { cookie, body: { preferred_lang: 'ar' } });
  assert.equal(set.status, 200);
  assert.equal(set.json.member.preferred_lang, 'ar');
  assert.equal(await has(), true);
  await ctx.call('PATCH', `/api/home/members/${owner.id}`, { cookie, body: { preferred_lang: null } });
  assert.equal(await has(), false);

  // an invite
  const invite = await ctx.call('POST', '/api/home/invites', { cookie, body: { contact: '+10000000066', lang: 'ar' } });
  assert.equal(invite.status, 201, 'a hidden code is still accepted');
  assert.equal(await has(), true);
  await ctx.call('DELETE', `/api/home/invites/${invite.json.invite.id}`, { cookie, body: undefined });
  assert.equal(await has(), false);
});

test('a hidden language of another home does not leak into this one', async (t) => {
  const ctx = await setup(t, { hidden: ['ar'] });
  const { w } = ctx;
  await w.send(D, 'START');
  w.db.prepare(`UPDATE members SET preferred_lang = 'ar' WHERE id = ?`).run(memberOf(w, D).id);
  const cookie = await login(ctx);
  assert.equal((await ctx.call('GET', '/api/home', { cookie })).json.languages.some((l) => l.code === 'ar'), false);
});

// ---- changing things ----

test('invites: add (201, a hint only), replace, each language, and the reasons as 400 codes', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  const add = (body) => ctx.call('POST', '/api/home/invites', { cookie, body });

  const first = await add({ contact: '+1 (000) 000-0077', lang: 'de', name: '  Oma  ' });
  assert.equal(first.status, 201);
  assert.deepEqual(Object.keys(first.json), ['ok', 'invite']);
  assert.deepEqual(first.json.invite, { id: first.json.invite.id, hint: '***77', name: 'Oma', lang: 'de', created_at: ctx.w.clock.t, can_delete: true, can_erase: false });
  for (const lang of ['en', 'ar', 'es', 'fr']) assert.equal((await add({ contact: `+100000008${lang === 'en' ? 1 : lang === 'ar' ? 2 : lang === 'es' ? 3 : 4}`, lang })).status, 201, lang);
  const replaced = await add({ contact: '+10000000077', lang: 'fr' });
  assert.equal(replaced.status, 201);
  const list = (await ctx.call('GET', '/api/home', { cookie })).json.invites;
  assert.equal(list.length, 5, 'the same contact replaced the older invite');
  assert.equal(list.find((i) => i.hint === '***77').lang, 'fr');

  const reasons = [
    [{ contact: 'abc', lang: 'de' }, 'invalid_contact'],
    [{ contact: '', lang: 'de' }, 'invalid_contact'],
    [{ lang: 'de' }, 'invalid_contact'],
    [{ contact: '+10000000090', lang: 'xx' }, 'invalid_lang'],
    [{ contact: '+10000000090' }, 'invalid_lang'],
    [{ contact: '+10000000001', lang: 'de' }, 'already_member'],
    [{ contact: '+10000000090', lang: 'de', name: 42 }, 'invalid_body'],
  ];
  for (const [body, reason] of reasons) {
    const res = await add(body);
    assert.deepEqual([res.status, res.json], [400, { error: reason }], JSON.stringify(body));
  }
});

test('an invite can be removed, a second delete and a bad id are 404', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  const { json } = await ctx.call('POST', '/api/home/invites', { cookie, body: { contact: '+10000000077', lang: 'de' } });
  const id = json.invite.id;
  assert.deepEqual((await ctx.call('DELETE', `/api/home/invites/${id}`, { cookie })).json, { ok: true });
  assert.equal(count(ctx.w.db, 'invites'), 0);
  for (const path of [`/api/home/invites/${id}`, '/api/home/invites/abc', '/api/home/invites/-1', '/api/home/invites/99999999999999']) {
    assert.deepEqual((await ctx.call('DELETE', path, { cookie })).json, { error: 'not_found' }, path);
  }
});

test('an invite made in the dashboard works: that contact joins by itself on its first message', async (t) => {
  const ctx = await setup(t);
  const cookie = await login(ctx);
  await ctx.call('POST', '/api/home/invites', { cookie, body: { contact: '+10000000077', lang: 'de', name: 'Oma' } });
  const r = await ctx.w.send('+10000000077', 'hallo');
  assert.match(text(r), /zum gemeinsamen Gedächtnis/);
  assert.equal(memberOf(ctx.w, '+10000000077').home_id, memberOf(ctx.w, A).home_id);
  assert.equal(memberOf(ctx.w, '+10000000077').display_name, 'Oma');
});

test('approve joins the requester at once and sends both people the right messages through the sender', async (t) => {
  const ctx = await setup(t);
  const { w, sent } = ctx;
  await w.send(B, 'START');
  await w.send(B, `JOIN ${homeCode(w, A)}`);
  const cookie = await login(ctx);
  const [request] = (await ctx.call('GET', '/api/home', { cookie })).json.requests;

  const res = await ctx.call('POST', `/api/home/requests/${request.id}/approve`, { cookie, body: {} });
  assert.equal(res.status, 200);
  assert.equal(res.json.ok, true);
  assert.deepEqual(res.json.request, { ...request, status: 'approved' });
  assert.deepEqual(res.json.notified, { requester: true, owner: true });
  assert.equal(memberOf(w, B).home_id, memberOf(w, A).home_id);
  assert.deepEqual(sent, [
    { chatId: chatIdFor(B), text: `${COPY.joined.en}\n\n${COPY.nameAsk.en}` },
    { chatId: chatIdFor(A), text: COPY.joinOwnerJoined.en('***02', null) },
  ]);
  const after = (await ctx.call('GET', '/api/home', { cookie })).json;
  assert.equal(after.members.length, 2);
  assert.equal(after.requests[0].status, 'approved');

  const again = await ctx.call('POST', `/api/home/requests/${request.id}/approve`, { cookie, body: {} });
  assert.deepEqual([again.status, again.json], [409, { error: 'not_pending', status: 'approved' }]);
  assert.equal(sent.length, 2, 'nothing is sent twice');
});

test('approve uses the language of each person, and a failed message does not undo the approval', async (t) => {
  const failing = [];
  const ctx = await setup(t, {
    send: async (chatId) => {
      failing.push(chatId);
      if (chatId === chatIdFor(A)) throw Object.assign(new Error('Linq said no: secret text'), { status: 500 });
    },
  });
  const { w } = ctx;
  w.db.prepare(`UPDATE members SET preferred_lang = 'es' WHERE id = ?`).run(memberOf(w, A).id);
  await w.send(B, 'START');
  w.db.prepare(`UPDATE members SET preferred_lang = 'fr' WHERE id = ?`).run(memberOf(w, B).id);
  await w.send(B, `JOIN ${homeCode(w, A)}`);
  const cookie = await login(ctx);
  const [request] = (await ctx.call('GET', '/api/home', { cookie })).json.requests;
  const res = await ctx.call('POST', `/api/home/requests/${request.id}/approve`, { cookie, body: {} });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.notified, { requester: true, owner: false });
  assert.deepEqual(failing, [chatIdFor(B), chatIdFor(A)]);
  assert.equal(memberOf(w, B).home_id, memberOf(w, A).home_id, 'approved all the same');
  assert.ok(!ctx.logs.join('\n').includes('secret text'), 'the failure is logged by status only');
  assert.match(ctx.logs.at(-1), /^\[home\] message to a member failed: HTTP 500$/);
});

test('deny tells the requester a neutral message, nobody joins, and the sender must wait an hour', async (t) => {
  const ctx = await setup(t);
  const { w, sent } = ctx;
  await w.send(B, 'START');
  await w.send(B, `JOIN ${homeCode(w, A)}`);
  const cookie = await login(ctx);
  const [request] = (await ctx.call('GET', '/api/home', { cookie })).json.requests;

  const res = await ctx.call('POST', `/api/home/requests/${request.id}/deny`, { cookie, body: {} });
  assert.equal(res.status, 200);
  assert.deepEqual(res.json.request, { ...request, status: 'denied' });
  assert.deepEqual(res.json.notified, { requester: true });
  assert.deepEqual(sent, [{ chatId: chatIdFor(B), text: 'The owner of that home did not approve your request.' }]);
  assert.notEqual(memberOf(w, B).home_id, memberOf(w, A).home_id);

  // the old code is dead, and asking again waits
  w.brain.next = decision({ reply: 'Noted.' });
  assert.equal(text(await w.send(B, '1234')), 'Noted.', 'a denied request has no code to answer');
  assert.match(text(await w.send(B, `JOIN ${homeCode(w, A)}`)), /Too many tries/);
  w.clock.t += HOUR + 1000;
  assert.match(text(await w.send(B, `JOIN ${homeCode(w, A)}`)), /asked the owner/);
});

test('approve and deny refuse a request that is expired, locked or already decided (409 with its status)', async (t) => {
  const ctx = await setup(t);
  const { w } = ctx;
  await w.send(B, 'START');
  await w.send(C, 'START');
  await w.send(B, `JOIN ${homeCode(w, A)}`);
  const cookie = await login(ctx);
  const [pendingB] = (await ctx.call('GET', '/api/home', { cookie })).json.requests;
  w.clock.t += 16 * MIN;
  for (const verb of ['approve', 'deny']) {
    const res = await ctx.call('POST', `/api/home/requests/${pendingB.id}/${verb}`, { cookie, body: {} });
    assert.deepEqual([res.status, res.json], [409, { error: 'not_pending', status: 'expired' }], verb);
  }
  assert.notEqual(memberOf(w, B).home_id, memberOf(w, A).home_id, 'an expired request cannot be approved');
  assert.equal(ctx.sent.length, 0);
});

test('member default language: PATCH sets it and the next reply uses it; null clears it; bad codes are 400', async (t) => {
  const ctx = await setup(t);
  const { w } = ctx;
  await w.send(B, 'START');
  await joinWithApproval(w, A, B);
  const cookie = await login(ctx);
  const target = memberOf(w, B);
  const patch = (body) => ctx.call('PATCH', `/api/home/members/${target.id}`, { cookie, body });

  const set = await patch({ preferred_lang: 'es' });
  assert.equal(set.status, 200);
  assert.deepEqual(Object.keys(set.json.member), ['id', 'display_name', 'name', 'number', 'hint', 'role', 'lang', 'preferred_lang', 'joined_at', 'can_delete', 'can_erase']);
  assert.equal(set.json.member.preferred_lang, 'es');
  assert.match(text(await w.send(B, 'help')), /^Cada vez|^Así funciono/);
  assert.equal((await patch({ preferred_lang: null })).json.member.preferred_lang, null);

  for (const body of [{ preferred_lang: 'xx' }, { preferred_lang: 7 }, {}, { lang: 'de' }]) {
    assert.deepEqual([(await patch(body)).status, (await patch(body)).json], [400, { error: 'invalid_lang' }], JSON.stringify(body));
  }
});

test('removing a member never removes the owner, and frees that person to start fresh', async (t) => {
  const ctx = await setup(t);
  const { w } = ctx;
  await w.send(B, 'START');
  await joinWithApproval(w, A, B);
  const cookie = await login(ctx);
  const owner = memberOf(w, A);
  const target = memberOf(w, B);

  const refuse = await ctx.call('DELETE', `/api/home/members/${owner.id}`, { cookie });
  assert.deepEqual([refuse.status, refuse.json], [400, { error: 'cannot_remove_owner' }]);
  assert.equal(count(w.db, 'members'), 2);

  w.db.prepare('INSERT INTO pending (member_id, kind, payload, created_at) VALUES (?, ?, ?, ?)').run(target.id, 'need_place', '{}', w.clock.t);
  const done = await ctx.call('DELETE', `/api/home/members/${target.id}`, { cookie });
  assert.deepEqual([done.status, done.json], [200, { ok: true }]);
  assert.equal(count(w.db, 'members'), 1);
  assert.equal(count(w.db, 'pending'), 0, 'their open question went with them');
  assert.deepEqual((await ctx.call('DELETE', `/api/home/members/${target.id}`, { cookie })).json, { error: 'not_found' });

  // B texts again: a brand new home, as for any stranger
  const back = await w.send(B, 'START');
  assert.match(text(back), /JOIN [A-Z]+-\d\d/);
  assert.equal(count(w.db, 'homes'), 2);
  assert.notEqual(memberOf(w, B).home_id, owner.home_id);
  assert.equal(memberOf(w, B).role, 'owner');
});

test('deleting an item removes it for everyone and leaves the owner undo step alone', async (t) => {
  const ctx = await setup(t);
  const { w } = ctx;
  w.brain.next = decision({ actions: [addAction('hall closet', ['umbrella'])] });
  await w.send(A, 'umbrella in the hall closet');
  w.brain.next = decision({ actions: [addAction('shed', ['spade'])] });
  await w.send(A, 'spade in the shed');
  const undoBefore = w.db.prepare('SELECT * FROM undo_log').all();
  assert.equal(undoBefore.length, 1);
  const cookie = await login(ctx);
  const items = (await ctx.call('GET', '/api/home', { cookie })).json.items;
  const umbrella = items.find((i) => i.name === 'umbrella');

  const done = await ctx.call('DELETE', `/api/home/items/${umbrella.id}`, { cookie });
  assert.deepEqual([done.status, done.json], [200, { ok: true }]);
  assert.deepEqual((await ctx.call('GET', '/api/home', { cookie })).json.items.map((i) => i.name), ['spade']);
  assert.deepEqual(w.db.prepare('SELECT * FROM undo_log').all(), undoBefore, 'the owner chat undo is untouched');
  assert.deepEqual((await ctx.call('DELETE', `/api/home/items/${umbrella.id}`, { cookie })).json, { error: 'not_found' });
  w.brain.next = decision({ reply: 'Only the spade.' });
  await w.send(A, 'what do we have?');
  assert.deepEqual(w.brain.calls.at(-1).catalog.map((c) => c.name), ['spade'], 'the brain does not see it either');
});

test('moving an item from the map: an ordinary move with undo, and never over a newer move', async (t) => {
  const ctx = await setup(t);
  const { w } = ctx;
  w.brain.next = decision({ actions: [addAction('basement, red toolbox', ['drill'])] });
  await w.send(A, 'drill in the red toolbox in the basement');
  const cookie = await login(ctx);
  const read = async () => (await ctx.call('GET', '/api/home', { cookie })).json.items[0];
  const drill = await read();
  const move = (body, id = drill.id) => ctx.call('PATCH', `/api/home/items/${id}`, { cookie, body });

  const moved = await move({ place: 'car', from: 'basement, red toolbox' });
  assert.deepEqual([moved.status, moved.json], [200, { ok: true, place: 'car' }]);
  assert.equal((await read()).place, 'car');

  // The page still shows the old place, but somebody was faster: nothing changes and the answer says where it is.
  const late = await move({ place: 'attic', from: 'basement, red toolbox' });
  assert.deepEqual([late.status, late.json], [409, { error: 'place_changed', place: 'car' }]);
  assert.equal((await read()).place, 'car');
  assert.equal((await move({ place: 'attic' })).status, 200, 'without "from" the move always counts');

  const undone = await ctx.call('POST', '/api/home/undo', { cookie, body: {} });
  assert.deepEqual([undone.status, undone.json], [200, { ok: true }]);
  assert.equal((await read()).place, 'car');
  assert.deepEqual((await ctx.call('POST', '/api/home/undo', { cookie, body: {} })).json, { error: 'nothing_to_undo' });

  for (const body of [{}, { place: '' }, { place: '   ' }, { place: 7 }, { place: 'x'.repeat(201) }, { place: 'attic', from: 3 }]) {
    const bad = await move(body);
    assert.deepEqual([bad.status, bad.json], [400, { error: 'invalid_place' }], JSON.stringify(body));
  }
  assert.equal((await move({ place: 'attic' }, 'x')).status, 404);
  assert.equal((await move({ place: 'attic' }, '00000000-0000-4000-8000-000000000000')).status, 404);
  assert.equal((await ctx.call('PATCH', `/api/home/items/${drill.id}`, { body: { place: 'attic' } })).status, 401);
  assert.equal((await read()).place, 'car');
});

// ---- photos ----

test('a photo is served only to a valid session of that home, never cached', async (t) => {
  const ctx = await setup(t);
  const { w } = ctx;
  w.brain.next = decision({ actions: [addAction('shed', ['spade'], { use_photo: true })] });
  await w.send(A, 'spade in the shed', w.photo());
  w.brain.next = decision({ actions: [addAction('desk', ['stapler'])] });
  await w.send(A, 'stapler in the desk');
  const cookie = await login(ctx);
  const items = (await ctx.call('GET', '/api/home', { cookie })).json.items;
  const spade = items.find((i) => i.name === 'spade');
  const stapler = items.find((i) => i.name === 'stapler');

  const res = await ctx.call('GET', `/api/home/photos/${spade.id}`, { cookie });
  assert.equal(res.status, 200);
  assert.equal(res.raw.toString('utf8'), 'fake image bytes');
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);

  assert.equal((await ctx.call('GET', `/api/home/photos/${spade.id}`)).status, 401, 'no session');
  assert.equal((await ctx.call('GET', `/api/home/photos/${spade.id}`, { cookie: `home_session=${'z'.repeat(43)}` })).status, 401);
  assert.deepEqual((await ctx.call('GET', `/api/home/photos/${stapler.id}`, { cookie })).json, { error: 'not_found' }, 'an item without a photo');
  assert.equal((await ctx.call('GET', '/api/home/photos/not-an-id', { cookie })).status, 404);

  // a photo of another home is not reachable with this session
  await w.send(D, 'START');
  w.brain.next = decision({ actions: [addAction('attic', ['lamp'], { use_photo: true })] });
  await w.send(D, 'lamp in the attic', w.photo());
  const lamp = itemRowsNamed(w.db, 'lamp')[0].id;
  assert.equal((await ctx.call('GET', `/api/home/photos/${lamp}`, { cookie })).status, 404);
  const cookieD = await login(ctx, D);
  assert.equal((await ctx.call('GET', `/api/home/photos/${lamp}`, { cookie: cookieD })).status, 200);
  assert.equal((await ctx.call('GET', `/api/home/photos/${spade.id}`, { cookie: cookieD })).status, 404);
});

test('a photo path that points outside the home photo folder is never read', async (t) => {
  const ctx = await setup(t);
  const { w } = ctx;
  w.brain.next = decision({ actions: [addAction('shed', ['spade'], { use_photo: true })] });
  await w.send(A, 'spade in the shed', w.photo());
  const outside = `${w.dataDir}/outside.jpg`;
  await writeFile(outside, 'not a photo of this home');
  w.db.prepare('UPDATE photos SET path = ?').run(outside);
  const cookie = await login(ctx);
  const spade = (await ctx.call('GET', '/api/home', { cookie })).json.items[0];
  assert.equal((await ctx.call('GET', `/api/home/photos/${spade.id}`, { cookie })).status, 404);
  w.db.prepare('UPDATE photos SET path = ?').run(`${w.dataDir}/photos/${memberOf(w, A).home_id}/missing.jpg`);
  assert.equal((await ctx.call('GET', `/api/home/photos/${spade.id}`, { cookie })).status, 404);
});

// ---- other homes are invisible ----

test('ids of another home are 404 for every endpoint, and nothing of that home changes', async (t) => {
  const ctx = await setup(t);
  const { w } = ctx;
  // home 2: an owner D, a member E, an item with a photo, an invite and a pending request from B
  await w.send(D, 'START');
  await w.send(E, 'START');
  await joinWithApproval(w, D, E);
  w.brain.next = decision({ actions: [addAction('attic', ['lamp'], { use_photo: true })] });
  await w.send(D, 'lamp in the attic', w.photo());
  const homeD = memberOf(w, D).home_id;
  const invite = addInvite(w.db, { homeId: homeD, contact: '+10000000077', lang: 'de', now: w.clock.t });
  await w.send(B, 'START');
  await w.send(B, `JOIN ${homeCode(w, D)}`);
  const foreign = {
    item: itemRowsNamed(w.db, 'lamp')[0].id,
    member: memberOf(w, E).id,
    owner: memberOf(w, D).id,
    request: w.db.prepare('SELECT id FROM join_requests').get().id,
    invite: invite.id,
  };
  const before = ['items', 'members', 'invites', 'join_requests'].map((table) => JSON.stringify(w.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  const cookie = await login(ctx);

  const attempts = [
    ['DELETE', `/api/home/items/${foreign.item}`],
    ['GET', `/api/home/photos/${foreign.item}`],
    ['DELETE', `/api/home/members/${foreign.member}`],
    ['DELETE', `/api/home/members/${foreign.owner}`],
    ['PATCH', `/api/home/members/${foreign.member}`, { preferred_lang: 'fr' }],
    ['DELETE', `/api/home/invites/${foreign.invite}`],
    ['POST', `/api/home/requests/${foreign.request}/approve`, {}],
    ['POST', `/api/home/requests/${foreign.request}/deny`, {}],
  ];
  for (const [method, path, body] of attempts) {
    const res = await ctx.call(method, path, { cookie, body });
    assert.deepEqual([res.status, res.json], [404, { error: 'not_found' }], `${method} ${path}`);
  }
  const after = ['items', 'members', 'invites', 'join_requests'].map((table) => JSON.stringify(w.db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()));
  assert.deepEqual(after, before, 'nothing of the other home changed');
  assert.equal(ctx.sent.length, 0, 'nobody was messaged');
  const own = (await ctx.call('GET', '/api/home', { cookie })).json;
  assert.ok(!JSON.stringify(own).includes(foreign.item) && !JSON.stringify(own).includes(foreign.member));
});

// ---- the demo twin ----

async function setupDemo(t, { enabled = true, hidden = [], guard } = {}) {
  const clock = { t: 1_800_000_000_000 };
  const brain = fakeBrain();
  const sandbox = createDemoSandbox({ brain, now: () => clock.t });
  const state = { enabled, hidden };
  const api = createDemoHomeApi({
    sandbox,
    guard: guard ?? createDemoGuard({ perIp: 1000, perSession: 1000, daily: 10_000, now: () => clock.t }),
    enabled: () => state.enabled,
    hiddenLangs: () => state.hidden,
    log: () => {},
  });
  const call = await serve(t, api.handle);
  const as = (session) => ({ headers: { 'x-demo-session': session } });
  return { clock, sandbox, call, state, as };
}

const S1 = 'session-aaaa1111';
const S2 = 'session-bbbb2222';

test('demo: every route is a 404 unless DEMO_API is on', async (t) => {
  const d = await setupDemo(t, { enabled: false });
  for (const [method, path] of [
    ['GET', '/api/demo/home'],
    ['POST', '/api/demo/home/invites'],
    ['DELETE', '/api/demo/home/items/x'],
    ['POST', '/api/demo/home/reset'],
    ['GET', '/api/demo/home/anything'],
  ]) {
    const res = await d.call(method, path, { ...d.as(S1), body: method === 'POST' ? {} : undefined });
    assert.deepEqual([res.status, res.json], [404, { error: 'not found' }], `${method} ${path}`);
  }
  assert.equal(d.sandbox.homeCount(), 0, 'not even a home was made');
  d.state.enabled = true;
  assert.equal((await d.call('GET', '/api/demo/home', d.as(S1))).status, 200);
});

const SAMPLE_ITEMS = SEED.flatMap((e) => e.items).length;

test('demo: the same shape as the real one, with sample people and every request state, no login', async (t) => {
  const d = await setupDemo(t);
  const res = await d.call('GET', '/api/demo/home', d.as(S1));
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(res.json).sort(), ['export_ready', 'home', 'house_ready', 'invites', 'items', 'languages', 'me', 'members', 'requests']);
  assert.deepEqual(res.json.languages, ALL_LANGS);
  assert.equal(res.json.me.role, 'owner');
  assert.equal(res.json.items.length, SAMPLE_ITEMS);
  assert.equal(res.json.items.every((i) => i.has_photo === false), true);
  assert.equal(res.json.members.length, 2);
  assert.deepEqual(res.json.members.map((m) => m.role).sort(), ['member', 'owner']);
  assert.equal(res.json.invites.length, 1);
  assert.deepEqual(res.json.requests.map((r) => r.status).sort(), ['expired', 'locked', 'pending']);
  for (const r of res.json.requests) assert.deepEqual(Object.keys(r), ['id', 'hint', 'created_at', 'expires_at', 'status']);
  const dump = JSON.stringify(res.json);
  assert.ok(!/[0-9a-f]{64}/.test(dump) && !dump.includes('sender_hash') && !dump.includes('code_hash'));
});

test('demo: the sample request stays pending however long the visitor stays', async (t) => {
  const d = await setupDemo(t);
  const status = async () => (await d.call('GET', '/api/demo/home', d.as(S1))).json.requests.map((r) => r.status).sort();
  assert.deepEqual(await status(), ['expired', 'locked', 'pending']);
  d.clock.t += 3 * HOUR;
  assert.deepEqual(await status(), ['expired', 'locked', 'pending'], 'renewed, so the pending state can always be shown');
});

test('demo: approve and deny only change the state of the sample request and send nothing', async (t) => {
  const d = await setupDemo(t);
  const get = async () => (await d.call('GET', '/api/demo/home', d.as(S1))).json;
  const before = await get();
  const pending = before.requests.find((r) => r.status === 'pending');
  const membersBefore = before.members.length;

  const approved = await d.call('POST', `/api/demo/home/requests/${pending.id}/approve`, { ...d.as(S1), body: {} });
  assert.equal(approved.status, 200);
  assert.deepEqual(approved.json.request, { ...pending, status: 'approved' });
  assert.deepEqual(approved.json.notified, { requester: false, owner: false });
  const after = await get();
  assert.equal(after.members.length, membersBefore, 'nobody joined: there is nobody behind it');
  assert.equal(after.requests.find((r) => r.id === pending.id).status, 'approved');
  assert.deepEqual((await d.call('POST', `/api/demo/home/requests/${pending.id}/deny`, { ...d.as(S1), body: {} })).json, { error: 'not_pending', status: 'approved' });

  const locked = before.requests.find((r) => r.status === 'locked');
  const refused = await d.call('POST', `/api/demo/home/requests/${locked.id}/approve`, { ...d.as(S1), body: {} });
  assert.deepEqual([refused.status, refused.json], [409, { error: 'not_pending', status: 'locked' }]);

  // deny on a fresh home
  const other = (await d.call('GET', '/api/demo/home', d.as(S2))).json.requests.find((r) => r.status === 'pending');
  const denied = await d.call('POST', `/api/demo/home/requests/${other.id}/deny`, { ...d.as(S2), body: {} });
  assert.deepEqual([denied.status, denied.json.request.status, denied.json.notified], [200, 'denied', { requester: false, owner: false }]);
});

test('demo: invites, members, items and reset work on the sample home, and homes of other sessions are invisible', async (t) => {
  const d = await setupDemo(t);
  const as1 = d.as(S1);
  const get = async (session = S1) => (await d.call('GET', '/api/demo/home', d.as(session))).json;
  const first = await get();

  const added = await d.call('POST', '/api/demo/home/invites', { ...as1, body: { contact: '+10000000077', lang: 'fr', name: 'Papa' } });
  assert.equal(added.status, 201);
  assert.equal((await get()).invites.length, 2);
  assert.deepEqual((await d.call('POST', '/api/demo/home/invites', { ...as1, body: { contact: 'x', lang: 'fr' } })).json, { error: 'invalid_contact' });
  assert.equal((await d.call('DELETE', `/api/demo/home/invites/${added.json.invite.id}`, as1)).status, 200);

  const sample = first.members.find((m) => m.role === 'member');
  const patched = await d.call('PATCH', `/api/demo/home/members/${sample.id}`, { ...as1, body: { preferred_lang: 'es' } });
  assert.equal(patched.json.member.preferred_lang, 'es');
  assert.equal((await d.call('DELETE', `/api/demo/home/members/${first.me.member_id}`, as1)).json.error, 'cannot_remove_owner');
  assert.equal((await d.call('DELETE', `/api/demo/home/members/${sample.id}`, as1)).status, 200);
  assert.equal((await get()).members.length, 1);

  assert.equal((await d.call('DELETE', `/api/demo/home/items/${first.items[0].id}`, as1)).status, 200);
  assert.equal((await get()).items.length, SAMPLE_ITEMS - 1);

  // another session sees its own untouched sample home and cannot reach the first one's ids
  const second = await get(S2);
  assert.equal(second.items.length, SAMPLE_ITEMS);
  assert.equal(second.members.length, 2);
  assert.equal((await d.call('DELETE', `/api/demo/home/items/${first.items[1].id}`, d.as(S2))).status, 404);
  assert.equal((await d.call('DELETE', `/api/demo/home/members/${sample.id}`, d.as(S2))).status, 404);

  const thing = (await get()).items[0];
  assert.equal((await d.call('PATCH', `/api/demo/home/items/${thing.id}`, { ...as1, body: { place: 'car', from: thing.place } })).status, 200);
  assert.equal((await get()).items.find((i) => i.id === thing.id).place, 'car');
  assert.equal((await d.call('PATCH', `/api/demo/home/items/${thing.id}`, { ...d.as(S2), body: { place: 'attic' } })).status, 404, 'another session cannot move it');
  assert.equal((await d.call('POST', '/api/demo/home/undo', { ...as1, body: {} })).status, 200);
  assert.equal((await get()).items.find((i) => i.id === thing.id).place, thing.place);

  // reset starts the home over
  const reset = await d.call('POST', '/api/demo/home/reset', { ...as1, body: {} });
  assert.equal(reset.status, 200);
  assert.equal(reset.json.items.length, SAMPLE_ITEMS);
  assert.equal(reset.json.members.length, 2);
  assert.deepEqual(reset.json.requests.map((r) => r.status).sort(), ['expired', 'locked', 'pending']);
  assert.equal((await d.call('GET', '/api/demo/home/photos/x', as1)).status, 404, 'the sandbox has no photos');
});

test('demo: a valid session id is required, the content type is checked, and the budget is limited', async (t) => {
  const d = await setupDemo(t, { guard: createDemoGuard({ perIp: 5, perSession: 50, daily: 1000 }) });
  assert.deepEqual((await d.call('GET', '/api/demo/home')).json, { error: 'invalid_session' });
  assert.deepEqual((await d.call('GET', '/api/demo/home', d.as('x'))).json, { error: 'invalid_session' });
  assert.equal((await d.call('GET', `/api/demo/home?session=${S1}`)).status, 200, 'the session may also come in the query');
  const wrongType = await d.call('POST', '/api/demo/home/invites', { ...d.as(S1), body: '{}', contentType: 'text/plain' });
  assert.deepEqual([wrongType.status, wrongType.json], [415, { error: 'unsupported_media_type' }]);
  assert.equal((await d.call('POST', '/api/demo/home/session', { ...d.as(S1), body: {} })).status, 404, 'no login in the demo');
  for (let i = 0; i < 4; i++) assert.equal((await d.call('GET', '/api/demo/home', d.as(S1))).status, 200);
  const limited = await d.call('GET', '/api/demo/home', d.as(S1));
  assert.deepEqual([limited.status, limited.json], [429, { error: 'too_many_requests' }]);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});

test('demo: HIDDEN_LANGS codes are always left out, even when a sample member uses one', async (t) => {
  const d = await setupDemo(t, { hidden: ['de'] });
  const { json } = await d.call('GET', '/api/demo/home', d.as(S1));
  assert.ok(json.members.some((m) => m.lang === 'de'), 'the sample member really uses German');
  assert.deepEqual(json.languages.map((l) => l.code), ['en', 'es', 'fr', 'ar']);
  // validation is unchanged: a hidden code is still accepted
  const ok = await d.call('POST', '/api/demo/home/invites', { ...d.as(S1), body: { contact: '+10000000077', lang: 'de' } });
  assert.equal(ok.status, 201);
});

test('demo: asking for the dashboard in the web tester never makes a token', async (t) => {
  const d = await setupDemo(t);
  const out = await d.sandbox.reply({ text: 'dashboard', session: S1 });
  assert.match(out.reply, /\/home\?demo=1/);
  assert.equal(count(d.sandbox.db, 'dashboard_tokens'), 0);
  assert.equal(count(d.sandbox.db, 'dashboard_sessions'), 0);
});
