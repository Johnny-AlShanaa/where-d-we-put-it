// The picture of a home in a sandbox (renderPicture in src/luxor.js) against a fake client: no network, no key.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  chromeShotScript,
  createLuxorRenderer,
  HOUSE_DIR,
  imageInfo,
  LuxorError,
  MACHINE_SCRIPT,
  parseMachine,
} from '../src/luxor.js';
import { CHROME_VERSION, deferred, FAKE_MACHINE, fakeJpeg, fakeLuxor, fakePng, manualClock } from './luxor-fake.mjs';

const HTML = '<!DOCTYPE html><html><body><p>SECRET-MARKER-HOUSE</p></body></html>';
const SNAPSHOT_ENV = { LUXOR_SNAPSHOT_ID: 'snap_test_1' };
const isShot = (script) => script.includes('--screenshot=');
const quiet = () => {
  const lines = [];
  return { lines, log: (l) => lines.push(l) };
};

function renderer(client, extra = {}) {
  const { lines, log } = quiet();
  return { r: createLuxorRenderer({ client, env: SNAPSHOT_ENV, log, ...extra }), lines };
}

/** A recorder for onStep. */
function steps() {
  const seen = [];
  return { seen, onStep: (s) => seen.push(s), names: () => seen.map((s) => s.step) };
}

const later = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));

test('a picture from the snapshot: one VM, one question to the machine, one Chrome run, the real steps in order, the VM closed at the end', async () => {
  const clock = manualClock();
  const client = fakeLuxor({
    onExec: (script) => {
      if (script === MACHINE_SCRIPT) clock.t += 40;
      if (isShot(script)) clock.t += 1600;
      return undefined;
    },
  });
  const create = client.create.bind(client);
  client.create = async (options) => {
    const session = await create(options);
    clock.t += 900; // the VM takes 900 ms to be ready
    const close = session.close.bind(session);
    session.close = async () => {
      clock.t += 250;
      return close();
    };
    return session;
  };
  const { r, lines } = renderer(client, { now: clock.now });
  const rec = steps();
  const out = await r.renderPicture({ html: HTML, width: 1080, height: 1320, onStep: rec.onStep });

  // the picture is what the machine drew, and its size and type come from its own bytes
  assert.deepEqual([...out.image], [...fakeJpeg()]);
  assert.equal(out.mime, 'image/jpeg');
  assert.equal(out.width, 1080);
  assert.equal(out.height, 1320);

  // one VM from the snapshot, named and tagged, ending by itself if it could not be closed
  assert.equal(client.created.length, 1);
  const options = client.created[0];
  assert.equal(options.snapshotId, 'snap_test_1');
  assert.match(options.name, /^house-[0-9a-f]{8}$/);
  assert.deepEqual(options.tags, ['wheres-it', 'house']);
  assert.equal(options.cpuCores, undefined, 'a snapshot keeps its own size');
  assert.ok(options.maxDurationMs > 120_000);

  // few calls: one question, one Chrome run, one file in, one file out
  assert.equal(client.exec.length, 2);
  assert.equal(client.exec.filter((e) => e.script === MACHINE_SCRIPT).length, 1);
  assert.equal(client.exec.filter((e) => isShot(e.script)).length, 1);
  assert.equal(client.writes.length, 1);
  assert.equal(client.writes[0].path, `${HOUSE_DIR}/house.html`);
  assert.equal(client.writes[0].data, HTML);
  assert.deepEqual(client.reads.map((x) => x.path), [`${HOUSE_DIR}/house.jpg`]);
  assert.deepEqual(client.closed, ['sbx_test_1']);

  // the steps, in order, with the machine's own numbers
  assert.deepEqual(rec.names(), ['ready', 'chrome', 'drawn', 'closed']);
  assert.deepEqual(rec.seen[0], { step: 'ready', ms: 900, session: 'sbx_test_1', kernel: FAKE_MACHINE.kernel, cores: FAKE_MACHINE.cores, memory_mb: FAKE_MACHINE.memoryMb });
  assert.deepEqual(rec.seen[1], { step: 'chrome', version: CHROME_VERSION });
  assert.deepEqual(rec.seen[2], { step: 'drawn', ms: 1640 }, 'from the start of the drawing to the picture on its disk');
  assert.deepEqual(rec.seen[3], { step: 'closed', ms: 250, total_ms: 2790 });

  // the proof says the same
  assert.deepEqual(out.proof, {
    sessionId: 'sbx_test_1',
    kernel: FAKE_MACHINE.kernel,
    cores: FAKE_MACHINE.cores,
    memoryMb: FAKE_MACHINE.memoryMb,
    chromeVersion: CHROME_VERSION,
    readyMs: 900,
    drawMs: 1640,
    closeMs: 250,
    ms: 2790,
    fromSnapshot: true,
  });
  assert.deepEqual(r.load(), { active: 0, waiting: 0 });
  assert.match(lines.at(-1), /^\[luxor\] house ok session=sbx_test_1 chrome=131\.0\.6778\.85 ready=900ms draw=1640ms close=250ms total=2790ms bytes=4000 image\/jpeg 1080x1320$/);
  assert.doesNotMatch(lines.join('\n'), /SECRET-MARKER/, 'no document text in the log');
});

