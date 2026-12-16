// POST /api/demo/house (the live run on the front page): the plain JSON answers before the stream starts, the lines of the stream
// in the order they really happen, the picture before "closed", an error as the last line, a visitor who leaves, the limits, and
// the "house_ready" flag of the sample home. Real HTTP on a local port with a fake renderer: no network, no Luxor key.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createDemoGuard } from '../src/demo-guard.js';
import { createDemoSandbox } from '../src/demo.js';
import { createDailyBudget } from '../src/home-export.js';
import { createDemoHomeApi } from '../src/home-api.js';
import { createDemoHouseApi, HOUSE_ROUTE } from '../src/house-api.js';
import { createHouseMaker, DEMO_HOUSE_PER_IP_HOUR, DEMO_HOUSE_PER_SESSION_HOUR, HOUSE_MARKER } from '../src/house-picture.js';
import { LuxorError } from '../src/luxor.js';
import { deferred, fakeJpeg } from './luxor-fake.mjs';
import { fakeBrain } from './helpers.mjs';

const HOUR = 3_600_000;
const S1 = 'session-aaaa1111';
const S2 = 'session-bbbb2222';
const PAGE = `<script>window.__HOUSE__ = ${HOUSE_MARKER};</script>`;
const later = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/** The renderer the maker is given: it says its steps the way luxor.js does, and can wait, fail or follow the visitor. */
function renderer({ gate, behaviour } = {}) {
  const jobs = [];
  const state = { vmClosed: 0 };
  const render = async (job) => {
    jobs.push(job);
    if (behaviour) return behaviour(job, state);
    job.onStep({ step: 'ready', ms: 900, session: 'sbx_api_1', kernel: 'Linux 6.18.67', cores: 2, memory_mb: 1964 });
    await gate?.promise;
    job.onStep({ step: 'chrome', version: '131.0.6778.85' });
    job.onStep({ step: 'drawn', ms: 1600 });
    const picture = { image: fakeJpeg(), mime: 'image/jpeg', width: 1080, height: 1320 };
    job.onPicture(picture);
    job.onStep({ step: 'closed', ms: 250, total_ms: 3100 });
    return { ...picture, proof: {} };
  };
  return { jobs, render, state };
}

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
  t.after(() => new Promise((resolve) => (server.closeAllConnections?.(), server.close(resolve))));
  return `http://127.0.0.1:${server.address().port}`;
}

async function setup(t, { enabled = true, cap = 100, configured = true, noMaker = false, guard, gate, behaviour, limits } = {}) {
  const clock = { t: 1_800_000_000_000 };
  const sandbox = createDemoSandbox({ brain: fakeBrain(), now: () => clock.t });
  const r = renderer({ gate, behaviour });
  const budget = createDailyBudget({ cap, now: () => clock.t });
  const house = noMaker
    ? undefined
    : createHouseMaker({
        page: PAGE,
        budget,
        configured: () => configured,
        now: () => clock.t,
        render: r.render,
        limits: limits ?? { session: { limit: DEMO_HOUSE_PER_SESSION_HOUR, windowMs: HOUR }, ip: { limit: DEMO_HOUSE_PER_IP_HOUR, windowMs: HOUR } },
      });
  const theGuard = guard ?? createDemoGuard({ perIp: 1000, perSession: 1000, daily: 10_000, now: () => clock.t });
  const logs = [];
  const houseApi = createDemoHouseApi({ sandbox, guard: theGuard, house, enabled: () => enabled, log: (line) => logs.push(line) });
  const homeApi = createDemoHomeApi({ sandbox, guard: theGuard, enabled: () => enabled, log: () => {}, house });
  const base = await serve(t, async (req, res, url) => (await houseApi.handle(req, res, url)) || (await homeApi.handle(req, res, url)));
  const post = (session, { body = {}, headers = {}, contentType = 'application/json' } = {}) =>
    fetch(`${base}${HOUSE_ROUTE}`, {
      method: 'POST',
      headers: { ...(session ? { 'X-Demo-Session': session } : {}), ...(contentType ? { 'Content-Type': contentType } : {}), ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  return { clock, base, post, jobs: r.jobs, state: r.state, budget, logs, house, sandbox };
}

/** The lines of an NDJSON answer as they arrive: [{line, at}], with the time each one was read. */
async function readAll(res) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const lines = [];
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      lines.push(JSON.parse(buffer.slice(0, at)));
      buffer = buffer.slice(at + 1);
    }
    if (done) break;
  }
  assert.equal(buffer, '', 'every line ends with a newline');
  return lines;
}

