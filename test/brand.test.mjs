// The brand files and the companion page's share tags. Two layers: the pure helpers and the static
// route against a temp folder (including odd files), and the real server as a child process on a free
// local port (real brand files, traversal attempts, the filled-in base URL). Nothing leaves the machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { brandFilePath, publicBaseUrl, safeBaseUrl, serveBrand } from '../src/brand.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const BRAND = path.join(ROOT, 'public', 'brand');
const CARD = '/brand/social-card-home-1200x630.png';

// ---- helpers ----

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

/** Start the real server (no keys, no model, empty data folder). */
async function startServer(t, extraEnv = {}) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-brand-'));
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
  return { port, output: () => output };
}

/** A raw request: the path is sent exactly as given (fetch would tidy ".." away), headers as given. */
function rawGet(port, rawPath, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: rawPath, method, headers }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function pageHtml(port, headers = {}) {
  const res = await rawGet(port, '/', headers);
  assert.equal(res.status, 200);
  return res.body.toString('utf8');
}

const metaContent = (html, attr, name) => new RegExp(`<meta ${attr}="${name}" content="([^"]*)">`).exec(html)?.[1];

// ---- the pure helpers ----

test('brandFilePath: only plain relative paths with an allowed extension, inside the folder', () => {
  const dir = path.join(os.tmpdir(), 'brand-dir-for-paths');
  const ok = ['logo/mark.svg', 'avatar-512.png', 'fonts/a-b.woff2', 'tokens.css', 'fonts/OFL.txt', 'LOGO/MARK.SVG'];
  for (const rel of ok) {
    const hit = brandFilePath(dir, rel);
    assert.ok(hit, rel);
    assert.ok(hit.file.startsWith(path.resolve(dir) + path.sep), `${rel} stays inside`);
  }
  assert.equal(brandFilePath(dir, 'logo/mark.svg').type, 'image/svg+xml');
  assert.equal(brandFilePath(dir, 'a.png').type, 'image/png');
  assert.equal(brandFilePath(dir, 'a.webp').type, 'image/webp');
  assert.equal(brandFilePath(dir, 'a.woff2').type, 'font/woff2');
  assert.equal(brandFilePath(dir, 'a.css').type, 'text/css; charset=utf-8');
  assert.equal(brandFilePath(dir, 'a.txt').type, 'text/plain; charset=utf-8');

  const refused = [
    '', '/', '/etc/passwd.txt', '//x.svg', 'logo/', 'logo//mark.svg',
    '..', '../a.svg', 'logo/../../a.svg', 'logo/..', './a.svg', 'logo/./a.svg', '.hidden.svg', 'logo/.hidden.png',
    '%2e%2e/a.svg', '.%2e/a.svg', '..%2fa.svg', 'a%2fb.svg', '..%5ca.svg', '%252e%252e/a.svg', 'a%20b.svg', 'a.svg%00.png',
    '..\\a.svg', 'logo\\mark.svg', 'C:/a.svg', 'C:\\a.svg', 'a.svg:stream.png', 'a.svg\0.png',
    'a.json', 'a.html', 'a.js', 'a.md', 'a.svg.bak', 'a.svgz', 'a.woff', 'a', 'logo/mark', 'a.png/', 'x'.repeat(250) + '.svg',
  ];
  for (const rel of refused) assert.equal(brandFilePath(dir, rel), null, JSON.stringify(rel));
  assert.equal(brandFilePath(dir, undefined), null);
  assert.equal(brandFilePath(dir, 42), null);
});