test('the steps come in the order ready, chrome, drawn even when Chrome is faster than the question', async () => {
  const slow = deferred();
  const client = fakeLuxor({ onExec: (script) => (script === MACHINE_SCRIPT ? slow.promise.then(() => undefined) : undefined) });
  const { r } = renderer(client);
  const rec = steps();
  const job = r.renderPicture({ html: HTML, onStep: rec.onStep });
  await later(20);
  assert.deepEqual(rec.names(), [], 'drawn does not run ahead of the answers about the machine');
  assert.equal(client.reads.length, 0);
  slow.resolve();
  await job;
  assert.deepEqual(rec.names(), ['ready', 'chrome', 'drawn', 'closed']);
});

test('the machine answers for itself: other numbers are shown as they are, and a line it did not answer well is null, never made up', async () => {
  const client = fakeLuxor({ machine: 'kernel=Linux 6.1.2\ncores=8\nmemory_mb=16000\nchrome=Google Chrome 140.0.7339.80 \n' });
  const rec = steps();
  const out = await renderer(client).r.renderPicture({ html: HTML, onStep: rec.onStep });
  assert.deepEqual(rec.seen[0], { step: 'ready', ms: rec.seen[0].ms, session: 'sbx_test_1', kernel: 'Linux 6.1.2', cores: 8, memory_mb: 16000 });
  assert.deepEqual(rec.seen[1], { step: 'chrome', version: '140.0.7339.80' });
  assert.equal(out.proof.cores, 8);

  const garbled = fakeLuxor({ machine: 'kernel=\ncores=lots\nmemory_mb=\nchrome=command not found\n' });
  const rec2 = steps();
  await renderer(garbled).r.renderPicture({ html: HTML, onStep: rec2.onStep });
  assert.equal(rec2.seen[0].kernel, null);
  assert.equal(rec2.seen[0].cores, null);
  assert.equal(rec2.seen[0].memory_mb, null);
  assert.equal(rec2.seen[1].version, null);
});

test('when the machine has no ImageMagick the PNG is read, and its type and size are the PNG\'s own', async () => {
  const client = fakeLuxor({ noConvert: true });
  const out = await renderer(client).r.renderPicture({ html: HTML });
  assert.equal(out.mime, 'image/png');
  assert.equal(out.width, 1080);
  assert.equal(out.height, 1320);
  assert.deepEqual(client.reads.map((x) => x.path), [`${HOUSE_DIR}/house.png`]);
});

