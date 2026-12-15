// Photos that are too big, rotated, cut short, forged or no picture at all: what src/photo-prep.js and src/media.js
// do with each. The pictures are made on the spot (test/image-fixtures.mjs). No network: fetch is a double.
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { loadForModel, saveInbound, MAX_PHOTO_DOWNLOAD_BYTES } from '../src/media.js';
import { createMemoryGate, MODEL_SIDE, PhotoError, scaleForModel, STORE_SIDE, useSharpForTests } from '../src/photo-prep.js';
import {
  heicLike,
  inspect,
  jpegClaiming,
  makeJpeg,
  makeNoisyJpeg,
  makePng,
  makeTwoColour,
  makeWebp,
  notPictures,
  pixelAt,
  pngClaiming,
  truncated,
} from './image-fixtures.mjs';

const HOME = 'home-1';
const CDN_URL = 'https://cdn.linqapp.com/attachments/partners/p1/a1/photo.jpg';

let tmp;
let db;
const realFetch = globalThis.fetch;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'photo-prep-'));
  db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE photos (id TEXT PRIMARY KEY, home_id TEXT, path TEXT, mime TEXT, size INTEGER, created_at INTEGER)');
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  useSharpForTests(null);
  db.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

/** Receive `bytes` the way an inbound photo arrives, and write the row like the agent does. */
async function receive(bytes, part = {}) {
  globalThis.fetch = async () => new Response(bytes, { status: 200 });
  const saved = await saveInbound({ id: 'm1', url: CDN_URL, ...part }, { db, homeId: HOME, dataDir: tmp });
  db.prepare('INSERT INTO photos (id, home_id, path, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(saved.photoId, HOME, saved.path, saved.mime, saved.size, Date.now());
  return saved;
}

const side = (dims) => Math.max(dims.width, dims.height);

// ---- big pictures ----

test('a 9500 x 9500 picture (90 megapixels) is accepted and the model gets 1600 px at most', async () => {
  const big = await makeJpeg({ width: 9500, height: 9500, quality: 60 });
  assert.ok(big.length < 10_000_000, 'a flat picture of that size is small as a file');
  const saved = await receive(big);
  const forModel = await loadForModel(saved.photoId, { db });
  const dims = await inspect(forModel.data);
  assert.equal(dims.format, 'jpeg');
  assert.equal(side(dims), MODEL_SIDE);
  assert.equal(dims.width, dims.height, 'the shape is kept');
  assert.equal(forModel.mime, 'image/jpeg');
});

test('a picture of about 12 MB is accepted: stored scaled to 4096 px without metadata, and the model gets 1600 px', async () => {
  const photo = await makeNoisyJpeg({ width: 4500, height: 3500, quality: 92 });
  assert.ok(photo.length > 10_000_000 && photo.length < MAX_PHOTO_DOWNLOAD_BYTES, `test picture is ${photo.length} bytes`);

  const saved = await receive(photo, { size: photo.length });
  assert.equal(saved.mime, 'image/jpeg');
  assert.ok(saved.size < photo.length, `stored ${saved.size} bytes, the original had ${photo.length} (pure noise hardly compresses, a real photo of this size ends far smaller)`);
  const stored = await fs.readFile(saved.path);
  const dims = await inspect(stored);
  assert.equal(side(dims), STORE_SIDE, 'sharp on any phone screen, but not 12 MB on the disk');
  assert.equal(dims.hasExif, false);

  const forModel = await loadForModel(saved.photoId, { db });
  assert.equal(side(await inspect(forModel.data)), MODEL_SIDE);
});

test('a picture that fits in 10 MB is stored byte for byte, with its metadata, and the model still gets a clean copy', async () => {
  const photo = await makeJpeg({ width: 800, height: 600, comment: 'private-comment-marker', exifText: 'private-exif-marker' });
  const saved = await receive(photo);
  assert.deepEqual(await fs.readFile(saved.path), photo, 'exactly what came');

  const forModel = await loadForModel(saved.photoId, { db });
  assert.equal(forModel.data.includes(Buffer.from('private-comment-marker')), false, 'no comment');
  assert.equal(forModel.data.includes(Buffer.from('private-exif-marker')), false, 'no EXIF');
  assert.equal((await inspect(forModel.data)).hasExif, false);
});

test('a small picture is not enlarged', async () => {
  const out = await scaleForModel(await makeJpeg({ width: 320, height: 200 }));
  assert.deepEqual([out.width, out.height], [320, 200]);
});

test('png, webp and a transparent png give a JPEG too', async () => {
  const withAlpha = await (await import('sharp')).default({ create: { width: 50, height: 50, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } }).png().toBuffer();
  for (const bytes of [await makePng({ width: 3000, height: 1000 }), await makeWebp({ width: 3000, height: 1000 }), withAlpha]) {
    const out = await scaleForModel(bytes);
    assert.equal((await inspect(out.data)).format, 'jpeg');
    assert.ok(Math.max(out.width, out.height) <= MODEL_SIDE);
  }
  const white = await scaleForModel(withAlpha);
  assert.deepEqual(await pixelAt(white.data, 10, 10), [255, 255, 255], 'a see-through background is white, not black');
});

// ---- rotation ----

test('a phone photo that was shot upright (EXIF orientation 6) comes out upright, and the tag is gone', async () => {
  // the pixels are 200 x 100 with red on the left; shown upright they are 100 x 200 with red on top
  const photo = await makeTwoColour({ width: 200, height: 100, orientation: 6 });
  const saved = await receive(photo);
  const forModel = await loadForModel(saved.photoId, { db });
  const dims = await inspect(forModel.data);
  assert.deepEqual([dims.width, dims.height, dims.orientation], [100, 200, undefined]);
  const [r, , b] = await pixelAt(forModel.data, 50, 20);
  assert.ok(r > 200 && b < 60, `the top is red, got ${r},${b}`);
  const [r2, , b2] = await pixelAt(forModel.data, 50, 180);
  assert.ok(b2 > 200 && r2 < 60, `the bottom is blue, got ${r2},${b2}`);
});

// ---- broken, forged and no picture ----

test('a truncated file is DAMAGED, not a crash, not "too large"', async () => {
  const photo = await makeNoisyJpeg({ width: 800, height: 600, quality: 85 });
  const saved = await receive(truncated(photo, 0.5));
  await assert.rejects(loadForModel(saved.photoId, { db }), { code: 'DAMAGED' });
  await assert.rejects(scaleForModel(truncated(photo, 0.5)), (err) => err instanceof PhotoError && err.code === 'DAMAGED');
});

test('a JPEG signature with nothing behind it is DAMAGED', async () => {
  const saved = await receive(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(500, 7)]));
  await assert.rejects(loadForModel(saved.photoId, { db }), { code: 'DAMAGED' });
});