test('the route is only there with DEMO_API on, answers POST only, and wants JSON and a session', async (t) => {
  const off = await setup(t, { enabled: false });
  assert.equal((await off.post(S1)).status, 404);
  assert.equal(off.jobs.length, 0);

  const d = await setup(t);
  const get = await fetch(`${d.base}${HOUSE_ROUTE}`, { headers: { 'X-Demo-Session': S1 } });
  assert.equal(get.status, 405);
  assert.equal((await d.post(S1, { contentType: 'text/plain' })).status, 415);
  const none = await d.post(null);
  assert.equal(none.status, 400);
  assert.deepEqual(await none.json(), { error: 'invalid_session' });
  for (const bad of ['x', 'has space in it!', 'a'.repeat(200)]) assert.equal((await d.post(bad)).status, 400, bad);
  assert.equal((await d.post(S1, { body: '{not json' })).status, 400);
  assert.equal((await d.post(S1, { body: { lang: 'klingon' } })).status, 400);
  assert.equal((await d.post(S1, { body: 'x'.repeat(30_000), contentType: 'application/json' })).status, 413);
  assert.equal(d.jobs.length, 0, 'nothing was drawn for any of these');
  assert.equal(d.budget.used, 0);

  // none of the refusals is a stream
  for (const res of [await d.post(null), await d.post(S1, { body: '{not json' })]) {
    assert.match(res.headers.get('content-type'), /^application\/json/);
  }
});

test('the body may be empty or {}: the sample home is drawn in English; "lang" is the language of the page', async (t) => {
  const d = await setup(t);
  const empty = await d.post(S1, { body: '' });
  assert.equal(empty.status, 200);
  await readAll(empty);
  const german = await d.post(S2, { body: { lang: 'de' } });
  assert.equal(german.status, 200);
  await readAll(german);
  assert.ok(d.jobs[0].html.includes('"lang":"en"'));
  assert.ok(d.jobs[1].html.includes('"lang":"de"'));
});

test('the stream: 200, NDJSON, never cached, not held back by a proxy, and one line per step in the order they happened', async (t) => {
  const d = await setup(t);
  const res = await d.post(S1);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/x-ndjson; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(res.headers.get('x-accel-buffering'), 'no');
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  const lines = await readAll(res);

  assert.deepEqual(lines.map((l) => l.step), ['start', 'ready', 'chrome', 'drawn', 'picture', 'closed']);
  assert.ok(Number.isInteger(lines[0].items) && lines[0].items >= 5, 'the sample home has things in it');
  assert.deepEqual(lines[1], { step: 'ready', ms: 900, session: 'sbx_api_1', kernel: 'Linux 6.18.67', cores: 2, memory_mb: 1964 });
  assert.deepEqual(lines[2], { step: 'chrome', version: '131.0.6778.85' });
  assert.deepEqual(lines[3], { step: 'drawn', ms: 1600 });
  assert.deepEqual(Object.keys(lines[4]), ['step', 'type', 'width', 'height', 'data']);
  assert.equal(lines[4].type, 'image/jpeg');
  assert.equal(lines[4].width, 1080);
  assert.equal(lines[4].height, 1320);
  assert.deepEqual([...Buffer.from(lines[4].data, 'base64')], [...fakeJpeg()], 'the picture is the bytes the machine drew');
  assert.deepEqual(lines[5], { step: 'closed', ms: 250, total_ms: 3100 }, 'closed is the last line');

  // what was drawn is this visitor's sample home, at the agreed size, and nothing but its things
  assert.equal(d.jobs.length, 1);
  assert.deepEqual([d.jobs[0].width, d.jobs[0].height], [1080, 1320]);
  assert.equal(d.budget.used, 1);
  assert.match(d.logs.join('\n'), /^\[house\] who=u_[0-9a-f]{10} ok items=\d+ bytes=\d+ ms=\d+$/m);
});

test('the lines come one by one as they happen: the first ones are read while the machine is still working', async (t) => {
  const gate = deferred();
  const d = await setup(t, { gate });
  const res = await d.post(S1);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let seen = '';
  const until = async (word) => {
    while (!seen.includes(word)) {
      const { done, value } = await reader.read();
      if (done) throw new Error(`the stream ended before "${word}"`);
      seen += decoder.decode(value, { stream: true });
    }
  };
  await until('"step":"ready"');
  assert.ok(seen.includes('"step":"start"'));
  assert.equal(seen.includes('"step":"chrome"'), false, 'the later steps have not happened yet');
  assert.equal(seen.includes('"step":"picture"'), false);
  gate.resolve();
  await until('"step":"closed"');
  assert.ok(seen.indexOf('"step":"picture"') < seen.indexOf('"step":"closed"'), 'the picture comes before closed');
  await reader.cancel();
});