test('the size is read from the picture, not assumed', async () => {
  const client = fakeLuxor({ picture: fakeJpeg(720, 900) });
  const out = await renderer(client).r.renderPicture({ html: HTML, width: 720, height: 900 });
  assert.deepEqual([out.width, out.height], [720, 900]);
  assert.ok(client.exec.find((e) => isShot(e.script)).script.includes('--window-size=720,900'));
});

test('the Chrome command: new headless, no sandbox, exact window, a hard time limit, a throwaway profile and no network for the page', async () => {
  const client = fakeLuxor();
  await renderer(client).r.renderPicture({ html: HTML, width: 1080, height: 1320 });
  const script = client.exec.find((e) => isShot(e.script)).script;
  for (const part of ['--headless=new', '--no-sandbox', '--hide-scrollbars', '--window-size=1080,1320', '--virtual-time-budget=4000', '--force-device-scale-factor=1', '--user-data-dir=/home/tenki/house-profile', '--host-resolver-rules="MAP * ~NOTFOUND"', '--screenshot=/home/tenki/house.png', 'file:///home/tenki/house.html', 'timeout ']) {
    assert.ok(script.includes(part), part);
  }
  assert.match(script, /quality 88/, 'a JPEG is made when ImageMagick is there');
  assert.doesNotMatch(script, /\b(curl|wget|apt|dpkg|pip|npm)\b/, 'nothing is fetched or installed');
  assert.doesNotMatch(script, /SECRET-MARKER/, 'the page is written as a file, never put in a command');

  assert.equal(chromeShotScript({ width: 300, height: 400, limitSec: 9 }).includes('timeout 9 '), true);
  assert.match(chromeShotScript({ width: 300, height: 400 }), /--window-size=300,400/);
  assert.match(chromeShotScript({ width: 300, height: 400 }), /echo jpeg; else echo png/);
});

test('onPicture has the picture before the VM is closed; onStep and onPicture can throw or reject and the job still ends well', async () => {
  const client = fakeLuxor();
  const { r } = renderer(client);
  const log = [];
  const out = await r.renderPicture({
    html: HTML,
    onPicture: (p) => {
      log.push({ at: 'picture', closed: client.closed.length, bytes: p.image.length, mime: p.mime, width: p.width, height: p.height });
      throw new Error('the page broke');
    },
    onStep: (s) => {
      log.push({ at: s.step, closed: client.closed.length });
      if (s.step === 'drawn') return Promise.reject(new Error('async trouble'));
      throw new Error('the page broke');
    },
  });
  assert.ok(out.image.length > 200);
  assert.deepEqual(log.map((x) => x.at), ['ready', 'chrome', 'drawn', 'picture', 'closed']);
  assert.equal(log.find((x) => x.at === 'picture').closed, 0, 'the picture is handed over while the VM is still open');
  assert.equal(log.find((x) => x.at === 'closed').closed, 1, 'closed is said after the VM answered that it is closed');
  assert.deepEqual(log.find((x) => x.at === 'picture'), { at: 'picture', closed: 0, bytes: 4000, mime: 'image/jpeg', width: 1080, height: 1320 });
  assert.deepEqual(client.closed, ['sbx_test_1']);
});

test('closed is only said after the VM said so: a close that fails or hangs gives no closed step and no close time', async () => {
  const client = fakeLuxor({ closeError: Object.assign(new Error('secret detail'), { name: 'NetworkError' }) });
  const { r, lines } = renderer(client);
  const rec = steps();
  const out = await r.renderPicture({ html: HTML, onStep: rec.onStep });
  assert.ok(out.image.length > 200, 'the picture is still delivered');
  assert.deepEqual(rec.names(), ['ready', 'chrome', 'drawn']);
  assert.equal(out.proof.closeMs, null);
  assert.match(lines.join('\n'), /could not close session sbx_test_1: NetworkError/);
  assert.doesNotMatch(lines.join('\n'), /secret detail|house ok/);
});

