// The Luxor renderer (src/luxor.js) against a fake client: no network, no key.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  CHROME_DEB_URL,
  chromePrintScript,
  chromeVersionFrom,
  createLuxorRenderer,
  createSdkClient,
  INSTALL_SCRIPT,
  isLuxorKey,
  JOB_DIR,
  LuxorError,
  luxorConfigured,
  SANDBOX_RESOURCES,
  SHRINK_PHOTOS_SCRIPT,
} from '../src/luxor.js';
import { CHROME_VERSION, deferred, fakeLuxor, fakePdf, manualClock } from './luxor-fake.mjs';

const HTML = '<!DOCTYPE html><html><body><p>SECRET-MARKER-DOCUMENT</p></body></html>';
const SNAPSHOT_ENV = { LUXOR_SNAPSHOT_ID: 'snap_test_1' };
const photo = (n = 1) => ({ path: `photos/p00${n}.jpg`, data: new Uint8Array([0xff, 0xd8, 0xff, n]) });
const quiet = () => {
  const lines = [];
  return { lines, log: (l) => lines.push(l) };
};

function renderer(client, extra = {}) {
  const { lines, log } = quiet();
  return { r: createLuxorRenderer({ client, env: SNAPSHOT_ENV, log, ...extra }), lines };
}

test('a render from a snapshot: one session, the Chrome command, the files in the job folder, the PDF bytes and the real proof', async () => {
  const client = fakeLuxor();
  const { r, lines } = renderer(client);
  let seen = null;
  const out = await r.renderPdf({
    html: (proof) => {
      seen = proof;
      return HTML;
    },
    files: [photo(1), photo(2)],
  });

  // the PDF is what the sandbox produced, byte for byte
  assert.deepEqual([...out.pdf], [...fakePdf()]);
  assert.equal(out.proof.sessionId, 'sbx_test_1');
  assert.equal(out.proof.chromeVersion, CHROME_VERSION);
  assert.equal(typeof out.proof.ms, 'number');
  assert.equal(out.proof.fromSnapshot, true);
  assert.deepEqual(seen, { sessionId: 'sbx_test_1', chromeVersion: CHROME_VERSION, readyMs: seen.readyMs }, 'the document is built from the proof the VM reported');

  // the session starts from the snapshot, with a name and a hard time limit, and no install happens
  assert.equal(client.created.length, 1);
  const options = client.created[0];
  assert.equal(options.snapshotId, 'snap_test_1');
  assert.equal(options.cpuCores, undefined, 'a snapshot keeps its own size');
  assert.match(options.name, /^home-list-[0-9a-f]{8}$/);
  assert.ok(options.maxDurationMs > 120_000, 'the VM ends by itself even when it cannot be closed');
  assert.equal(client.exec.some((e) => e.script === INSTALL_SCRIPT), false, 'Chrome is already in the snapshot');

  // every command is bash -lc <script>
  for (const e of client.exec) {
    assert.equal(e.command, 'bash');
    assert.equal(e.args[0], '-lc');
    assert.ok(e.timeoutMs > 0);
  }
  const scripts = client.exec.map((e) => e.script);
  assert.equal(scripts[0], 'google-chrome --version');
  assert.match(scripts[1], new RegExp(`^mkdir -p ${JOB_DIR} ${JOB_DIR}/photos$`));
  const print = scripts.at(-1);
  assert.match(print, /--headless=new/);
  assert.match(print, /--print-to-pdf=\/home\/tenki\/job\/out\.pdf/);
  assert.match(print, /file:\/\/\/home\/tenki\/job\/list\.html/);
  assert.match(print, /--host-resolver-rules="MAP \* ~NOTFOUND"/, 'the page cannot reach any host');
  assert.equal(scripts.some((s) => s === SHRINK_PHOTOS_SCRIPT), false, 'no shrinking unless asked');

  // the document and the photos went into /home/tenki/job, the PDF was read from there, the VM was closed
  const written = client.writes.map((w) => w.path).sort();
  assert.deepEqual(written, [`${JOB_DIR}/list.html`, `${JOB_DIR}/photos/p001.jpg`, `${JOB_DIR}/photos/p002.jpg`]);
  assert.equal(client.writes.find((w) => w.path.endsWith('list.html')).data, HTML);
  assert.deepEqual(client.reads.map((x) => x.path), [`${JOB_DIR}/out.pdf`]);
  assert.deepEqual(client.closed, ['sbx_test_1']);
  assert.deepEqual(r.load(), { active: 0, waiting: 0 });

  // the one log line holds ids and numbers, never the document, a photo or a key
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[luxor\] render ok session=sbx_test_1 chrome=131\.0\.6778\.85 /);
  assert.doesNotMatch(lines.join('\n'), /SECRET-MARKER/);
});

