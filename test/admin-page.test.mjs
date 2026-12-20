// The operator's stats page, public/admin.html, served at GET /admin. Two layers: the real server as a
// child process on a free local port (no keys, so nothing can leave the machine), and the file itself:
// one self-contained page with nothing from another host, no raw HTML built from data, and the mock mode.
// What the page does in a browser is not tested here.
// Words and characters the files must not hold are built from pieces or \u escapes, so this file does
// not hold them either.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { adminStats, createAdminToken } from '../src/core/admin.js';
import { openDb } from '../src/store.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const PAGE = path.join(ROOT, 'public', 'admin.html');
const MAX_BYTES = 60_000;
const ADMIN = '+10000000009';
const SALT = 'admin-page-test-salt';

const html = await readFile(PAGE, 'utf8');
const script = /<script>([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';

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

/**
 * Start the real server with an empty setup. `admin` is the value of ADMIN_NUMBERS (undefined leaves it unset).
 * `seed(dataDir)` runs before the start, to put rows into the database file.
 */
async function startServer(t, { admin, seed } = {}) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-admin-'));
  const seeded = seed ? await seed(dataDir) : undefined;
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
  };
  delete env.DEMO_API;
  delete env.ADMIN_NUMBERS;
  env.TURNS_SALT = SALT; // the same key in the test and in the server, so a token made here opens a session there
  if (admin !== undefined) env.ADMIN_NUMBERS = admin;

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
  return { base: `http://127.0.0.1:${port}`, output: () => output, seeded };
}

// ---- the route ----

test('GET /admin serves the page while ADMIN_NUMBERS names someone: HTML, never cached, no referrer, not indexed, the file as it is', async (t) => {
  const { base } = await startServer(t, { admin: ADMIN });
  for (const address of ['/admin', '/admin?mock=1']) {
    const res = await fetch(`${base}${address}`);
    assert.equal(res.status, 200, address);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8', address);
    assert.equal(res.headers.get('cache-control'), 'no-store', address);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer', address);
    assert.match(res.headers.get('x-robots-tag'), /noindex/, address);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', address);
    assert.equal(res.headers.get('set-cookie'), null, address);
    assert.equal(await res.text(), html, `${address} is the file, with nothing filled in`);
  }
  assert.equal((await fetch(`${base}/admin`, { method: 'POST' })).status, 404, 'only GET');
  assert.equal((await fetch(`${base}/admin/`)).status, 404);
  assert.equal((await fetch(`${base}/admin.html`)).status, 404);
  const api = await fetch(`${base}/api/admin/stats`);
  assert.equal(api.status, 401, 'no session: the page shows its expired-link screen');
  assert.deepEqual(await api.json(), { error: 'unauthorized' });
  const noJson = await fetch(`${base}/api/admin/session`, { method: 'POST', body: 'token=x' });
  assert.equal(noJson.status, 415);
  // the font the page asks for
  const font = await fetch(`${base}/brand/fonts/BricolageGrotesque-Bold-subset.woff2`);
  assert.equal(font.status, 200);
});

test('with ADMIN_NUMBERS unset, empty or without one valid contact, the page and the API are a plain 404 like any unknown path', async (t) => {
  for (const admin of [undefined, '', '  ,  ', 'garbage']) {
    const { base, output } = await startServer(t, { admin });
    const unknown = await fetch(`${base}/zzz`);
    const unknownBody = await unknown.text();
    assert.equal(unknown.status, 404);
    for (const [method, route] of [['GET', '/admin'], ['GET', '/api/admin/stats'], ['POST', '/api/admin/session'], ['POST', '/api/admin/logout'], ['GET', '/api/admin']]) {
      const res = await fetch(`${base}${route}`, { method, headers: method === 'POST' ? { 'Content-Type': 'application/json' } : {}, body: method === 'POST' ? '{}' : undefined });
      assert.equal(res.status, 404, `${method} ${route} ${JSON.stringify(admin)}`);
      assert.equal(await res.text(), unknownBody, 'the same answer as a path that does not exist');
      assert.equal(res.headers.get('set-cookie'), null);
    }
    if (admin === 'garbage') {
      assert.match(output(), /\[config\] ADMIN_NUMBERS: 1 entry is not a phone number or e-mail and was ignored/, 'only a typo is worth a warning');
      assert.doesNotMatch(output(), /garbage/, 'and it never repeats the value');
    } else {
      assert.doesNotMatch(output(), /admin/i, 'nothing in the boot output when the feature is off or not set');
    }
  }
});

