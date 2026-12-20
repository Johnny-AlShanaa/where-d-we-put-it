// The shared HTTP answers (src/web-guard.js, src/health.js) and the real server wired to them: the security headers per
// page class, the plain 404 page, favicon.ico, robots.txt, the health check that asks the database, and the daily spend
// cap on a real webhook. The server runs as a child process on a free port with no real model and no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { healthCheck } from '../src/health.js';
import { openDb } from '../src/store.js';
import {
  applySecurityHeaders,
  FRAME_HEADERS,
  frameHeadersFor,
  HSTS,
  notFoundAnswer,
  NOT_FOUND_HTML,
  ROBOTS_TXT,
  wantsHtml,
} from '../src/web-guard.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const at = (p) => new URL(p, 'http://localhost');

/** A response that only remembers its headers (what applySecurityHeaders needs). */
function fakeRes() {
  const headers = {};
  return { headers, setHeader: (name, value) => { headers[name.toLowerCase()] = value; } };
}
const headersFor = (p) => {
  const res = fakeRes();
  applySecurityHeaders(res, at(p));
  return res.headers;
};

// ---- the pure parts ----

test('frameHeadersFor: /home and /admin always (but not the public sample), /map /move /labels unless ?demo=1, nothing else', () => {
  assert.deepEqual(FRAME_HEADERS, { 'X-Frame-Options': 'DENY', 'Content-Security-Policy': "frame-ancestors 'none'" });
  for (const p of ['/home', '/home#token', '/admin', '/map', '/move', '/labels', '/map?x=1', '/home?demo=0']) {
    assert.deepEqual(frameHeadersFor(at(p)), FRAME_HEADERS, p);
  }
  for (const p of ['/home?demo=1', '/map?demo=1', '/move?demo=1', '/labels?demo=1', '/', '/index.html', '/box', '/box?demo=1', '/brand/logo/x.svg', '/api/health', '/api/home', '/webhook', '/robots.txt', '/favicon.ico', '/nothing', '/homes', '/admin/x', '/map/']) {
    assert.deepEqual(frameHeadersFor(at(p)), {}, p);
  }
  // /admin has no public sample: ?demo=1 does not open it up
  assert.deepEqual(frameHeadersFor(at('/admin?demo=1')), FRAME_HEADERS);
});

test('the frame policy is only frame-ancestors, nothing else that could break a page', () => {
  assert.equal(FRAME_HEADERS['Content-Security-Policy'], "frame-ancestors 'none'");
  assert.doesNotMatch(FRAME_HEADERS['Content-Security-Policy'], /script-src|default-src|style-src|;/);
});

test('applySecurityHeaders: HSTS for six months without subdomains or preload, nosniff and no-referrer, on every page class', () => {
  assert.equal(HSTS, 'max-age=15552000');
  for (const p of ['/', '/home', '/home?demo=1', '/admin', '/map', '/map?demo=1', '/box', '/api/health', '/brand/favicon.svg', '/nothing', '/robots.txt']) {
    const h = headersFor(p);
    assert.equal(h['strict-transport-security'], 'max-age=15552000', p);
    assert.doesNotMatch(h['strict-transport-security'], /includeSubDomains|preload/i, p);
    assert.equal(h['x-content-type-options'], 'nosniff', p);
  }
  for (const p of ['/home', '/map', '/box', '/api/health', '/nothing']) assert.equal(headersFor(p)['referrer-policy'], 'no-referrer', p);
  assert.equal(headersFor('/')['referrer-policy'], undefined, 'the front page keeps the default referrer (its visitor counter may read it)');
});

test('applySecurityHeaders: the frame headers land on the private pages only', () => {
  for (const p of ['/home', '/admin', '/map', '/move', '/labels']) {
    const h = headersFor(p);
    assert.equal(h['x-frame-options'], 'DENY', p);
    assert.equal(h['content-security-policy'], "frame-ancestors 'none'", p);
  }
  for (const p of ['/', '/home?demo=1', '/map?demo=1', '/move?demo=1', '/labels?demo=1', '/box', '/api/health', '/nothing']) {
    const h = headersFor(p);
    assert.equal(h['x-frame-options'], undefined, p);
    assert.equal(h['content-security-policy'], undefined, p);
  }
});