test('without a snapshot the base image is used at full size and Chrome is installed first', async () => {
  const client = fakeLuxor();
  const { r } = renderer(client, { env: {} });
  const out = await r.renderPdf({ html: HTML });
  assert.equal(out.proof.fromSnapshot, false);
  const options = client.created[0];
  assert.equal(options.snapshotId, undefined);
  assert.equal(options.cpuCores, SANDBOX_RESOURCES.cpuCores);
  assert.equal(options.memoryMb, SANDBOX_RESOURCES.memoryMb);
  assert.equal(options.diskSizeGb, SANDBOX_RESOURCES.diskSizeGb);
  assert.equal(client.exec[0].script, INSTALL_SCRIPT);
  assert.match(INSTALL_SCRIPT, /install \/tmp\/chrome\.deb/);
  assert.match(INSTALL_SCRIPT, /Acquire::Retries/, "the mirror can refuse a download now and then");
  assert.ok(INSTALL_SCRIPT.includes(CHROME_DEB_URL));
  assert.match(INSTALL_SCRIPT, /fonts-noto-core/, 'Arabic needs a font');
  assert.match(INSTALL_SCRIPT, /google-chrome --version/);
  assert.ok(client.exec[0].timeoutMs > client.exec[1].timeoutMs, 'the install gets the long time');
  assert.deepEqual(client.closed, ['sbx_test_1']);
});

test('the snapshot id is read when a job starts, and an explicit one wins', async () => {
  const env = {};
  const client = fakeLuxor();
  const { r } = renderer(client, { env });
  await r.renderPdf({ html: HTML });
  env.LUXOR_SNAPSHOT_ID = 'snap_late';
  await r.renderPdf({ html: HTML });
  assert.equal(client.created[0].snapshotId, undefined);
  assert.equal(client.created[1].snapshotId, 'snap_late');
  const client2 = fakeLuxor();
  await renderer(client2, { snapshotId: 'snap_given' }).r.renderPdf({ html: HTML });
  assert.equal(client2.created[0].snapshotId, 'snap_given');
});

test('photos are shrunk in the sandbox only when asked and only when there are photos', async () => {
  const withPhotos = fakeLuxor();
  await renderer(withPhotos).r.renderPdf({ html: HTML, files: [photo()], optimizeImages: true });
  const scripts = withPhotos.exec.map((e) => e.script);
  assert.ok(scripts.indexOf(SHRINK_PHOTOS_SCRIPT) > scripts.findIndex((s) => s.startsWith('mkdir')), 'after the files are written');
  assert.ok(scripts.indexOf(SHRINK_PHOTOS_SCRIPT) < scripts.findIndex((s) => s.includes('--print-to-pdf')), 'before Chrome');
  assert.match(SHRINK_PHOTOS_SCRIPT, /convert /);
  assert.match(SHRINK_PHOTOS_SCRIPT, /1000x1000>/);

  const none = fakeLuxor();
  await renderer(none).r.renderPdf({ html: HTML, files: [], optimizeImages: true });
  assert.equal(none.exec.some((e) => e.script === SHRINK_PHOTOS_SCRIPT), false);
});

test('chromePrintScript: a hard time limit, a throwaway profile, a clear error when Chrome is missing', () => {
  const script = chromePrintScript({ dir: '/x/job', limitSec: 33 });
  assert.match(script, /timeout 33 "\$CHROME"/);
  assert.match(script, /--user-data-dir=\/x\/job\/profile/);
  assert.match(script, /--no-pdf-header-footer/);
  assert.match(script, /test -s \/x\/job\/out\.pdf/);
  assert.match(script, /Chrome is not installed in this sandbox/);
  assert.equal(chromeVersionFrom('Google Chrome 131.0.6778.85 \n'), '131.0.6778.85');
  assert.equal(chromeVersionFrom('noise\nGoogle Chrome 131.0.6778.85'), '131.0.6778.85');
  assert.equal(chromeVersionFrom(''), 'unknown');
});