test('a failure is the last line, in three words only: busy, timeout or failed, and never what the error said', async (t) => {
  const cases = [
    [new LuxorError('BUSY', 'places taken secret-detail'), 'busy'],
    [new LuxorError('TIMEOUT', 'too slow secret-detail'), 'timeout'],
    [new LuxorError('RENDER_FAILED', 'chrome died secret-detail'), 'failed'],
    [new LuxorError('NOT_CONFIGURED', 'no key secret-detail'), 'failed'],
    [new Error('anything else secret-detail'), 'failed'],
  ];
  for (const [error, code] of cases) {
    const d = await setup(t, {
      behaviour: async (job) => {
        job.onStep({ step: 'ready', ms: 900, session: 'sbx_x', kernel: 'Linux 6.18.67', cores: 2, memory_mb: 1964 });
        throw error;
      },
    });
    const res = await d.post(S1);
    assert.equal(res.status, 200, 'the stream had already started');
    const text = await res.text();
    const lines = text.trim().split('\n').map((l) => JSON.parse(l));
    assert.deepEqual(lines.map((l) => l.step), ['start', 'ready', 'error'], code);
    assert.deepEqual(lines.at(-1), { step: 'error', code });
    assert.equal(text.includes('secret-detail'), false, 'the body never carries what the error said');
    assert.equal(d.logs.join('\n').includes('secret-detail'), false, 'neither does the log');
    assert.ok(!lines.some((l) => l.step === 'closed' || l.step === 'picture'), 'no closed and no picture after a failure');
  }
});

test('BUSY and NOT_CONFIGURED give the place back; another failure does not', async (t) => {
  let outcome = new LuxorError('BUSY', 'x');
  const d = await setup(t, { behaviour: async () => { throw outcome; } });
  await (await d.post(S1)).text();
  assert.equal(d.budget.used, 0);
  outcome = new LuxorError('RENDER_FAILED', 'x');
  await (await d.post(S1)).text();
  assert.equal(d.budget.used, 1);
});

test('a visitor who leaves ends the job: the signal fires, the machine is closed, nothing throws and the server goes on', async (t) => {
  const stopped = deferred();
  const d = await setup(t, {
    behaviour: async (job, state) => {
      job.onStep({ step: 'ready', ms: 900, session: 'sbx_x', kernel: 'Linux 6.18.67', cores: 2, memory_mb: 1964 });
      await new Promise((resolve) => job.signal.addEventListener('abort', resolve, { once: true }));
      state.vmClosed++; // what luxor.js does in its "finally"
      stopped.resolve();
      // a write to a closed socket must not break anything either
      job.onStep({ step: 'chrome', version: 'late' });
      throw new LuxorError('ABORTED', 'the caller left');
    },
  });
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  t.after(() => {
    console.error = original;
  });
  const controller = new AbortController();
  const res = await fetch(`${d.base}${HOUSE_ROUTE}`, { method: 'POST', headers: { 'X-Demo-Session': S1, 'Content-Type': 'application/json' }, body: '{}', signal: controller.signal });
  const reader = res.body.getReader();
  await reader.read(); // the first line is there
  controller.abort();
  await Promise.race([stopped.promise, later(2000).then(() => assert.fail('the job did not end when the visitor left'))]);
  assert.equal(d.state.vmClosed, 1);
  assert.equal(d.jobs[0].signal.aborted, true);
  await later(50);
  assert.deepEqual(errors, [], 'nothing was thrown or logged as an error');
  assert.match(d.logs.join('\n'), /^\[house\] who=u_[0-9a-f]{10} left: ABORTED$/m);

  // the server still answers
  const again = await d.post(S2);
  assert.equal(again.status, 200);
  await again.body.cancel(); // this one waits for its visitor too
});