test('notFoundAnswer: a small page for a browser, JSON for the API and for every client that does not ask for HTML', () => {
  const req = (accept) => ({ headers: accept === undefined ? {} : { accept } });
  const page = notFoundAnswer(req('text/html,application/xhtml+xml,*/*;q=0.8'), '/nothing');
  assert.equal(page.status, 404);
  assert.match(page.headers['Content-Type'], /^text\/html/);
  assert.equal(page.body, NOT_FOUND_HTML);
  assert.ok(page.body.length < 2000, 'small');
  assert.match(page.body, /Page not found/);
  assert.doesNotMatch(page.body, /<script/i, 'no script on an error page');
  for (const [accept, p] of [[undefined, '/nothing'], ['application/json', '/nothing'], ['*/*', '/nothing'], ['text/html', '/api/nothing'], ['text/html', '/api'], ['text/html', '/api/']]) {
    const answer = notFoundAnswer(req(accept), p);
    assert.equal(answer.status, 404, `${accept} ${p}`);
    assert.match(answer.headers['Content-Type'], /^application\/json/, `${accept} ${p}`);
    assert.deepEqual(JSON.parse(answer.body), { error: 'not found' }, `${accept} ${p}`);
  }
  assert.equal(wantsHtml({ headers: { accept: 'TEXT/HTML' } }), true);
  assert.equal(wantsHtml({ headers: {} }), false);
  assert.equal(wantsHtml({}), false);
  assert.equal(notFoundAnswer(req('text/html'), '/apix').headers['Content-Type'].startsWith('text/html'), true, '/apix is not an API path');
});

test('robots.txt: the front page may be read, a home, the operator page and the API may not', () => {
  assert.equal(ROBOTS_TXT, 'User-agent: *\nAllow: /\nDisallow: /home\nDisallow: /admin\nDisallow: /api/\n');
});

// ---- the health check ----

test('healthCheck: asks the database and says ok with the old fields; a broken database gives 503 {ok:false} with no details', () => {
  const db = openDb(':memory:');
  const ok = healthCheck({ db, startedAt: 1_000, now: () => 11_000 });
  assert.equal(ok.status, 200);
  assert.deepEqual(Object.keys(ok.body).sort(), ['node', 'ok', 'uptime_s']);
  assert.equal(ok.body.ok, true);
  assert.equal(ok.body.uptime_s, 10);
  assert.equal(ok.body.node, process.versions.node);

  const asked = [];
  const spy = { prepare: (sql) => { asked.push(sql); return { get: () => ({ ok: 1 }) }; } };
  healthCheck({ db: spy, startedAt: 0 });
  assert.deepEqual(asked, ['SELECT 1 AS ok'], 'one trivial query');

  const logs = [];
  const broken = healthCheck({
    db: { prepare: () => { throw Object.assign(new Error('disk I/O error at /srv/data/secret.db'), { code: 'ERR_SQLITE_ERROR' }); } },
    startedAt: 0,
    log: (line) => logs.push(line),
  });
  assert.deepEqual(broken, { status: 503, body: { ok: false } });
  assert.doesNotMatch(JSON.stringify(broken), /disk|secret|srv|ERR_/);
  assert.equal(logs.length, 1);
  assert.doesNotMatch(logs[0], /disk I\/O|secret\.db|\/srv/, 'the log has the kind of the error, not its text');
  assert.match(logs[0], /\[health\]/);

  // a failure while running the query, not while preparing it
  const late = healthCheck({ db: { prepare: () => ({ get: () => { throw new Error('database is locked'); } }) }, startedAt: 0, log: () => {} });
  assert.deepEqual(late, { status: 503, body: { ok: false } });
});

test('healthCheck is fast: no model, no network', () => {
  const db = openDb(':memory:');
  const started = process.hrtime.bigint();
  for (let i = 0; i < 100; i++) healthCheck({ db, startedAt: 0 });
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(ms < 200, `100 checks took ${ms.toFixed(1)} ms`);
});

// ---- the real server ----

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