test('the session is closed when a command fails, and the error says where', async () => {
  const client = fakeLuxor({
    onExec: (script) => (script.includes('--print-to-pdf') ? { status: 'FAILED', exitCode: 2, stderr: new TextEncoder().encode('chrome crashed') } : undefined),
  });
  const { r, lines } = renderer(client);
  await assert.rejects(r.renderPdf({ html: HTML }), (err) => {
    assert.ok(err instanceof LuxorError);
    assert.equal(err.code, 'RENDER_FAILED');
    assert.equal(err.step, 'print');
    assert.match(err.message, /exit 2/);
    return true;
  });
  assert.deepEqual(client.closed, ['sbx_test_1']);
  assert.deepEqual(r.load(), { active: 0, waiting: 0 });
  assert.match(lines.at(-1), /^\[luxor\] render failed code=RENDER_FAILED step=print err=LuxorError$/);
  assert.doesNotMatch(lines.join('\n'), /SECRET-MARKER|chrome crashed/, 'no document text and no command output in the log');
});

test('a command that ran out of time in the sandbox is a TIMEOUT, and the session is closed', async () => {
  const client = fakeLuxor({ onExec: (script) => (script.includes('--print-to-pdf') ? { status: 'TIMED_OUT', exitCode: 124 } : undefined) });
  const { r } = renderer(client);
  await assert.rejects(r.renderPdf({ html: HTML }), { code: 'TIMEOUT', step: 'print' });
  assert.deepEqual(client.closed, ['sbx_test_1']);
});

test('the job deadline is checked between steps: late is a TIMEOUT and the session is closed', async () => {
  const clock = manualClock();
  const client = fakeLuxor({
    onExec: (script) => {
      if (script === 'google-chrome --version') clock.t += 200_000; // a very slow VM
      return undefined;
    },
  });
  const { r } = renderer(client, { now: clock.now });
  await assert.rejects(r.renderPdf({ html: HTML, timeoutMs: 100_000 }), { code: 'TIMEOUT' });
  assert.deepEqual(client.closed, ['sbx_test_1']);
  assert.equal(client.writes.length, 0, 'nothing more is sent once the time is up');
});

test('an SDK error that is a timeout becomes TIMEOUT, an auth error NOT_CONFIGURED, anything else RENDER_FAILED; each one closes the session', async () => {
  const cases = [
    [Object.assign(new Error('x'), { name: 'CommandTimeoutError' }), 'TIMEOUT'],
    [Object.assign(new Error('x'), { name: 'InvalidAuthTokenError' }), 'NOT_CONFIGURED'],
    [new Error('boom'), 'RENDER_FAILED'],
  ];
  for (const [error, code] of cases) {
    const client = fakeLuxor({ writeError: error });
    await assert.rejects(renderer(client).r.renderPdf({ html: HTML }), { code });
    assert.deepEqual(client.closed, ['sbx_test_1'], code);
  }
});

test('when creating the sandbox fails there is nothing to close, and the error is typed', async () => {
  const client = fakeLuxor({ failCreate: Object.assign(new Error('quota'), { name: 'QuotaExceededError' }) });
  const { r } = renderer(client);
  await assert.rejects(r.renderPdf({ html: HTML }), { code: 'RENDER_FAILED', step: 'create' });
  assert.deepEqual(client.closed, []);
  assert.deepEqual(r.load(), { active: 0, waiting: 0 }, 'the place is free again');
});

test('a reading that is not a PDF is a failure, never a file', async () => {
  for (const readBack of [new TextEncoder().encode('<html>not a pdf, but long enough to pass the size check</html>'.repeat(5)), new Uint8Array(10)]) {
    const client = fakeLuxor({ readBack });
    await assert.rejects(renderer(client).r.renderPdf({ html: HTML }), { code: 'RENDER_FAILED', step: 'read' });
    assert.deepEqual(client.closed, ['sbx_test_1']);
  }
});

