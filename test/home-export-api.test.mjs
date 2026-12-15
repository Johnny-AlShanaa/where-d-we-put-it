// POST /api/home/export (the owner's dashboard) and POST /api/demo/home/export (the sample home): auth, headers,
// limits, honest errors. Real HTTP on a local port with a fake renderer: no network, no Luxor key.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDemoGuard } from '../src/demo-guard.js';
import { createDemoSandbox } from '../src/demo.js';
import { createDemoHomeApi, createHomeApi } from '../src/home-api.js';
import { createDailyBudget, createHomeExporter, DEMO_LISTS_PER_IP_HOUR, DEMO_LISTS_PER_SESSION_HOUR, HOME_LISTS_PER_HOUR } from '../src/home-export.js';
import { LuxorError } from '../src/luxor.js';
import { fakePdf } from './luxor-fake.mjs';
import { chatIdFor, decision, fakeBrain, makeWorld } from './helpers.mjs';

const A = '+10000000001';
const HOUR = 3_600_000;
const text = (reply) => reply.parts[0].value;
const addAction = (place, names) => ({ type: 'add_items', place, use_photo: false, items: names.map((name) => ({ name })) });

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
    const raw = Buffer.from(await res.arrayBuffer());
    let json = null;
    try {
      json = JSON.parse(raw.toString('utf8'));
    } catch {
      // a PDF
    }
    return { status: res.status, json, headers: res.headers, raw };
  };
}

/** A fake renderer that records its jobs and answers with a fake PDF (or with what `behaviour` says). */
function renderer(behaviour) {
  const jobs = [];
  const render = async (job) => {
    const proof = { sessionId: 'sbx_api_1', chromeVersion: '131.0.0.0', readyMs: 800 };
    jobs.push({ html: job.html(proof), files: job.files });
    if (behaviour) return behaviour(job);
    return { pdf: fakePdf('api'), proof: { ...proof, ms: 2345, fromSnapshot: true } };
  };
  return { jobs, render };
}

async function setupReal(t, { behaviour, cap = 100, configured = () => true, noExporter = false, items = true } = {}) {
  const w = await makeWorld();
  t.after(() => w.cleanup());
  const r = renderer(behaviour);
  const budget = createDailyBudget({ cap, now: () => w.clock.t });
  const exporter = createHomeExporter({ render: r.render, configured, budget, now: () => w.clock.t, limits: { home: { limit: HOME_LISTS_PER_HOUR, windowMs: HOUR } } });
  const logs = [];
  const api = createHomeApi({ db: w.db, send: async () => {}, now: () => w.clock.t, dataDir: w.dataDir, log: (line) => logs.push(line), exporter: noExporter ? undefined : exporter });
  const call = await serve(t, api.handle);
  w.deps.publicUrl = 'https://home.example';
  await w.send(A, 'START');
  if (items) {
    w.brain.next = decision({ reply: 'Saved.', actions: [addAction('Garage', ['Camping stove', 'Winter tyres'])] });
    await w.send(A, 'stove and tyres in the garage');
  }
  const link = await w.send(A, 'dashboard');
  const token = /#t=([A-Za-z0-9_-]{43})$/.exec(text(link))[1];
  const session = await call('POST', '/api/home/session', { body: { token } });
  const cookie = `home_session=${/home_session=([^;]+)/.exec(session.headers.get('set-cookie'))[1]}`;
  return { w, call, cookie, jobs: r.jobs, budget, logs };
}

test('export: needs the owner session, is a POST with a JSON body, and is not a GET', async (t) => {
  const s = await setupReal(t);
  const none = await s.call('POST', '/api/home/export', { body: {} });
  assert.equal(none.status, 401);
  assert.equal(none.headers.get('content-type')?.startsWith('application/pdf'), false);
  assert.equal(s.jobs.length, 0, 'nothing was rendered for a stranger');
  const wrongType = await s.call('POST', '/api/home/export', { cookie: s.cookie, body: '{}', contentType: 'text/plain' });
  assert.equal(wrongType.status, 415);
  const get = await s.call('GET', '/api/home/export', { cookie: s.cookie });
  assert.equal(get.status, 405);
  assert.equal(s.jobs.length, 0);
});