test('a failed job has no closed step, closes its VM and logs only the code and the step', async () => {
  const client = fakeLuxor({ onExec: (script) => (isShot(script) ? { status: 'FAILED', exitCode: 2, stderr: new TextEncoder().encode('chrome crashed') } : undefined) });
  const { r, lines } = renderer(client);
  const rec = steps();
  await assert.rejects(r.renderPicture({ html: HTML, onStep: rec.onStep }), (err) => {
    assert.ok(err instanceof LuxorError);
    assert.equal(err.code, 'RENDER_FAILED');
    assert.equal(err.step, 'draw');
    assert.match(err.message, /exit 2/);
    return true;
  });
  assert.ok(!rec.names().includes('closed'));
  assert.ok(!rec.names().includes('drawn'));
  assert.deepEqual(client.closed, ['sbx_test_1']);
  assert.deepEqual(r.load(), { active: 0, waiting: 0 });
  assert.match(lines.join('\n'), /^\[luxor\] house failed code=RENDER_FAILED step=draw err=LuxorError$/m);
  assert.doesNotMatch(lines.join('\n'), /SECRET-MARKER|chrome crashed/);
});

test('a command that ran out of time in the sandbox is a TIMEOUT, and the VM is closed', async () => {
  const client = fakeLuxor({ onExec: (script) => (isShot(script) ? { status: 'TIMED_OUT', exitCode: 124 } : undefined) });
  await assert.rejects(renderer(client).r.renderPicture({ html: HTML }), { code: 'TIMEOUT' });
  assert.deepEqual(client.closed, ['sbx_test_1']);
});

test('the job deadline is checked between steps: late is a TIMEOUT and the VM is closed', async () => {
  const clock = manualClock();
  const client = fakeLuxor({
    onExec: (script) => {
      if (isShot(script)) clock.t += 60_000; // a very slow Chrome
      return undefined;
    },
  });
  const { r } = renderer(client, { now: clock.now });
  await assert.rejects(r.renderPicture({ html: HTML, timeoutMs: 20_000 }), { code: 'TIMEOUT' });
  assert.deepEqual(client.closed, ['sbx_test_1']);
  assert.equal(client.reads.length, 0, 'nothing more is asked once the time is up');
});

test('SDK errors: a timeout is TIMEOUT, an auth error NOT_CONFIGURED, anything else RENDER_FAILED; each one closes the VM', async () => {
  const cases = [
    [Object.assign(new Error('x'), { name: 'CommandTimeoutError' }), 'TIMEOUT'],
    [Object.assign(new Error('x'), { name: 'InvalidAuthTokenError' }), 'NOT_CONFIGURED'],
    [new Error('boom'), 'RENDER_FAILED'],
  ];
  for (const [error, code] of cases) {
    const client = fakeLuxor({ writeError: error });
    await assert.rejects(renderer(client).r.renderPicture({ html: HTML }), { code });
    assert.deepEqual(client.closed, ['sbx_test_1'], code);
  }
});

test('when the VM cannot be created there is nothing to close, the error is typed and the place is free again', async () => {
  const client = fakeLuxor({ failCreate: Object.assign(new Error('quota'), { name: 'QuotaExceededError' }) });
  const { r } = renderer(client);
  const rec = steps();
  await assert.rejects(r.renderPicture({ html: HTML, onStep: rec.onStep }), { code: 'RENDER_FAILED', step: 'create' });
  assert.deepEqual(client.closed, []);
  assert.deepEqual(rec.names(), []);
  assert.deepEqual(r.load(), { active: 0, waiting: 0 });
});

test('a picture that is not a picture is a failure: nothing written, text, too short, or too large', async () => {
  const text = new TextEncoder().encode('<html>not a picture, but long enough to pass the size check</html>'.repeat(10));
  const huge = fakeJpeg(1080, 1320, 9 * 1024 * 1024);
  for (const picture of [null, text, new Uint8Array(10), fakeJpeg(1080, 1320, 100), huge]) {
    const client = fakeLuxor({ picture });
    const rec = steps();
    await assert.rejects(renderer(client).r.renderPicture({ html: HTML, onStep: rec.onStep }), (err) => err.code === 'RENDER_FAILED', String(picture?.length));
    assert.deepEqual(client.closed, ['sbx_test_1']);
    assert.ok(!rec.names().includes('closed'));
  }
});

