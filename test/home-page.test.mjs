// The owner's dashboard page, public/home.html, served at GET /home. Two layers: the real server as a
// child process on a free local port (no keys, so nothing can leave the machine), and the file itself:
// one self-contained page with nothing from another host, no raw HTML built from data, and the three
// modes (normal, demo, mock). What the page does in a browser is not tested here.
// Words and characters the page must not hold are built from pieces or \u escapes, so this file does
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

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const PAGE = path.join(ROOT, 'public', 'home.html');
const MAX_BYTES = 100_000;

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

/** Start the real server with an empty setup. `demo` is the value of DEMO_API (undefined leaves it unset). */
async function startServer(t, demo) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-page-'));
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
  if (demo !== undefined) env.DEMO_API = demo;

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

// ---- the route ----

test('GET /home serves the dashboard page: 200, HTML, never cached, no referrer, the file as it is', async (t) => {
  const base = await startServer(t);
  for (const address of ['/home', '/home?demo=1', '/home?mock=1']) {
    const res = await fetch(`${base}${address}`);
    assert.equal(res.status, 200, address);
    assert.equal(res.headers.get('content-type'), 'text/html; charset=utf-8', address);
    assert.equal(res.headers.get('cache-control'), 'no-store', address);
    assert.equal(res.headers.get('referrer-policy'), 'no-referrer', address);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', address);
    assert.equal(res.headers.get('set-cookie'), null, address);
    assert.equal(await res.text(), html, `${address} is the file, with nothing filled in`);
  }
  assert.equal((await fetch(`${base}/home`, { method: 'POST' })).status, 404, 'only GET');
  assert.equal((await fetch(`${base}/home/`)).status, 404);
  assert.equal((await fetch(`${base}/home.html`)).status, 404);
});

test('the page works with what the server offers it: the API answers JSON, the demo twin needs DEMO_API=1', async (t) => {
  const off = await startServer(t);
  const closed = await fetch(`${off}/api/home`);
  assert.equal(closed.status, 401, 'no session: the page shows its expired-link screen');
  assert.deepEqual(await closed.json(), { error: 'unauthorized' });
  const gone = await fetch(`${off}/api/demo/home`, { headers: { 'X-Demo-Session': 's0123456789abcdef01234567' } });
  assert.equal(gone.status, 404);
  assert.deepEqual(await gone.json(), { error: 'not found' }, 'the answer the page reads as "the sample home is switched off"');

  const on = await startServer(t, '1');
  // the session id the page makes: "s" and 24 hex characters, in the X-Demo-Session header
  const demo = await fetch(`${on}/api/demo/home`, { headers: { 'X-Demo-Session': 's0123456789abcdef01234567' } });
  assert.equal(demo.status, 200);
  const body = await demo.json();
  assert.deepEqual(Object.keys(body).sort(), ['export_ready', 'home', 'house_ready', 'invites', 'items', 'languages', 'me', 'members', 'requests']);
  // the font the page asks for in normal and demo mode
  const font = await fetch(`${on}/brand/fonts/BricolageGrotesque-Bold-subset.woff2`);
  assert.equal(font.status, 200);
  assert.equal(font.headers.get('content-type'), 'font/woff2');
});

// ---- the file ----

test('home.html is one self-contained page of a sensible size', () => {
  const bytes = Buffer.byteLength(html);
  assert.ok(bytes > 10_000, `only ${bytes} bytes: is the page there?`);
  assert.ok(bytes < MAX_BYTES, `${bytes} bytes, the limit is ${MAX_BYTES}`);
  assert.match(html, /^<!DOCTYPE html>\r?\n<html lang="en">/);
  assert.match(html, /<meta charset="utf-8">/);
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1/);
  assert.equal(html.includes('\uFEFF'), false, 'no byte order mark');
  // everything is inline: one style block, one script block, no file of its own to fetch
  assert.equal((html.match(/<style[\s>]/g) ?? []).length, 1);
  assert.equal((html.match(/<script[\s>]/g) ?? []).length, 1);
  assert.equal(/<script[^>]*\ssrc=/i.test(html), false, 'no script file');
  assert.equal(/<link[^>]*rel="stylesheet"/i.test(html), false, 'no style sheet file');
  assert.equal(/@import/i.test(html), false);
  assert.equal(/<(?:iframe|object|embed|base)[\s>]/i.test(html), false);
  assert.equal(/\{\{[A-Z_]+\}\}/.test(html), false, 'no placeholder: the server sends the file as it is');
});