test('a decompression bomb is refused from its header: a few hundred bytes that claim 900 megapixels', async () => {
  const bomb = pngClaiming(30000, 30000);
  assert.ok(bomb.length < 2000);
  const saved = await receive(bomb);
  const t0 = Date.now();
  await assert.rejects(loadForModel(saved.photoId, { db }), { code: 'TOO_LARGE' });
  assert.ok(Date.now() - t0 < 1000, 'refused at once, nothing was decoded');
  await assert.rejects(scaleForModel(bomb), (err) => err instanceof PhotoError && err.code === 'TOO_MANY_PIXELS');

  const jpegBomb = await jpegClaiming(40000, 40000);
  const savedJpeg = await receive(jpegBomb);
  await assert.rejects(loadForModel(savedJpeg.photoId, { db }), { code: 'TOO_LARGE' });
});

test('a big file that claims more pixels than the limit is refused before it is stored', async () => {
  // over 10 MB, so the size check on the way in applies: the header says 900 megapixels
  const bomb = Buffer.concat([pngClaiming(30000, 30000), Buffer.alloc(10_100_000)]);
  globalThis.fetch = async () => new Response(bomb, { status: 200 });
  await assert.rejects(saveInbound({ url: CDN_URL }, { db, homeId: HOME, dataDir: tmp }), { code: 'TOO_LARGE' });
  assert.deepEqual(await fs.readdir(path.join(tmp, 'photos', HOME)).catch(() => []), [], 'nothing was written');
});