test('export: the answer is the PDF itself, as an attachment, never cached, with the proof of the run in headers', async (t) => {
  const s = await setupReal(t);
  const res = await s.call('POST', '/api/home/export', { cookie: s.cookie, body: {} });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.match(res.headers.get('content-disposition'), /^attachment; filename="home-list-\d{4}-\d{2}-\d{2}\.pdf"$/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('content-length'), String(fakePdf('api').length));
  assert.equal(res.headers.get('x-luxor-session'), 'sbx_api_1');
  assert.equal(res.headers.get('x-luxor-chrome'), '131.0.0.0');
  assert.equal(res.headers.get('x-luxor-render-ms'), '2345');
  assert.deepEqual([...res.raw], [...fakePdf('api')]);
  assert.equal(res.headers.get('set-cookie'), null);

  assert.equal(s.jobs.length, 1);
  assert.match(s.jobs[0].html, /Camping stove/);
  assert.match(s.jobs[0].html, /<html lang="en" dir="ltr">/, 'the owner\'s language');
  assert.match(s.logs.at(-1), /^\[export\] who=u_[0-9a-f]{10} ok items=2 photos=0 bytes=\d+ ms=2345$/);
  assert.doesNotMatch(s.logs.join('\n'), /Camping|stove/, 'no item text in the log');
});

test('export: the page may name a language; an unknown one is refused before any sandbox', async (t) => {
  const s = await setupReal(t);
  const de = await s.call('POST', '/api/home/export', { cookie: s.cookie, body: { lang: 'de' } });
  assert.equal(de.status, 200);
  assert.match(s.jobs[0].html, /<html lang="de"/);
  const ar = await s.call('POST', '/api/home/export', { cookie: s.cookie, body: { lang: 'ar' } });
  assert.equal(ar.status, 200);
  assert.match(s.jobs[1].html, /<html lang="ar" dir="rtl">/);
  for (const lang of ['xx', 'EN', '', 7, null]) {
    const bad = await s.call('POST', '/api/home/export', { cookie: s.cookie, body: { lang } });
    assert.equal(bad.status, 400, String(lang));
    assert.equal(bad.json.error, 'invalid_lang');
  }
  assert.equal(s.jobs.length, 2);
});

test('export: an empty home is a 409 nothing_saved, with no sandbox and no cost', async (t) => {
  const s = await setupReal(t, { items: false });
  const res = await s.call('POST', '/api/home/export', { cookie: s.cookie, body: {} });
  assert.equal(res.status, 409);
  assert.equal(res.json.error, 'nothing_saved');
  assert.equal(s.jobs.length, 0);
  assert.equal(s.budget.used, 0);
});

test('export: 3 lists an hour per home, then 429 with Retry-After; an hour later it works again', async (t) => {
  const s = await setupReal(t);
  for (let i = 0; i < HOME_LISTS_PER_HOUR; i++) assert.equal((await s.call('POST', '/api/home/export', { cookie: s.cookie, body: {} })).status, 200);
  s.w.clock.t += 5 * 60_000;
  const over = await s.call('POST', '/api/home/export', { cookie: s.cookie, body: {} });
  assert.equal(over.status, 429);
  assert.equal(over.json.error, 'too_many_requests');
  assert.equal(over.json.scope, 'home');
  assert.equal(over.headers.get('retry-after'), String(55 * 60));
  assert.equal(s.jobs.length, 3);
  s.w.clock.t += HOUR;
  assert.equal((await s.call('POST', '/api/home/export', { cookie: s.cookie, body: {} })).status, 200);
});

test('export: the daily cap of the whole app says so (scope day)', async (t) => {
  const s = await setupReal(t, { cap: 1 });
  assert.equal((await s.call('POST', '/api/home/export', { cookie: s.cookie, body: {} })).status, 200);
  const over = await s.call('POST', '/api/home/export', { cookie: s.cookie, body: {} });
  assert.equal(over.status, 429);
  assert.equal(over.json.scope, 'day');
  assert.ok(Number(over.headers.get('retry-after')) > 0);
});