test('serveBrand over a temp folder: files, the odd cases, and nothing outside', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'brand-serve-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outside = path.join(path.dirname(dir), `outside-${path.basename(dir)}.svg`);
  await writeFile(outside, '<svg>secret</svg>');
  t.after(() => rm(outside, { force: true }));
  await mkdir(path.join(dir, 'sub'));
  await mkdir(path.join(dir, 'folder.svg'));
  await writeFile(path.join(dir, 'folder.svg', 'inner.txt'), 'inner');
  await writeFile(path.join(dir, 'ok.svg'), '<svg>ok</svg>');
  await writeFile(path.join(dir, 'sub', 'deep.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  await writeFile(path.join(dir, 'secret.json'), '{"key":"value"}');
  await writeFile(path.join(dir, 'notes.md'), '# notes');
  await writeFile(path.join(dir, 'noext'), 'plain');
  await writeFile(path.join(dir, '.hidden.svg'), '<svg>hidden</svg>');

  const server = http.createServer(async (req, res) => {
    const rel = new URL(req.url, 'http://x').pathname.slice('/brand/'.length);
    if (!(await serveBrand(res, dir, rel))) {
      res.writeHead(404);
      res.end('nope');
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const ok = await rawGet(port, '/brand/ok.svg');
  assert.equal(ok.status, 200);
  assert.equal(ok.body.toString(), '<svg>ok</svg>');
  assert.equal(ok.headers['content-type'], 'image/svg+xml');
  assert.equal((await rawGet(port, '/brand/sub/deep.png')).headers['content-type'], 'image/png');

  for (const p of [
    '/brand/secret.json', '/brand/notes.md', '/brand/noext', '/brand/.hidden.svg', // not served: type or dotfile
    '/brand/folder.svg', '/brand/sub', '/brand/sub/', '/brand/', // directories
    '/brand/missing.svg', '/brand/sub/missing.png',
    `/brand/..%2f${path.basename(outside)}`, `/brand/${'..%2f'.repeat(3)}${path.basename(outside)}`, // a real file one level up
    `/brand/%2e%2e/${path.basename(outside)}`,
  ]) {
    const res = await rawGet(port, p);
    assert.equal(res.status, 404, p);
    assert.equal(res.body.toString(), 'nope', p);
  }
});

test('safeBaseUrl and publicBaseUrl: plain http(s) origins only', () => {
  for (const good of ['https://example.com', 'http://localhost:3000', 'https://a-b.example.co.uk', 'http://127.0.0.1:8080', ' https://example.com/ ']) {
    assert.ok(safeBaseUrl(good), good);
  }
  assert.equal(safeBaseUrl('https://example.com///'), 'https://example.com');
  for (const bad of ['', undefined, null, 'example.com', 'ftp://example.com', 'javascript:alert(1)', 'https://example.com/path', 'https://example.com?x=1',
    'https://user@example.com', 'https://exa mple.com', 'https://example.com:99999x', 'https://[::1]:3000', 'https://example.com"><x', "https://-.example.com", 'https://']) {
    assert.equal(safeBaseUrl(bad), '', String(bad));
  }

  assert.equal(publicBaseUrl('https://set.example.com/', { host: 'other.test' }), 'https://set.example.com', 'PUBLIC_URL wins');
  assert.equal(publicBaseUrl('not a url', { host: 'other.test' }), '', 'a bad PUBLIC_URL never falls back to a header');
  assert.equal(publicBaseUrl('', { host: 'host.test:3000' }), 'http://host.test:3000');
  assert.equal(publicBaseUrl(undefined, { host: 'host.test', 'x-forwarded-proto': 'https' }), 'https://host.test');
  assert.equal(publicBaseUrl('', { host: 'host.test', 'x-forwarded-proto': 'HTTPS, http' }), 'https://host.test');
  assert.equal(publicBaseUrl('', { host: 'host.test', 'x-forwarded-proto': 'javascript' }), 'http://host.test');
  assert.equal(publicBaseUrl('', {}), '');
  assert.equal(publicBaseUrl('', { host: 'evil.test/"><script>' }), '');
});

// ---- the real server: brand files ----

test('GET /brand/... serves svg, png, woff2, css and txt with the right type and headers', async (t) => {
  const { port } = await startServer(t);
  const cases = [
    ['/brand/logo/mark.svg', 'image/svg+xml', 'logo/mark.svg'],
    ['/brand/favicon.svg', 'image/svg+xml', 'favicon.svg'],
    ['/brand/icons/search.svg', 'image/svg+xml', 'icons/search.svg'],
    ['/brand/avatar-512.png', 'image/png', 'avatar-512.png'],
    [CARD, 'image/png', 'social-card-home-1200x630.png'],
    ['/brand/social-card-1200x630.png', 'image/png', 'social-card-1200x630.png'], // links shared before still show it
    ['/brand/fonts/BricolageGrotesque-Bold-subset.woff2', 'font/woff2', 'fonts/BricolageGrotesque-Bold-subset.woff2'],
    ['/brand/tokens.css', 'text/css; charset=utf-8', 'tokens.css'],
    ['/brand/fonts/OFL-BricolageGrotesque.txt', 'text/plain; charset=utf-8', 'fonts/OFL-BricolageGrotesque.txt'],
  ];
  for (const [url, type, file] of cases) {
    const res = await rawGet(port, url);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers['content-type'], type, url);
    assert.equal(res.headers['cache-control'], 'public, max-age=86400', url);
    assert.equal(res.headers['x-content-type-options'], 'nosniff', url);
    const onDisk = await readFile(path.join(BRAND, file));
    assert.ok(res.body.equals(onDisk), `${url} is the file on disk`);
    assert.equal(Number(res.headers['content-length']), onDisk.length, url);
    if (type === 'image/svg+xml') assert.equal(res.headers['content-security-policy'], "default-src 'none'; style-src 'unsafe-inline'", url);
    else assert.equal(res.headers['content-security-policy'], undefined, `${url} has no CSP header`);
  }
  const png = (await rawGet(port, CARD)).body;
  assert.deepEqual([...png.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47], 'a real PNG');
  assert.equal((await rawGet(port, '/brand/fonts/BricolageGrotesque-Bold-subset.woff2')).body.subarray(0, 4).toString(), 'wOF2');
});

test('every file in public/brand is reachable, and none has a type the route refuses', async (t) => {
  const { port } = await startServer(t);
  const files = (await readdir(BRAND, { recursive: true, withFileTypes: true })).filter((e) => e.isFile());
  assert.ok(files.length >= 25, `found ${files.length} brand files`);
  for (const e of files) {
    const abs = path.join(e.parentPath ?? e.path, e.name);
    const rel = path.relative(BRAND, abs).split(path.sep).join('/');
    const res = await rawGet(port, `/brand/${rel}`);
    assert.equal(res.status, 200, rel);
    assert.ok(res.body.equals(await readFile(abs)), rel);
  }
});

test('GET /brand/... answers 404 for traversal in every form, directories, odd types and missing files', async (t) => {
  const { port } = await startServer(t);
  const pkg = await readFile(path.join(ROOT, 'package.json'), 'utf8');
  const variants = [
    '/brand/../package.json',
    '/brand/../src/server.js',
    '/brand/logo/../../package.json',
    '/brand/%2e%2e/package.json',
    '/brand/%2E%2E/src/server.js',
    '/brand/.%2e/package.json',
    '/brand/%2e%2e%2f%2e%2e%2fpackage.json',
    '/brand/..%2fpackage.json',
    '/brand/..%2Fsrc%2Fserver.js',
    '/brand/logo%2f..%2f..%2fpackage.json',
    '/brand/..%5cpackage.json',
    '/brand/..%5Csrc%5Cserver.js',
    '/brand/..\\package.json',
    '/brand/logo/..\\..\\package.json',
    '/brand/%252e%252e/package.json',
    '/brand/..%252fpackage.json',
    '/brand//package.json',
    '/brand///etc/passwd',
    '/brand/%2fetc%2fpasswd',
    '/brand/C:/Windows/win.ini',
    '/brand/C%3A%5CWindows%5Cwin.ini',
    '/brand/logo/mark.svg%00.png',
    '/brand/logo/mark.svg%00',
    '/brand/..%00/package.json',
    '/brand/%00',
    '/brand/.hidden.svg',
    '/brand/logo/.mark.svg',
    // directories, with and without the trailing slash
    '/brand/', '/brand/logo', '/brand/logo/', '/brand/icons/', '/brand/fonts', '/brand/christmas/',
    // a type the route does not serve, and files that do not exist
    '/brand/logo/mark.svg.bak', '/brand/logo/mark.json', '/brand/tokens.css.map', '/brand/fonts/BricolageGrotesque-Bold-subset.woff', '/brand/missing.svg', '/brand/logo/missing.png',
  ];
  for (const p of variants) {
    const res = await rawGet(port, p);
    assert.equal(res.status, 404, p);
    assert.deepEqual(JSON.parse(res.body.toString()), { error: 'not found' }, p);
    assert.ok(!res.body.toString().includes('wheres-it-imessage') && !res.body.toString().includes('createServer'), `${p} leaks nothing`);
  }
  assert.ok(pkg.includes('wheres-it-imessage'), 'the test file it must not leak exists');

  // only GET is routed, and /brand itself (no slash) is not a file route
  assert.equal((await rawGet(port, '/brand/logo/mark.svg', {}, 'POST')).status, 404);
  assert.equal((await rawGet(port, '/brand')).status, 404);
  assert.equal((await rawGet(port, '/brandx/logo/mark.svg')).status, 404);
});

// ---- the real server: the page ----

test('a link to the home map has the share picture with a full address too', async (t) => {
  const { port } = await startServer(t, { LINQ_NUMBER: '+14155550100' });
  const html = await (await fetch(`http://127.0.0.1:${port}/map?demo=1`)).text();
  assert.equal(metaContent(html, 'property', 'og:image'), `http://127.0.0.1:${port}${CARD}`);
  assert.match(metaContent(html, 'property', 'og:title'), /Where'd We Put It\?/);
  assert.equal(metaContent(html, 'name', 'twitter:card'), 'summary_large_image');
  assert.doesNotMatch(html, /\{\{[A-Z_]+\}\}/, 'every placeholder is filled in');
});

test('the page has the favicon, apple-touch-icon, theme colours, Open Graph and Twitter tags, and the logo with alt text', async (t) => {
  const { port } = await startServer(t, { LINQ_NUMBER: '+14155550100' });
  const html = await pageHtml(port, { host: `127.0.0.1:${port}` });
  assert.ok(html.includes('<link rel="icon" href="/brand/favicon.svg" type="image/svg+xml">'));
  assert.ok(html.includes('<link rel="apple-touch-icon" href="/brand/avatar-512.png">'));
  assert.match(html, /<meta name="theme-color" content="#F5F2EA" media="\(prefers-color-scheme: light\)">/);
  assert.match(html, /<meta name="theme-color" content="#0F1A1F" media="\(prefers-color-scheme: dark\)">/);
  assert.match(html, /<meta name="color-scheme" content="light dark">/);
  assert.equal(metaContent(html, 'property', 'og:type'), 'website');
  assert.match(metaContent(html, 'property', 'og:title'), /Where'd We Put It\?/);
  assert.match(metaContent(html, 'property', 'og:description'), /Text a photo of a box/);
  assert.equal(metaContent(html, 'property', 'og:image'), `http://127.0.0.1:${port}${CARD}`);
  assert.equal(metaContent(html, 'property', 'og:image:width'), '1200');
  assert.equal(metaContent(html, 'property', 'og:image:height'), '630');
  assert.ok(metaContent(html, 'property', 'og:image:alt'));
  assert.equal(metaContent(html, 'property', 'og:url'), `http://127.0.0.1:${port}/`);
  assert.equal(metaContent(html, 'name', 'twitter:card'), 'summary_large_image');
  assert.equal(metaContent(html, 'name', 'twitter:image'), `http://127.0.0.1:${port}${CARD}`);
  assert.ok(metaContent(html, 'name', 'twitter:image:alt'));

  // the header logo: light lockup, dark lockup for dark mode, a real alt text
  assert.match(html, /<source media="\(prefers-color-scheme: dark\)" srcset="\/brand\/logo\/lockup-horizontal-dark\.svg">/);
  assert.match(html, /<img src="\/brand\/logo\/lockup-horizontal\.svg" alt="Where'd We Put It\?" width="165" height="38">/);
  assert.ok(!html.includes('{{'), 'no placeholder is left over');
  assert.ok(!html.includes('og:url" content="/'), 'og:url is never relative');
});

test('every /brand/ address the page uses is served, and the page needs nothing else from outside', async (t) => {
  const { port } = await startServer(t);
  const html = await pageHtml(port);
  const used = new Set(html.match(/\/brand\/[A-Za-z0-9._/-]+\.(?:svg|png|woff2|css|txt)/g));
  assert.ok(used.size >= 9, `the page uses ${used.size} brand files`);
  for (const u of used) assert.equal((await rawGet(port, u)).status, 200, u);
  for (const icon of ['home', 'photo', 'search']) assert.ok(used.has(`/brand/icons/${icon}.svg`), `the ${icon} icon is used`);
  assert.ok(!/christmas/i.test(html.replace(/Christmas lights/g, '')), 'no Christmas mode asset on the page yet');
});

test('{{BASE_URL}} comes from PUBLIC_URL when it is set, whatever the Host header says', async (t) => {
  const { port } = await startServer(t, { PUBLIC_URL: 'https://wheredwe.example.com/' });
  for (const headers of [{}, { host: 'other.test' }, { host: 'other.test', 'x-forwarded-proto': 'http' }]) {
    const html = await pageHtml(port, headers);
    assert.equal(metaContent(html, 'property', 'og:image'), `https://wheredwe.example.com${CARD}`);
    assert.equal(metaContent(html, 'name', 'twitter:image'), `https://wheredwe.example.com${CARD}`);
    assert.equal(metaContent(html, 'property', 'og:url'), 'https://wheredwe.example.com/');
    assert.ok(!html.includes('other.test'));
  }
});

test('{{BASE_URL}} comes from x-forwarded-proto and the Host header when PUBLIC_URL is empty', async (t) => {
  const { port } = await startServer(t);
  let html = await pageHtml(port, { host: 'tag.example.org:8443' });
  assert.equal(metaContent(html, 'property', 'og:image'), `http://tag.example.org:8443${CARD}`);
  assert.equal(metaContent(html, 'property', 'og:url'), 'http://tag.example.org:8443/');

  html = await pageHtml(port, { host: 'tag.example.org', 'x-forwarded-proto': 'https' });
  assert.equal(metaContent(html, 'property', 'og:image'), `https://tag.example.org${CARD}`);
  assert.equal(metaContent(html, 'property', 'og:url'), 'https://tag.example.org/');

  html = await pageHtml(port, { host: 'tag.example.org', 'x-forwarded-proto': 'https, http' });
  assert.equal(metaContent(html, 'property', 'og:url'), 'https://tag.example.org/', 'the first forwarded value counts');

  html = await pageHtml(port, { host: 'tag.example.org', 'x-forwarded-proto': 'javascript' });
  assert.equal(metaContent(html, 'property', 'og:url'), 'http://tag.example.org/', 'an odd scheme becomes http');
});

test('a bad Host header is not reflected: relative image path, no og:url', async (t) => {
  const { port } = await startServer(t);
  const bad = [
    'evil.test/"><script>alert(1)</script>',
    'evil.test"onload="x',
    'a b.test',
    'user@evil.test',
    'evil.test:80:90',
    'evil.test:port',
    '[::1]:3000',
    'evil.test/path',
    '-evil.test',
    '<evil>',
  ];
  for (const host of bad) {
    const html = await pageHtml(port, { host });
    assert.equal(metaContent(html, 'property', 'og:image'), CARD, host);
    assert.equal(metaContent(html, 'name', 'twitter:image'), CARD, host);
    assert.ok(!html.includes('og:url'), `no og:url for ${host}`);
    assert.ok(!html.includes('evil') && !html.includes('alert(1)'), `${host} is not in the page`);
    assert.ok(!html.includes('{{'), host);
  }
});

test('a bad PUBLIC_URL gives relative paths (no header fallback), one warning without the value, and the page still works', async (t) => {
  const { port, output } = await startServer(t, { PUBLIC_URL: 'javascript:alert(1)//' });
  const html = await pageHtml(port, { host: 'tag.example.org' });
  assert.equal(metaContent(html, 'property', 'og:image'), CARD);
  assert.ok(!html.includes('og:url') && !html.includes('tag.example.org') && !html.includes('javascript:'));
  assert.match(output(), /\[config\] PUBLIC_URL is not a plain http\(s\) address/);
  assert.ok(!output().includes('alert(1)'), 'the value is not logged');

  const withPath = await startServer(t, { PUBLIC_URL: 'https://example.com/app' });
  assert.equal(metaContent(await pageHtml(withPath.port), 'property', 'og:image'), CARD, 'a path is not accepted');
});

// ---- the page tokens, the docs and the rules ----

test('the page uses the same colour, font and type tokens as public/brand/tokens.css (light and dark)', async () => {
  const css = await readFile(path.join(BRAND, 'tokens.css'), 'utf8');
  const html = await readFile(path.join(ROOT, 'public', 'index.html'), 'utf8');
  const vars = (block) => Object.fromEntries([...block.matchAll(/--([a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim().replace(/\s+/g, ' ')]));
  const light = (src) => vars(/:root\s*\{([^}]*)\}/.exec(src)[1]);
  const dark = (src) => vars(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root[^{]*\{([^}]*)\}/.exec(src)[1]);

  const compare = (fromTokens, fromPage, mustHave) => {
    for (const name of mustHave) {
      assert.ok(name in fromPage, `the page defines --${name}`);
      assert.equal(fromPage[name], fromTokens[name], `--${name}`);
    }
  };
  const colours = ['paper', 'surface', 'ink', 'ink-soft', 'line', 'tag', 'tag-soft', 'tag-edge', 'on-tag', 'spruce', 'question-bg', 'question-ink'];
  const fonts = ['font-display', 'font-body', 'font-label'];
  const scale = ['display', 'h1', 'h2', 'h3', 'lead', 'body', 'small', 'label'].flatMap((n) => [`text-${n}`, `lh-${n}`]);
  compare(light(css), light(html), [...colours, ...fonts, ...scale]);
  compare(dark(css), dark(html), ['paper', 'surface', 'ink', 'ink-soft', 'line', 'tag-soft', 'tag-edge', 'spruce', 'question-bg', 'question-ink']);
  assert.match(html, /font-family: "Bricolage Grotesque"[^}]*font-display: swap/, 'the display font swaps in');
  assert.ok(/h1, h2 \{[^}]*font-family: var\(--font-display\)/.test(html), 'the display font is for headlines');
  assert.ok(!/body \{[^}]*--font-display/.test(html));
});

test('.env.example, README and the architecture notes mention PUBLIC_URL and /brand/, and no new file breaks the text rules', async () => {
  const read = (...p) => readFile(path.join(ROOT, ...p), 'utf8');
  assert.match(await read('.env.example'), /^PUBLIC_URL=\r?$/m);
  const readme = await read('README.md');
  assert.ok(readme.includes('public/brand/logo/lockup-horizontal.svg'));
  assert.match(readme, /`GET \/brand\/\*`/);
  const arch = await read('docs', 'ARCHITECTURE.md');
  assert.match(arch, /\/brand\//);
  assert.match(arch, /PUBLIC_URL/);

  const word = new RegExp(['cl', 'aude'].join(''), 'i');
  for (const file of [['src', 'brand.js'], ['src', 'server.js'], ['.env.example'], ['README.md'], ['docs', 'ARCHITECTURE.md'], ['test', 'brand.test.mjs']]) {
    const text = await read(...file);
    assert.ok(!/[\u2013\u2014]/.test(text), `${file.join('/')} has no em or en dash`);
    assert.ok(!word.test(text), `${file.join('/')} has no brand word`);
  }
  assert.ok((await stat(path.join(BRAND, 'christmas'))).isDirectory(), 'the Christmas files are kept for later');
});