test('home.html holds no address of another host', () => {
  assert.equal(/https?:/i.test(html), false, 'no http: or https: anywhere, not even a namespace');
  assert.equal(/(?:src|href|action|srcset|poster)\s*=\s*["']?\s*\/\//i.test(html), false, 'no //host address in an attribute');
  assert.equal(/url\(\s*["']?\s*\/\//i.test(html), false, 'no //host address in CSS');
  assert.equal(/\b(?:wss?|ftp):\/\//i.test(html), false);
  // what it does point at: its own server only
  const attrs = [...html.matchAll(/\s(?:src|href|action)="([^"]*)"/g)].map((m) => m[1]);
  assert.ok(attrs.length > 0);
  for (const value of attrs) assert.match(value, /^(?:#[\w-]+|\/|\/map|\/labels#my-boxes|\/move|\/brand\/favicon\.svg|\/brand\/avatar-512\.png)$/, `attribute value ${value}`);
  const cssUrls = [...html.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1]);
  assert.deepEqual(cssUrls, ['/brand/fonts/BricolageGrotesque-Bold-subset.woff2'], 'the only file it loads: our own headline font');
  const policy = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(html)?.[1] ?? '';
  assert.match(policy, /default-src 'none'/);
  assert.match(policy, /connect-src 'self'/);
  assert.match(policy, /form-action 'none'/);
  assert.match(policy, /base-uri 'none'/);
  assert.equal(/\*|https?:/.test(policy), false, 'the policy names no other host');
});

test('home.html has no Arabic letters, no long dashes and none of the words that must stay out', () => {
  // Arabic, its supplements and extensions, and both presentation form blocks
  assert.equal(/[\u0600-\u06FF\u0750-\u077F\u0870-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(html), false, 'no Arabic characters');
  assert.equal(/[\u2012\u2013\u2014\u2015]/.test(html), false, 'no en dash or em dash (use a comma, a colon or a hyphen)');
  assert.equal(/&(?:ndash|mdash|#8211|#8212|#x2013|#x2014);/i.test(html), false, 'not as an entity either');
  const assistant = ['cl', 'aude'].join('');
  assert.equal(html.toLowerCase().includes(assistant), false, 'the name of the coding assistant is not in the page');
  const otherCode = ['PINE', '74'];
  assert.equal(new RegExp(otherCode.join('[\\s-]?'), 'i').test(html), false, 'the page uses no home code but its mock one');
  assert.match(html, /invite_code: 'MAPLE-42'/, 'the mock home code');
  assert.equal(/lang="(?!en")/.test(html), false, 'the interface is English');
});

test('home.html never builds HTML from data: text goes in as text', () => {
  for (const risky of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'DOMParser', 'createContextualFragment', 'srcdoc', 'eval(', 'new Function', 'javascript:']) {
    assert.equal(html.includes(risky), false, risky);
  }
  assert.equal(/\son[a-z]+\s*=\s*["']/i.test(html.replace(script, '')), false, 'no inline event handler in the markup');
  // names, places and descriptions can be in any script
  assert.ok((script.match(/dir: 'auto'/g) ?? []).length >= 3, 'user text gets dir="auto"');
  assert.ok(script.includes("h('bdi'"), 'inline user text is isolated');
});

test('the inline script is valid JavaScript and talks to the API the way the contract says', () => {
  assert.ok(script.length > 5000);
  assert.doesNotThrow(() => new vm.Script(script, { filename: 'home.html' }));

  // normal mode: the token comes out of the fragment, the address is cleaned first, the exchange is a POST
  assert.match(script, /#t=\(/, 'reads #t=<token>');
  assert.ok(script.indexOf('history.replaceState(') > 0 && script.indexOf('history.replaceState(') < script.indexOf('fetch('), 'the token leaves the address bar before any request');
  assert.match(script, /call\('POST', '\/session', \{ token: t \}\)/);
  assert.match(script, /headers\['Content-Type'\] = 'application\/json'/, 'state-changing calls are JSON (the server answers 415 otherwise)');
  assert.equal(/document\.cookie/.test(script), false, 'the session cookie is HttpOnly: the page never touches cookies');
  assert.equal(/(?:local|session)Storage\.setItem\([^)]*token/i.test(script), false, 'the token is never stored');
  assert.equal((script.match(/\bfetch\(/g) ?? []).length, 1, 'one fetch call: everything goes through the api object');
  for (const route of ["'/logout'", "'/invites'", "'/invites/'", "'/requests/'", "'/approve'", "'/deny'", "'/members/'", "'/items/'", "'/photos/'", "'/reset'"]) {
    assert.ok(script.includes(route), `route ${route}`);
  }
  assert.match(script, /preferred_lang: lang/);

  // demo mode: the web tester's session, the same way the companion page makes it
  assert.match(script, /'\/api\/demo\/home'/);
  assert.match(script, /headers\['X-Demo-Session'\] = demoSession/);
  assert.match(script, /localStorage\.getItem\('wwpi_session'\)/);
  assert.match(script, /\^\[A-Za-z0-9_-\]\{8,40\}\$/, 'the session id pattern of src/demo.js');

  // mock mode: its own data, also when the file is opened from disk
  assert.match(script, /qs\.get\('mock'\) === '1' \|\| location\.protocol === 'file:'/);
  assert.match(script, /MODE === 'mock' \? mockApi\(\)/);
});

test('the demo session id the page makes is one the server accepts, and the same as the companion page', async () => {
  const { SESSION_RE } = await import('../src/demo.js');
  const maker = /const fresh = \(\) => ('s' \+ Array\.from\(crypto\.getRandomValues\(new Uint8Array\(12\)\), \(x\) => x\.toString\(16\)\.padStart\(2, '0'\)\)\.join\(''\));/.exec(script)?.[1];
  assert.ok(maker, 'the page makes "s" and 24 hex characters');
  const made = vm.runInNewContext(maker, { crypto: globalThis.crypto, Uint8Array, Array });
  assert.match(made, /^s[0-9a-f]{24}$/);
  assert.match(made, SESSION_RE);
  const index = await readFile(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.ok(index.includes(maker), 'the companion page makes its id the same way');
  assert.ok(index.includes("localStorage.getItem('wwpi_session')"), 'and keeps it under the same key');
});

test('the page shows the brand colours of the companion page, light and dark', async () => {
  const tokens = await readFile(path.join(ROOT, 'public', 'brand', 'tokens.css'), 'utf8');
  const style = /<style>([\s\S]*?)<\/style>/.exec(html)[1];
  const light = /:root \{([\s\S]*?)\n\}/.exec(tokens)[1];
  for (const name of ['paper', 'surface', 'ink', 'ink-soft', 'line', 'tag', 'tag-soft', 'tag-edge', 'on-tag', 'spruce', 'question-bg', 'question-ink']) {
    const value = new RegExp(`--${name}: (#[0-9A-F]{6});`).exec(light)?.[1];
    assert.ok(value, `tokens.css has --${name}`);
    assert.ok(style.includes(`--${name}: ${value};`), `--${name} is ${value}`);
  }
  for (const dark of ['--paper: #0F1A1F;', '--surface: #18272E;', '--ink: #F2EEE3;', '--ink-soft: #A8B5B9;', '--line: #2C3D45;', '--spruce: #86D0C6;']) {
    assert.ok(style.includes(dark), dark);
  }
  assert.match(style, /@media \(prefers-color-scheme: dark\)/);
  assert.match(style, /@media \(prefers-reduced-motion: no-preference\)/);
  assert.match(style, /:focus-visible \{ outline: 3px solid var\(--spruce\)/);
});