test('a bad entry in ADMIN_NUMBERS gives one boot warning that does not repeat the value, and the good one still works', async (t) => {
  const { base, output } = await startServer(t, { admin: `not-a-number, ${ADMIN}` });
  assert.match(output(), /\[config\] ADMIN_NUMBERS: 1 entry is not a phone number or e-mail and was ignored/);
  assert.doesNotMatch(output(), /not-a-number/);
  assert.doesNotMatch(output(), new RegExp(ADMIN.replace('+', '\\+')));
  assert.equal((await fetch(`${base}/admin`)).status, 200);
});

test('end to end on the real server: a link token opens a session, the stats come back as counts, logout ends it', async (t) => {
  const { base, seeded } = await startServer(t, {
    admin: ADMIN,
    seed: async (dataDir) => {
      process.env.TURNS_SALT = SALT;
      const db = openDb(path.join(dataDir, 'app.db'));
      const made = createAdminToken(db);
      db.close();
      return made.token;
    },
  });
  const json = { 'Content-Type': 'application/json' };
  const session = await fetch(`${base}/api/admin/session`, { method: 'POST', headers: json, body: JSON.stringify({ token: seeded }) });
  assert.equal(session.status, 200);
  const setCookie = session.headers.get('set-cookie');
  for (const part of ['admin_session=', 'HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/api/admin', 'Max-Age=7200']) assert.ok(setCookie.includes(part), part);
  const cookie = /^(admin_session=[^;]+)/.exec(setCookie)[1];

  const again = await fetch(`${base}/api/admin/session`, { method: 'POST', headers: json, body: JSON.stringify({ token: seeded }) });
  assert.equal(again.status, 401, 'the token is one time');

  const stats = await fetch(`${base}/api/admin/stats`, { headers: { Cookie: cookie } });
  assert.equal(stats.status, 200);
  assert.equal(stats.headers.get('cache-control'), 'no-store');
  const body = await stats.json();
  assert.deepEqual(Object.keys(body).sort(), Object.keys(adminStats(openDb(':memory:'))).sort());
  assert.equal(body.homes.total, 0);
  assert.equal(body.daily.length, 14);

  const out = await fetch(`${base}/api/admin/logout`, { method: 'POST', headers: { ...json, Cookie: cookie }, body: '{}' });
  assert.equal(out.status, 200);
  assert.equal((await fetch(`${base}/api/admin/stats`, { headers: { Cookie: cookie } })).status, 401);
});

// ---- the file ----

test('admin.html is one self-contained page of a sensible size', () => {
  const bytes = Buffer.byteLength(html);
  assert.ok(bytes > 10_000, `only ${bytes} bytes: is the page there?`);
  assert.ok(bytes < MAX_BYTES, `${bytes} bytes, the limit is ${MAX_BYTES}`);
  assert.match(html, /^<!DOCTYPE html>\r?\n<html lang="en">/);
  assert.match(html, /<meta charset="utf-8">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1/);
  assert.match(html, /<meta name="robots" content="noindex, nofollow">/);
  assert.equal(html.includes('\uFEFF'), false, 'no byte order mark');
  // everything is inline: one style block, one script block, no file of its own to fetch
  assert.equal((html.match(/<style[\s>]/g) ?? []).length, 1);
  assert.equal((html.match(/<script[\s>]/g) ?? []).length, 1);
  assert.equal(/<script[^>]*\ssrc=/i.test(html), false, 'no script file');
  assert.equal(/<link[^>]*rel="stylesheet"/i.test(html), false, 'no style sheet file');
  assert.equal(/@import/i.test(html), false);
  assert.equal(/<(?:iframe|object|embed|base|form)[\s>]/i.test(html), false);
  assert.equal(/\{\{[A-Z_]+\}\}/.test(html), false, 'no placeholder: the server sends the file as it is');
});