test('a close that fails or hangs never fails the job, it is logged without the message', async () => {
  const client = fakeLuxor({ closeError: Object.assign(new Error('secret detail'), { name: 'NetworkError' }) });
  const { r, lines } = renderer(client);
  const out = await r.renderPdf({ html: HTML });
  assert.ok(out.pdf.length > 100, 'the list is still delivered');
  assert.match(lines.join('\n'), /could not close session sbx_test_1: NetworkError/);
  assert.doesNotMatch(lines.join('\n'), /secret detail/);
});

test('a hung sandbox call is cut off by the failsafe, and the session is still closed when the call ends', async () => {
  const hang = deferred();
  const client = fakeLuxor({ onExec: (script) => (script === 'google-chrome --version' ? hang.promise : undefined) });
  const { r } = renderer(client, { graceMs: 30 });
  await assert.rejects(r.renderPdf({ html: HTML, timeoutMs: 20 }), { code: 'TIMEOUT' });
  hang.resolve({ status: 'SUCCEEDED', exitCode: 0, stdout: new TextEncoder().encode(`Google Chrome ${CHROME_VERSION}`) });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(client.closed, ['sbx_test_1'], 'the late job closes its own VM');
  assert.deepEqual(r.load(), { active: 0, waiting: 0 });
});

test('concurrency: two at a time, the next one waits for a place, and one that waits too long is refused as BUSY', async () => {
  const release = deferred();
  const client = fakeLuxor({ onExec: (script) => (script === 'google-chrome --version' ? release.promise.then(() => undefined) : undefined) });
  const { r } = renderer(client, { maxConcurrent: 2, queueWaitMs: 40 });
  const a = r.renderPdf({ html: HTML });
  const b = r.renderPdf({ html: HTML });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(r.load(), { active: 2, waiting: 0 });
  assert.equal(client.created.length, 2);

  await assert.rejects(r.renderPdf({ html: HTML }), { code: 'BUSY' }, 'no place came free in time');
  assert.equal(client.created.length, 2, 'a refused job never starts a sandbox');

  release.resolve();
  await Promise.all([a, b]);
  assert.deepEqual(r.load(), { active: 0, waiting: 0 });
  assert.equal(client.closed.length, 2);
});

test('concurrency: a waiting job takes the place of a finished one, and the queue is short', async () => {
  const gates = [deferred(), deferred(), deferred()];
  let n = 0;
  const client = fakeLuxor({ onExec: (script) => (script === 'google-chrome --version' ? gates[n++].promise.then(() => undefined) : undefined) });
  const { r } = renderer(client, { maxConcurrent: 1, queueWaitMs: 2000 });
  const first = r.renderPdf({ html: HTML });
  const second = r.renderPdf({ html: HTML });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(r.load(), { active: 1, waiting: 1 });
  gates[0].resolve();
  await first;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(client.created.length, 2, 'the second job started when the first ended');
  gates[1].resolve();
  await second;
  assert.deepEqual(r.load(), { active: 0, waiting: 0 });

  // five waiting is too many: the fifth is refused at once
  const hold = deferred();
  const busyClient = fakeLuxor({ onExec: (script) => (script === 'google-chrome --version' ? hold.promise.then(() => undefined) : undefined) });
  const { r: crowded } = renderer(busyClient, { maxConcurrent: 1, queueWaitMs: 5000 });
  const running = [crowded.renderPdf({ html: HTML }), ...Array.from({ length: 4 }, () => crowded.renderPdf({ html: HTML }))];
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(crowded.load(), { active: 1, waiting: 4 });
  await assert.rejects(crowded.renderPdf({ html: HTML }), { code: 'BUSY' });
  hold.resolve();
  await Promise.all(running);
});

test('not configured: no key means a typed error, no client call and no file', async () => {
  const { lines, log } = quiet();
  const r = createLuxorRenderer({ env: {}, log });
  assert.equal(r.configured(), false);
  await assert.rejects(r.renderPdf({ html: HTML }), (err) => err instanceof LuxorError && err.code === 'NOT_CONFIGURED');
  assert.deepEqual(lines, []);
  assert.equal(createLuxorRenderer({ env: { LUXOR_API_KEY: 'lx_test_key_not_real' }, log }).configured(), true);
  assert.equal(createLuxorRenderer({ env: { LUXOR_API_KEY: 'not-a-luxor-key' }, log }).configured(), false);
  await assert.rejects(createSdkClient({}), { code: 'NOT_CONFIGURED' });
});