test('text, a PDF and an SVG under the name of a picture are not photos and are never opened', async () => {
  for (const [name, bytes] of Object.entries(notPictures)) {
    const saved = await receive(bytes, { mime: 'image/jpeg', filename: 'IMG_0001.jpg' });
    assert.equal(saved.isImage, false, name);
    assert.equal(saved.mime, 'application/octet-stream', name);
  }
  // even when a row exists, the model copy is refused (SVG would decode in libvips: it must not get there)
  const svgRow = db.prepare('SELECT id FROM photos').all().at(-1).id;
  await assert.rejects(loadForModel(svgRow, { db }), { code: 'UNSUPPORTED_TYPE' });
});

test('HEIC is stored as a photo but cannot be read here: NEEDS_CONVERSION', async () => {
  const saved = await receive(heicLike());
  assert.equal(saved.isImage, true);
  assert.equal(saved.mime, 'image/heic');
  await assert.rejects(loadForModel(saved.photoId, { db }), { code: 'NEEDS_CONVERSION' });
});

// ---- never blocking, never hanging ----

test('scaling does not block the event loop', async () => {
  const photos = await Promise.all([1, 2, 3].map(() => makePng({ width: 9500, height: 9500 })));
  let spins = 0;
  let running = true;
  const spin = () => {
    spins++;
    if (running) setImmediate(spin);
  };
  setImmediate(spin);
  const t0 = Date.now();
  await Promise.all(photos.map((p) => scaleForModel(p)));
  running = false;
  const took = Date.now() - t0;
  assert.ok(took > 50, `the work was big enough to matter (${took} ms)`);
  assert.ok(spins > 20, `the event loop kept turning while sharp worked (${spins} turns in ${took} ms)`);
});

test('a scale that never finishes is given up after the time limit: TIMEOUT', async () => {
  const stuck = () => new Promise(() => {});
  const chain = { rotate: () => chain, resize: () => chain, flatten: () => chain, jpeg: () => chain, toBuffer: stuck };
  const fakeSharp = Object.assign(() => chain, { concurrency() {}, cache() {} });
  useSharpForTests(async () => fakeSharp, { timeoutMs: 60 });
  const t0 = Date.now();
  await assert.rejects(scaleForModel(await makeJpeg()), (err) => err instanceof PhotoError && err.code === 'TIMEOUT');
  assert.ok(Date.now() - t0 < 1500);

  const saved = await receive(await makeJpeg());
  await assert.rejects(loadForModel(saved.photoId, { db }), { code: 'TIMEOUT' });
});

test('without sharp the scaling step gives null, once, and the server goes on', async (t) => {
  const warnings = t.mock.method(console, 'warn', () => {});
  useSharpForTests(async () => {
    throw new Error('no prebuilt binary');
  });
  assert.equal(await scaleForModel(await makeJpeg()), null);
  assert.equal(await scaleForModel(await makeJpeg()), null);
  assert.equal(warnings.mock.callCount(), 1, 'said once');
});

// ---- the memory budget ----

test('the memory gate lets jobs through in order, never holds more than its limit, and never refuses a single big job', async () => {
  const gate = createMemoryGate(100);
  const log = [];
  const gates = {};
  const turn = () => new Promise((r) => setImmediate(r));
  const job = (name, weight) => gate.run(weight, () => new Promise((resolve) => { log.push(`start ${name}`); gates[name] = () => { log.push(`end ${name}`); resolve(); }; }));

  const a = job('a', 60);
  const b = job('b', 60); // does not fit next to a
  const c = job('c', 30); // would fit, but waits its turn behind b
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(log, ['start a']);
  assert.equal(gate.used, 60);
  assert.equal(gate.waiting, 2);

  gates.a();
  await a;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(log, ['start a', 'end a', 'start b', 'start c'], 'b first, then c fits next to it');
  assert.equal(gate.used, 90);
  gates.b();
  gates.c();
  await Promise.all([b, c]);
  await turn();
  assert.equal(gate.used, 0);

  const huge = job('huge', 5000); // heavier than the whole budget: it runs alone
  await new Promise((r) => setImmediate(r));
  assert.equal(gate.used, 100, 'capped at the limit');
  gates.huge();
  await huge;
  await turn();
  assert.equal(gate.used, 0);

  await assert.rejects(gate.run(10, async () => { throw new Error('boom'); }), /boom/);
  await turn();
  assert.equal(gate.used, 0, 'a failing job gives its share back');
});