test('a hung sandbox call is cut off by the failsafe, and the VM is still closed when the call ends', async () => {
  const hang = deferred();
  const client = fakeLuxor({ onExec: (script) => (script === MACHINE_SCRIPT ? hang.promise : undefined) });
  const { r } = renderer(client, { graceMs: 30 });
  await assert.rejects(r.renderPicture({ html: HTML, timeoutMs: 20 }), { code: 'TIMEOUT' });
  hang.resolve({ status: 'SUCCEEDED', exitCode: 0, stdout: new TextEncoder().encode('kernel=Linux 6.1\n') });
  await later(30);
  assert.deepEqual(client.closed, ['sbx_test_1'], 'the late job closes its own VM');
  assert.deepEqual(r.load(), { active: 0, waiting: 0 });
});

test('a caller who left: before the VM starts no VM is made, in the middle the job ends at its next step and closes the VM', async () => {
  const gone = new AbortController();
  gone.abort();
  const never = fakeLuxor();
  await assert.rejects(renderer(never).r.renderPicture({ html: HTML, signal: gone.signal }), { code: 'ABORTED' });
  assert.equal(never.created.length, 0, 'no VM for somebody who has left');

  const client = fakeLuxor();
  const { r } = renderer(client);
  const leaving = new AbortController();
  const rec = steps();
  await assert.rejects(
    r.renderPicture({
      html: HTML,
      signal: leaving.signal,
      onStep: (s) => {
        rec.onStep(s);
        if (s.step === 'ready') leaving.abort();
      },
    }),
    { code: 'ABORTED' },
  );
  assert.deepEqual(client.closed, ['sbx_test_1']);
  assert.ok(!rec.names().includes('closed'), 'a job that did not finish never says closed');
  assert.deepEqual(r.load(), { active: 0, waiting: 0 });
});

test('the picture shares the places with the list: two at a time, and a third one is refused as BUSY without starting a VM', async () => {
  const hold = deferred();
  const client = fakeLuxor({ onExec: (script) => (script === MACHINE_SCRIPT || script === 'google-chrome --version' ? hold.promise.then(() => undefined) : undefined) });
  const { r } = renderer(client, { maxConcurrent: 2, queueWaitMs: 40 });
  const a = r.renderPicture({ html: HTML });
  const b = r.renderPdf({ html: HTML });
  await later();
  assert.deepEqual(r.load(), { active: 2, waiting: 0 });
  await assert.rejects(r.renderPicture({ html: HTML }), { code: 'BUSY' });
  assert.equal(client.created.length, 2);
  hold.resolve();
  await Promise.all([a, b]);
  assert.deepEqual(r.load(), { active: 0, waiting: 0 });
});

test('not configured: no snapshot means NOT_CONFIGURED before any call (Chrome is not installed for a picture), and so does no key', async () => {
  const client = fakeLuxor();
  const { r } = renderer(client, { env: {} });
  assert.equal(r.pictureConfigured(), false, 'a key alone is not enough: the snapshot has Chrome in it');
  await assert.rejects(r.renderPicture({ html: HTML }), (err) => err instanceof LuxorError && err.code === 'NOT_CONFIGURED');
  assert.equal(client.created.length, 0);

  assert.equal(renderer(fakeLuxor()).r.pictureConfigured(), true);
  assert.equal(createLuxorRenderer({ env: { LUXOR_API_KEY: 'lx_test_key_not_real', LUXOR_SNAPSHOT_ID: 'snap_x' }, log: () => {} }).pictureConfigured(), true);
  assert.equal(createLuxorRenderer({ env: { LUXOR_API_KEY: 'lx_test_key_not_real' }, log: () => {} }).pictureConfigured(), false);
  assert.equal(createLuxorRenderer({ env: { LUXOR_SNAPSHOT_ID: 'snap_x' }, log: () => {} }).pictureConfigured(), false);
  const { lines } = quiet();
  assert.deepEqual(lines, []);
});