async function startServer(t, extraEnv = {}) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-web-guard-'));
  const env = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    NODE_ENV: 'development',
    LINQ_API_KEY: '',
    LINQ_WEBHOOK_SECRET: '',
    ANTHROPIC_API_KEY: '',
    AI_MODEL: '',
    BRAIN_WARMUP: '0',
    MS_PROJECT_ID: '',
    MS_INGEST_KEY: '',
    MS_PROJECT_SLUG: '',
    LINQ_NUMBER: '',
    PUBLIC_URL: '',
    ADMIN_NUMBERS: '',
    MIRROR_NUMBERS: '',
    ...extraEnv,
  };
  delete env.DEMO_API;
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
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    output: () => output,
    get: (p, headers = {}) => fetch(`${base}${p}`, { headers }),
    webhook: (event) => fetch(`${base}/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(event) }),
  };
}

async function startFakeModel(t) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits.push(req.url);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'msg_fake', type: 'message', role: 'assistant', model: 'test-model', stop_reason: 'end_turn', stop_sequence: null,
          content: [{ type: 'text', text: JSON.stringify({ lang: 'en', reply: 'Noted.', actions: [{ type: 'none' }], show_photos: [] }) }],
          usage: { input_tokens: 10, output_tokens: 10 },
        }),
      );
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, hits };
}

const waitFor = async (check, what, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

test('server: every page class gets the right security headers', async (t) => {
  const server = await startServer(t, { ADMIN_NUMBERS: '+14155550123' });
  const private_ = ['/home', '/map', '/move', '/labels', '/admin'];
  const open = ['/', '/home?demo=1', '/map?demo=1', '/move?demo=1', '/labels?demo=1', '/box', '/api/health', '/brand/favicon.svg', '/favicon.ico', '/robots.txt'];
  for (const p of [...private_, ...open]) {
    const res = await server.get(p);
    assert.equal(res.status, 200, p);
    assert.equal(res.headers.get('strict-transport-security'), 'max-age=15552000', `HSTS on ${p}`);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `nosniff on ${p}`);
    await res.arrayBuffer();
  }
  for (const p of private_) {
    const res = await server.get(p);
    assert.equal(res.headers.get('x-frame-options'), 'DENY', p);
    assert.equal(res.headers.get('content-security-policy'), "frame-ancestors 'none'", p);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer', p);
    await res.arrayBuffer();
  }
  for (const p of open) {
    const res = await server.get(p);
    assert.equal(res.headers.get('x-frame-options'), null, p);
    // (the brand SVG has a policy of its own, which is not ours and is not about framing)
    assert.doesNotMatch(res.headers.get('content-security-policy') ?? '', /frame-ancestors/, p);
    await res.arrayBuffer();
  }
  assert.equal((await server.get('/')).headers.get('referrer-policy'), null, 'the front page has no referrer policy');
  assert.equal((await server.get('/api/health')).headers.get('referrer-policy'), 'no-referrer');
  // the 404 and a HEAD request carry them too
  const missing = await server.get('/nothing-here', { Accept: 'text/html' });
  assert.equal(missing.headers.get('strict-transport-security'), 'max-age=15552000');
  assert.equal(missing.headers.get('x-frame-options'), null);
  await missing.arrayBuffer();
  const head = await fetch(`${server.base}/home`, { method: 'HEAD' });
  assert.equal(head.headers.get('x-frame-options'), 'DENY');
});

test('server: /admin is a plain 404 while ADMIN_NUMBERS is empty (the path carries the frame headers either way)', async (t) => {
  const server = await startServer(t);
  const res = await server.get('/admin', { Accept: 'text/html' });
  assert.equal(res.status, 404);
  assert.equal(res.headers.get('x-frame-options'), 'DENY', 'the path is private either way');
  await res.arrayBuffer();
});

test('server: unknown paths are a small HTML page for a browser and JSON for the API and for scripts', async (t) => {
  const server = await startServer(t);

  const page = await server.get('/no/such/page', { Accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8' });
  assert.equal(page.status, 404);
  assert.match(page.headers.get('content-type'), /^text\/html/);
  const html = await page.text();
  assert.equal(html, NOT_FOUND_HTML);
  assert.ok(html.length < 2000);

  for (const [p, accept] of [['/no/such/page', undefined], ['/no/such/page', 'application/json'], ['/api/nothing', 'text/html'], ['/api/nothing', 'application/json'], ['/api/nothing', undefined]]) {
    const res = await server.get(p, accept ? { Accept: accept } : {});
    assert.equal(res.status, 404, `${p} ${accept}`);
    assert.match(res.headers.get('content-type'), /^application\/json/, `${p} ${accept}`);
    assert.deepEqual(await res.json(), { error: 'not found' }, `${p} ${accept}`);
  }
  // the API has its own answers for its own paths: still JSON, even to a browser
  const apiOwn = await server.get('/api/home/unknown', { Accept: 'text/html,*/*' });
  assert.equal(apiOwn.status, 404);
  assert.match(apiOwn.headers.get('content-type'), /^application\/json/);
  await apiOwn.arrayBuffer();
  // a missing brand file is a 404 too, in the same two shapes
  const brandPage = await server.get('/brand/not-a-file.png', { Accept: 'text/html' });
  assert.equal(brandPage.status, 404);
  assert.match(brandPage.headers.get('content-type'), /^text\/html/);
  await brandPage.arrayBuffer();
  const brandJson = await server.get('/brand/not-a-file.png');
  assert.equal(brandJson.status, 404);
  assert.deepEqual(await brandJson.json(), { error: 'not found' });
});

test('server: /favicon.ico is the icon the pages name, /robots.txt is the plain text file', async (t) => {
  const server = await startServer(t);
  const icon = await server.get('/favicon.ico');
  assert.equal(icon.status, 200);
  assert.match(icon.headers.get('content-type'), /^image\/svg\+xml/);
  const bytes = Buffer.from(await icon.arrayBuffer());
  assert.deepEqual(bytes, await readFile(path.join(ROOT, 'public', 'brand', 'favicon.svg')));

  const robots = await server.get('/robots.txt');
  assert.equal(robots.status, 200);
  assert.match(robots.headers.get('content-type'), /^text\/plain/);
  assert.equal(await robots.text(), 'User-agent: *\nAllow: /\nDisallow: /home\nDisallow: /admin\nDisallow: /api/\n');
});

test('server: GET /api/health asks the database and keeps its fields', async (t) => {
  const server = await startServer(t);
  const started = Date.now();
  const res = await server.get('/api/health');
  assert.equal(res.status, 200);
  assert.ok(Date.now() - started < 1000, 'fast');
  const body = await res.json();
  assert.equal(body.ok, true);
  assert.equal(typeof body.uptime_s, 'number');
  assert.equal(body.node, process.versions.node);
});

test('server: the daily spend cap on a real webhook: the turn over the cap never reaches the model, the others do', async (t) => {
  const model = await startFakeModel(t);
  const server = await startServer(t, {
    ANTHROPIC_API_KEY: 'test-key',
    AI_MODEL: 'test-model',
    ANTHROPIC_BASE_URL: model.url,
    COALESCE_MS: '0',
    MODEL_TEXT_PER_SENDER_DAILY: '2',
  });
  const send = (n, text) =>
    server.webhook({ event_type: 'message.received', event_id: `evt_cap_${n}`, data: { chat_id: 'chat_cap', from: '+14155550188', message: { parts: [{ type: 'text', value: text }] } } });

  for (const [n, text] of [[1, 'the drill is in the garage'], [2, 'the ladder is in the shed']]) {
    assert.equal((await send(n, text)).status, 200);
    await waitFor(() => model.hits.length === n, `model call ${n}`);
  }
  assert.equal((await send(3, 'where is the drill')).status, 200);
  await waitFor(() => server.output().includes('[spend] a text turn was turned away'), 'the third turn to be turned away');
  assert.equal((await send(4, 'and the ladder')).status, 200);
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(model.hits.length, 2, 'only two turns reached the model');
  const told = server.output().split('[spend] a text turn was turned away').length - 1;
  assert.equal(told, 1, 'said once, then silent');
  assert.ok(!server.output().includes('14155550188'), 'the phone number is not in the log');
});