test('limits: 3 an hour per session, 12 an hour per address, the daily cap of all, each as plain JSON with Retry-After before any stream', async (t) => {
  const d = await setup(t);
  for (let i = 0; i < DEMO_HOUSE_PER_SESSION_HOUR; i++) assert.equal((await d.post(S1)).status, 200);
  const over = await d.post(S1);
  assert.equal(over.status, 429);
  assert.match(over.headers.get('content-type'), /^application\/json/);
  assert.deepEqual(await over.json(), { error: 'too_many_requests', scope: 'session' });
  assert.ok(Number(over.headers.get('retry-after')) > 0);
  const jobs = d.jobs.length;
  assert.equal(jobs, DEMO_HOUSE_PER_SESSION_HOUR);

  // other sessions of this address: 3 used above, so 9 more are allowed and the next one is the address limit
  let ok = 0;
  let refused = null;
  for (let i = 0; i < 12; i++) {
    const res = await d.post(`session-new-${i}-aaaa`);
    if (res.status === 200) {
      ok++;
      await res.text();
    } else refused ??= res;
  }
  assert.equal(ok, DEMO_HOUSE_PER_IP_HOUR - DEMO_HOUSE_PER_SESSION_HOUR);
  assert.equal(refused.status, 429);
  assert.equal((await refused.json()).scope, 'ip');

  d.clock.t += HOUR + 1000;
  const fresh = await d.post(S1);
  assert.equal(fresh.status, 200);
  await fresh.text();

  const capped = await setup(t, { cap: 1 });
  await (await capped.post(S1)).text();
  const day = await capped.post(S2);
  assert.equal(day.status, 429);
  assert.equal((await day.json()).scope, 'day');
});

test('the demo guard of the other demo routes counts this one too', async (t) => {
  const d = await setup(t, { guard: createDemoGuard({ perIp: 1000, perSession: 2, daily: 10_000 }) });
  assert.equal((await d.post(S1)).status, 200);
  assert.equal((await d.post(S1)).status, 200);
  const third = await d.post(S1);
  assert.equal(third.status, 429);
  assert.ok(Number(third.headers.get('retry-after')) > 0);
});

test('without a Luxor key and snapshot, or without a maker, or with the daily cap at 0: 503 not_configured, plain JSON, nothing drawn', async (t) => {
  for (const options of [{ configured: false }, { noMaker: true }, { cap: 0 }]) {
    const d = await setup(t, options);
    const res = await d.post(S1);
    assert.equal(res.status, 503, JSON.stringify(options));
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.deepEqual(await res.json(), { error: 'not_configured' });
    assert.equal(d.jobs.length, 0);
  }
});

test('GET /api/demo/home says if the picture can be made: house_ready, true only when the maker can run and the cap is not 0', async (t) => {
  for (const [options, want] of [[{}, true], [{ configured: false }, false], [{ noMaker: true }, false], [{ cap: 0 }, false]]) {
    const d = await setup(t, options);
    const res = await fetch(`${d.base}/api/demo/home`, { headers: { 'X-Demo-Session': S1 } });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.house_ready, want, JSON.stringify(options));
    assert.equal(typeof body.export_ready, 'boolean');
  }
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

test('the real server: with no Luxor key the route answers 503 not_configured and the sample home says house_ready false; off without DEMO_API', async (t) => {
  const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
  const start = async (demoApi) => {
    const port = await freePort();
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-house-'));
    const env = {
      ...process.env,
      PORT: String(port), DATA_DIR: dataDir, NODE_ENV: 'development', DEMO_API: demoApi,
      LINQ_API_KEY: '', LINQ_WEBHOOK_SECRET: '', ANTHROPIC_API_KEY: '', AI_MODEL: '', BRAIN_WARMUP: '0',
      MS_PROJECT_ID: '', MS_INGEST_KEY: '', MS_PROJECT_SLUG: '', LINQ_NUMBER: '', PUBLIC_URL: '', LUXOR_API_KEY: '', LUXOR_SNAPSHOT_ID: '', LUXOR_HOUSE_DAILY_CAP: '',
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
    return { base: `http://127.0.0.1:${port}`, output: () => output };
  };

  const on = await start('1');
  const res = await fetch(`${on.base}${HOUSE_ROUTE}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Demo-Session': S1 }, body: '{}' });
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: 'not_configured' });
  const home = await (await fetch(`${on.base}/api/demo/home`, { headers: { 'X-Demo-Session': S1 } })).json();
  assert.equal(home.house_ready, false);
  assert.equal(on.output().includes('LUXOR_API_KEY='), false);

  const off = await start('');
  const gone = await fetch(`${off.base}${HOUSE_ROUTE}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Demo-Session': S1 }, body: '{}' });
  assert.equal(gone.status, 404);
});