test('export: failures are honest and typed; no PDF, no message from inside, the key or the document', async (t) => {
  const cases = [
    [new LuxorError('BUSY', 'places taken secret-detail'), 503, 'busy', '20'],
    [new LuxorError('TIMEOUT', 'too slow secret-detail'), 504, 'render_timeout', null],
    [new LuxorError('NOT_CONFIGURED', 'no key secret-detail'), 503, 'not_configured', null],
    [new LuxorError('RENDER_FAILED', 'chrome died secret-detail'), 502, 'render_failed', null],
    [new Error('anything else secret-detail'), 502, 'render_failed', null],
  ];
  for (const [error, status, code, retry] of cases) {
    const s = await setupReal(t, { behaviour: async () => { throw error; } });
    const res = await s.call('POST', '/api/home/export', { cookie: s.cookie, body: {} });
    assert.equal(res.status, status, code);
    assert.equal(res.json.error, code);
    assert.equal(res.headers.get('retry-after'), retry, code);
    assert.equal(res.headers.get('content-type')?.startsWith('application/json'), true);
    assert.equal(res.raw.toString('utf8').includes('secret-detail'), false, 'the body never carries what the error said');
    assert.equal(s.logs.join('\n').includes('secret-detail'), false, 'neither does the log');
    assert.match(s.logs.at(-1), /^\[export\] who=u_[0-9a-f]{10} failed: [A-Z_]+$/);
  }
});

test('export: with no key, or no exporter at all, the answer is 503 not_configured and nothing is rendered', async (t) => {
  for (const options of [{ configured: () => false }, { noExporter: true }]) {
    const s = await setupReal(t, options);
    const res = await s.call('POST', '/api/home/export', { cookie: s.cookie, body: {} });
    assert.equal(res.status, 503);
    assert.equal(res.json.error, 'not_configured');
    assert.equal(s.jobs.length, 0);
  }
});

test('the dashboard data says if the PDF maker is on, so the page can hide the button when it is off', async (t) => {
  for (const [options, want] of [[{}, true], [{ configured: () => false }, false], [{ noExporter: true }, false]]) {
    const s = await setupReal(t, options);
    const res = await s.call('GET', '/api/home', { cookie: s.cookie });
    assert.equal(res.status, 200);
    assert.equal(res.json.export_ready, want);
  }
});

test('a home never gets the list of another home', async (t) => {
  const s = await setupReal(t);
  const other = '+10000000004';
  await s.w.send(other, 'START');
  s.w.brain.next = decision({ reply: 'Saved.', actions: [addAction('Attic', ['Someone else christmas tree'])] });
  await s.w.send(other, 'tree in the attic');
  await s.call('POST', '/api/home/export', { cookie: s.cookie, body: {} });
  assert.doesNotMatch(s.jobs[0].html, /christmas tree/);
  assert.match(s.jobs[0].html, /Camping stove/);
  assert.equal(chatIdFor(other).length > 0, true);
});

// ---- the sample home (DEMO_API) ----

async function setupDemo(t, { enabled = true, cap = 100, behaviour, configured = true } = {}) {
  const clock = { t: 1_800_000_000_000 };
  const sandbox = createDemoSandbox({ brain: fakeBrain(), now: () => clock.t });
  const r = renderer(behaviour);
  const budget = createDailyBudget({ cap, now: () => clock.t });
  const exporter = createHomeExporter({
    render: r.render,
    configured: () => configured,
    budget,
    now: () => clock.t,
    limits: { session: { limit: DEMO_LISTS_PER_SESSION_HOUR, windowMs: HOUR }, ip: { limit: DEMO_LISTS_PER_IP_HOUR, windowMs: HOUR } },
  });
  const api = createDemoHomeApi({
    sandbox,
    guard: createDemoGuard({ perIp: 1000, perSession: 1000, daily: 10_000, now: () => clock.t }),
    enabled: () => enabled,
    log: () => {},
    exporter,
  });
  const call = await serve(t, api.handle);
  const as = (session) => ({ headers: { 'x-demo-session': session } });
  return { clock, call, as, jobs: r.jobs, budget };
}