test('admin.html holds no address of another host and has the same content security policy as the dashboard', async () => {
  assert.equal(/https?:/i.test(html), false, 'no http: or https: anywhere, not even a namespace');
  assert.equal(/(?:src|href|action|srcset|poster)\s*=\s*["']?\s*\/\//i.test(html), false, 'no //host address in an attribute');
  assert.equal(/url\(\s*["']?\s*\/\//i.test(html), false, 'no //host address in CSS');
  assert.equal(/\b(?:wss?|ftp):\/\//i.test(html), false);
  const attrs = [...html.matchAll(/\s(?:src|href|action)="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(attrs.length > 0);
  for (const value of attrs) assert.match(value, /^(?:#[\w-]+|\/|\/brand\/favicon\.svg|\/brand\/avatar-512\.png)$/, `attribute value ${value}`);
  const cssUrls = [...html.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1]);
  assert.deepEqual(cssUrls, ['/brand/fonts/BricolageGrotesque-Bold-subset.woff2'], 'the only file it loads: our own headline font');
  const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1] ?? '';
  const home = await readFile(path.join(ROOT, 'public', 'home.html'), 'utf8');
  assert.equal(policy, /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(home)[1], 'the same policy as the owner dashboard');
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /script-src 'unsafe-inline'/);
  assert.match(policy, /connect-src 'self'/);
  assert.match(policy, /form-action 'none'/);
  assert.match(policy, /base-uri 'none'/);
  assert.equal(/\*|https?:/.test(policy), false, 'the policy names no other host');
  assert.match(html, /<meta name="referrer" content="no-referrer">/);
});

test('admin.html has no Arabic letters, no long dashes and none of the words that must stay out', () => {
  assert.equal(/[\u0600-\u06FF\u0750-\u077F\u0870-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(html), false, 'no Arabic characters');
  assert.equal(/[\u2012\u2013\u2014\u2015]/.test(html), false, 'no en dash or em dash (use a comma, a colon or a hyphen)');
  assert.equal(/&(?:ndash|mdash|#8211|#8212|#x2013|#x2014);/i.test(html), false, 'not as an entity either');
  const assistant = ['cl', 'aude'].join('');
  assert.equal(html.toLowerCase().includes(assistant), false, 'the name of the coding assistant is not in the page');
  assert.equal(/lang="(?!en")/.test(html), false, 'the interface is English');
});

test('admin.html never builds HTML from data: text goes in as text', () => {
  for (const risky of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'DOMParser', 'createContextualFragment', 'srcdoc', 'eval(', 'new Function', 'javascript:']) {
    assert.equal(html.includes(risky), false, risky);
  }
  assert.equal(/\son[a-z]+\s*=\s*["']/i.test(html.replace(script, '')), false, 'no inline event handler in the markup');
});

test('the inline script is valid JavaScript and talks to the API the way docs/ADMIN.md says', () => {
  assert.ok(script.length > 5000);
  assert.doesNotThrow(() => new vm.Script(script, { filename: 'admin.html' }));

  // the token comes out of the fragment, the address is cleaned first, the exchange is a POST
  assert.match(script, /#t=\(/, 'reads #t=<token>');
  assert.ok(script.indexOf('history.replaceState(') > 0 && script.indexOf('history.replaceState(') < script.indexOf('fetch('), 'the token leaves the address bar before any request');
  assert.match(script, /call\('POST', '\/session', \{ token: t \}\)/);
  assert.match(script, /call\('POST', '\/logout'\)/);
  assert.match(script, /call\('GET', '\/stats'\)/);
  assert.match(script, /const BASE = '\/api\/admin'/);
  assert.match(script, /headers\['Content-Type'\] = 'application\/json'/, 'state-changing calls are JSON (the server answers 415 otherwise)');
  assert.equal(/document\.cookie/.test(script), false, 'the session cookie is HttpOnly: the page never touches cookies');
  assert.equal(/(?:local|session)Storage/i.test(script), false, 'nothing is kept in the browser');
  assert.equal((script.match(/\bfetch\(/g) ?? []).length, 1, 'one fetch call: everything goes through the api object');

  // mock mode: its own data, also when the file is opened from disk
  assert.match(script, /qs\.get\('mock'\) === '1' \|\| location\.protocol === 'file:'/);
  assert.match(script, /MODE === 'mock' \? mockApi\(\)/);
});

test('every number the page reads is one the API sends, and the mock data has the same shape', () => {
  const shape = adminStats(openDb(':memory:'));
  const read = [...script.matchAll(/\bd\.(homes|people|things|joins_30d)\.([a-z_0-9]+)/g)].map((m) => [m[1], m[2]]);
  assert.ok(read.length >= 10, 'the page reads the sections');
  for (const [section, key] of read) assert.ok(Object.hasOwn(shape[section], key), `${section}.${key}`);
  for (const top of ['daily', 'languages', 'test_homes_excluded', 'generated_at']) assert.ok(script.includes(`d.${top}`), `the page reads ${top}`);
  const daily = [...script.matchAll(/chart\('[^']+', '([a-z_]+)'\)/g)].map((m) => m[1]);
  assert.deepEqual(daily, ['new_homes', 'items_added', 'items_moved', 'messages_in', 'messages_out']);
  for (const key of daily) assert.ok(Object.hasOwn(shape.daily[0], key), key);
  for (const key of ['day', ...daily]) assert.ok(script.includes(`'${key}'`), `the table and mock data use ${key}`);
  // the mock sections list exactly the keys of the real ones
  for (const [section, value] of Object.entries(shape)) {
    if (typeof value !== 'object' || Array.isArray(value) || section === 'languages') continue;
    for (const key of Object.keys(value)) assert.ok(script.includes(key), `the mock ${section} has ${key}`);
  }
});

test('the page says what the spec asks: the note, the test home line, the expired link text', () => {
  assert.ok(html.includes('This page shows counts only. It never shows what people saved, where they put it, or who they are.'));
  assert.ok(html.includes('Text admin to the bot for a new link.'));
  assert.match(script, /test home/);
  assert.match(script, /not counted/);
  for (const label of ['Homes storing things', 'Real homes', 'Active in 7 days', 'People', 'Things saved', 'Photos']) assert.ok(script.includes(`'${label}'`), label);
  assert.match(script, /Show the daily numbers as a table/);
  for (const gate of ['opening', 'expired', 'ended', 'out', 'rate', 'offline']) assert.ok(html.includes(`data-gate="${gate}"`), gate);
});

// ---- every file added for the admin page ----

test('every new file holds no Arabic letters, no long dashes and not the name of the coding assistant', async () => {
  const files = ['src/core/admin.js', 'src/admin-api.js', 'public/admin.html', 'test/admin.test.mjs', 'test/admin-page.test.mjs', 'docs/ADMIN.md'];
  const assistant = ['cl', 'aude'].join('');
  for (const file of files) {
    const text = await readFile(path.join(ROOT, file), 'utf8');
    assert.equal(/[\u0600-\u06FF\u0750-\u077F\u0870-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text), false, `${file}: no Arabic`);
    assert.equal(/[\u2012\u2013\u2014\u2015]/.test(text), false, `${file}: no en dash or em dash`);
    assert.equal(text.toLowerCase().includes(assistant), false, `${file}: not the name of the coding assistant`);
  }
  for (const file of ['src/server.js', 'src/store.js', 'src/agent.js', '.env.example', 'README.md', 'docs/ARCHITECTURE.md']) {
    const text = await readFile(path.join(ROOT, file), 'utf8');
    assert.equal(/[\u2013\u2014]/.test(text), false, `${file}: no en dash or em dash`);
    assert.equal(text.toLowerCase().includes(assistant), false, `${file}: not the name of the coding assistant`);
  }
});