test('bad input is refused before any VM is started', async () => {
  const client = fakeLuxor();
  const { r } = renderer(client);
  for (const job of [{}, { html: '' }, { html: '   ' }, { html: 42 }, { html: HTML, width: 100 }, { html: HTML, height: 9000 }, { html: HTML, width: 1080.5 }, { html: HTML, width: '1080' }]) {
    await assert.rejects(r.renderPicture(job), { code: 'RENDER_FAILED', step: 'input' }, JSON.stringify(job));
  }
  assert.equal(client.created.length, 0);
  assert.deepEqual(r.load(), { active: 0, waiting: 0 });
});

test('imageInfo reads the real header of a PNG or a JPEG and nothing else', () => {
  assert.deepEqual(imageInfo(fakePng(1080, 1320)), { mime: 'image/png', width: 1080, height: 1320 });
  assert.deepEqual(imageInfo(fakeJpeg(1080, 1320)), { mime: 'image/jpeg', width: 1080, height: 1320 });
  assert.deepEqual(imageInfo(fakeJpeg(3, 70000 % 65536)), { mime: 'image/jpeg', width: 3, height: 4464 });

  // a progressive JPEG (frame marker FFC2) after a comment segment and a table segment
  const progressive = new Uint8Array([0xff, 0xd8, 0xff, 0xfe, 0x00, 0x05, 0x61, 0x62, 0x63, 0xff, 0xdb, 0x00, 0x04, 0x00, 0x00, 0xff, 0xc2, 0x00, 0x11, 0x08, 0x05, 0x28, 0x04, 0x38, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01, 0, 0, 0, 0]);
  assert.deepEqual(imageInfo(progressive), { mime: 'image/jpeg', width: 1080, height: 1320 });

  assert.equal(imageInfo(null), null);
  assert.equal(imageInfo('JPEG'), null);
  assert.equal(imageInfo(new Uint8Array(5)), null);
  assert.equal(imageInfo(new TextEncoder().encode('%PDF-1.4 not a picture at all, long enough')), null);
  assert.equal(imageInfo(fakePng(0, 10)), null, 'a zero side is no picture');
  assert.equal(imageInfo(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), null, 'a JPEG that ends before its frame header');
  assert.equal(imageInfo(new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])), null, 'a segment that says it is shorter than its own length bytes');
});

test('parseMachine: what the four lines say, with a missing or odd line as null', () => {
  assert.deepEqual(parseMachine('kernel=Linux 6.18.67\ncores=2\nmemory_mb=1964\nchrome=Google Chrome 159.0.8154.58\n'), { kernel: 'Linux 6.18.67', cores: 2, memoryMb: 1964, chromeVersion: '159.0.8154.58' });
  assert.deepEqual(parseMachine(''), { kernel: null, cores: null, memoryMb: null, chromeVersion: null });
  assert.deepEqual(parseMachine(undefined), { kernel: null, cores: null, memoryMb: null, chromeVersion: null });
  assert.equal(parseMachine('kernel=<script>alert(1)</script>').kernel, null, 'a kernel line that is not a kernel name is dropped');
  assert.equal(parseMachine('cores=-4\nmemory_mb=1e9').cores, null);
  assert.equal(parseMachine('cores=-4\nmemory_mb=1e9').memoryMb, null);
  assert.match(MACHINE_SCRIPT, /uname -sr/);
  assert.match(MACHINE_SCRIPT, /nproc/);
  assert.match(MACHINE_SCRIPT, /\/proc\/meminfo/);
  assert.match(MACHINE_SCRIPT, /google-chrome --version/);
});