test('demo export: a session id is needed, DEMO_API must be on, and the answer is the sample home as a PDF', async (t) => {
  const off = await setupDemo(t, { enabled: false });
  assert.equal((await off.call('POST', '/api/demo/home/export', { ...off.as('session-aaaa1111'), body: {} })).status, 404);
  const d = await setupDemo(t);
  const none = await d.call('POST', '/api/demo/home/export', { body: {} });
  assert.equal(none.status, 400);
  assert.equal(none.json.error, 'invalid_session');
  assert.equal(d.jobs.length, 0);
  const res = await d.call('POST', '/api/demo/home/export', { ...d.as('session-aaaa1111'), body: {} });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/pdf');
  assert.match(res.headers.get('content-disposition'), /^attachment; filename="home-list-/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual([...res.raw], [...fakePdf('api')]);
  assert.equal(d.jobs.length, 1);
  assert.match(d.jobs[0].html, /Rendered in an isolated Luxor sandbox/);
  assert.equal(d.jobs[0].files.length, 0, 'the sample home has no photos to send');
});

test('demo export: 2 an hour per session, then 429 for that session only', async (t) => {
  const d = await setupDemo(t);
  const S1 = 'session-aaaa1111';
  const S2 = 'session-bbbb2222';
  for (let i = 0; i < DEMO_LISTS_PER_SESSION_HOUR; i++) assert.equal((await d.call('POST', '/api/demo/home/export', { ...d.as(S1), body: {} })).status, 200);
  const over = await d.call('POST', '/api/demo/home/export', { ...d.as(S1), body: {} });
  assert.equal(over.status, 429);
  assert.equal(over.json.scope, 'session');
  assert.ok(Number(over.headers.get('retry-after')) > 0);
  assert.equal((await d.call('POST', '/api/demo/home/export', { ...d.as(S2), body: {} })).status, 200, 'another session has its own two');
  d.clock.t += HOUR + 1000;
  assert.equal((await d.call('POST', '/api/demo/home/export', { ...d.as(S1), body: {} })).status, 200);
});

test('demo export: one address cannot get around the session limit with new session ids', async (t) => {
  const d = await setupDemo(t);
  let ok = 0;
  let refused = null;
  for (let i = 0; i < 12; i++) {
    const res = await d.call('POST', '/api/demo/home/export', { ...d.as(`session-new-${i}-aaaa`), body: {} });
    if (res.status === 200) ok++;
    else refused ??= res;
  }
  assert.equal(ok, DEMO_LISTS_PER_IP_HOUR);
  assert.equal(refused.status, 429);
  assert.equal(refused.json.scope, 'ip');
});

test('demo export: the daily cap is shared, and a failing or unconfigured sandbox gives an honest error, never a PDF', async (t) => {
  const capped = await setupDemo(t, { cap: 1 });
  assert.equal((await capped.call('POST', '/api/demo/home/export', { ...capped.as('session-aaaa1111'), body: {} })).status, 200);
  const over = await capped.call('POST', '/api/demo/home/export', { ...capped.as('session-bbbb2222'), body: {} });
  assert.equal(over.status, 429);
  assert.equal(over.json.scope, 'day');

  const off = await setupDemo(t, { configured: false });
  const res = await off.call('POST', '/api/demo/home/export', { ...off.as('session-aaaa1111'), body: {} });
  assert.equal(res.status, 503);
  assert.equal(res.json.error, 'not_configured');
  assert.equal(off.jobs.length, 0);

  const broken = await setupDemo(t, { behaviour: async () => { throw new LuxorError('RENDER_FAILED', 'x'); } });
  const failed = await broken.call('POST', '/api/demo/home/export', { ...broken.as('session-aaaa1111'), body: {} });
  assert.equal(failed.status, 502);
  assert.equal(failed.json.error, 'render_failed');
});

// ---- the real server process, no Luxor key ----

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

test('the real server: with no Luxor key both export routes answer honestly (401, and 503 not_configured), never a made-up file', async (t) => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-export-'));
  const env = {
    ...process.env,
    PORT: String(port), DATA_DIR: dataDir, NODE_ENV: 'development', DEMO_API: '1',
    LINQ_API_KEY: '', LINQ_WEBHOOK_SECRET: '', ANTHROPIC_API_KEY: '', AI_MODEL: '', BRAIN_WARMUP: '0',
    MS_PROJECT_ID: '', MS_INGEST_KEY: '', MS_PROJECT_SLUG: '', LINQ_NUMBER: '', PUBLIC_URL: '', LUXOR_API_KEY: '', LUXOR_SNAPSHOT_ID: '',
  };
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(root, 'src', 'server.js')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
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
  const post = (pathname, headers = {}) => fetch(base + pathname, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: '{}' });

  assert.equal((await post('/api/home/export')).status, 401);
  const demo = await post('/api/demo/home/export', { 'X-Demo-Session': 'session-aaaa1111' });
  assert.equal(demo.status, 503);
  assert.deepEqual(await demo.json(), { error: 'not_configured' });
  assert.match(output, /Listening/);
  assert.equal(output.includes('LUXOR_API_KEY='), false);

  // the page itself is served and offers the button
  const page = await (await fetch(`${base}/home`)).text();
  assert.match(page, /Download the home list \(PDF\)/);
  assert.equal((await readFile(path.join(root, 'public', 'home.html'), 'utf8')).includes('/export'), true);
});