test('a Luxor key is recognised by its prefix only; the value is never shown', () => {
  for (const ok of ['lx_abc123', 'tk_abc123', ' lx_abc123 ']) assert.equal(isLuxorKey(ok), true, ok);
  for (const no of ['', 'abc', 'lx_', 'LX_abc', 'sk-ant-xyz', null, undefined, 42]) assert.equal(isLuxorKey(no), false, String(no));
  assert.equal(luxorConfigured({ LUXOR_API_KEY: 'lx_x' }), true);
  assert.equal(luxorConfigured({}), false);
});

test('the real SDK client can be built from a key without any call to the network, and has what the renderer and the setup use', async () => {
  const sdk = await createSdkClient({ LUXOR_API_KEY: 'lx_unit_test_key_not_real' });
  for (const name of ['create', 'createSnapshotAndWait', 'waitForSnapshotDurable']) assert.equal(typeof sdk[name], 'function', name);
});

test('bad input is refused before any sandbox is started', async () => {
  const client = fakeLuxor();
  const { r } = renderer(client);
  for (const path of ['../escape.jpg', '/etc/passwd', 'photos/../../x', 'a b.jpg', 'photos/', '', 'photos/p001.jpg;rm -rf']) {
    await assert.rejects(r.renderPdf({ html: HTML, files: [{ path, data: new Uint8Array(1) }] }), { code: 'RENDER_FAILED', step: 'input' }, path);
  }
  await assert.rejects(r.renderPdf({ html: HTML, files: [{ path: 'photos/p001.jpg', data: 'text, not bytes' }] }), { step: 'input' });
  await assert.rejects(r.renderPdf({ html: 42 }), { step: 'input' });
  assert.equal(client.created.length, 0, 'no sandbox, no credits');
  // an empty document is only noticed once the VM has answered: it is closed
  await assert.rejects(r.renderPdf({ html: () => '  ' }), { code: 'RENDER_FAILED', step: 'write' });
  assert.deepEqual(client.closed, ['sbx_test_1']);
});

test('nothing in src/luxor.js prints or reads the key anywhere but the environment', async () => {
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../src/luxor.js', import.meta.url), 'utf8');
  const keyUses = source.split('\n').filter((line) => /LUXOR_API_KEY/.test(line));
  for (const line of keyUses) assert.doesNotMatch(line, /console\.|log\(/, line.trim());
  assert.doesNotMatch(source, /[\u2013\u2014]/, 'no em or en dash');
  assert.equal(source.toLowerCase().includes(['cl', 'aude'].join('')), false);
});

test('the Luxor files and notes: empty keys in .env.example, no long dash, no brand word, no key-like value anywhere', async () => {
  const { readFile } = await import('node:fs/promises');
  const read = (...p) => readFile(new URL(['..', ...p].join('/'), import.meta.url), 'utf8');
  const env = await read('.env.example');
  for (const name of ['LUXOR_API_KEY', 'LUXOR_SNAPSHOT_ID', 'LUXOR_DAILY_CAP']) assert.match(env, new RegExp('^' + name + '=\\r?$', 'm'), name + ' is there, empty');
  const word = new RegExp(['cl', 'aude'].join(''), 'i');
  for (const file of [['.env.example'], ['README.md'], ['docs', 'LUXOR.md'], ['docs', 'ARCHITECTURE.md'], ['docs', 'DASHBOARD_API.md'], ['src', 'luxor.js'], ['src', 'home-export.js'], ['src', 'home-list.js'], ['scripts', 'luxor-setup.mjs'], ['public', 'home.html']]) {
    const text = await read(...file);
    assert.equal(/[\u2013\u2014]/.test(text), false, file.join('/') + ' has no em or en dash');
    assert.equal(word.test(text), false, file.join('/') + ' has no brand word');
    assert.equal(/\b(?:lx|tk)_[A-Za-z0-9]{12,}/.test(text), false, file.join('/') + ' holds no key-like value');
  }
  const page = await read('public', 'home.html');
  assert.equal(/LUXOR_(?:API_KEY|SNAPSHOT_ID|DAILY_CAP)/.test(page), false, 'the page never names the key or the settings');
});
