// What the model API accepts of one photo: the pixel size read from the header, and the checks in loadForModel when
// sharp is not available (the photo then goes to the model as it came). With sharp, loadForModel scales every photo
// down first, so these limits are never the reason a photo fails (test/photo-prep.test.mjs).
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { saveInbound, loadForModel, imageDimensions } from '../src/media.js';
import { MAX_IMAGE_B64, MAX_IMAGE_SIDE, b64Size } from '../src/model-limits.js';
import { useSharpForTests } from '../src/photo-prep.js';

const HOME = 'home-1';
const CDN_URL = 'https://cdn.linqapp.com/attachments/partners/p1/a1/photo.jpg';

function png(width, height) {
  const b = Buffer.alloc(33, 0);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.writeUInt32BE(13, 8);
  b.write('IHDR', 12, 'latin1');
  b.writeUInt32BE(width, 16);
  b.writeUInt32BE(height, 20);
  return b;
}

function gif(width, height) {
  const b = Buffer.alloc(20, 0);
  b.write('GIF89a', 0, 'latin1');
  b.writeUInt16LE(width, 6);
  b.writeUInt16LE(height, 8);
  return b;
}

/** A jpeg header: start, one application segment, then the frame header with the size. */
function jpeg(width, height, { sof = 0xc0, app = true } = {}) {
  const parts = [Buffer.from([0xff, 0xd8])];
  if (app) parts.push(Buffer.from([0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0'), Buffer.alloc(9, 1));
  const frame = Buffer.alloc(19, 0);
  frame[0] = 0xff;
  frame[1] = sof;
  frame.writeUInt16BE(17, 2);
  frame[4] = 8;
  frame.writeUInt16BE(height, 5);
  frame.writeUInt16BE(width, 7);
  parts.push(frame, Buffer.alloc(16, 5));
  return Buffer.concat(parts);
}

function webp(kind, width, height) {
  const b = Buffer.alloc(40, 0);
  b.write('RIFF', 0, 'latin1');
  b.write('WEBP', 8, 'latin1');
  b.write(kind, 12, 'latin1');
  if (kind === 'VP8X') {
    b.writeUIntLE(width - 1, 24, 3);
    b.writeUIntLE(height - 1, 27, 3);
  } else if (kind === 'VP8L') {
    b[20] = 0x2f;
    b.writeUInt32LE((width - 1) | ((height - 1) << 14), 21);
  } else {
    Buffer.from([0x9d, 0x01, 0x2a]).copy(b, 23);
    b.writeUInt16LE(width, 26);
    b.writeUInt16LE(height, 28);
  }
  return b;
}

// ---- imageDimensions ----

test('imageDimensions reads the size of a png and a gif', () => {
  assert.deepEqual(imageDimensions(png(4032, 3024)), { width: 4032, height: 3024 });
  assert.deepEqual(imageDimensions(gif(640, 480)), { width: 640, height: 480 });
});

test('imageDimensions reads the size of a jpeg, with or without a segment before the frame header, and for progressive files', () => {
  assert.deepEqual(imageDimensions(jpeg(4032, 3024)), { width: 4032, height: 3024 });
  assert.deepEqual(imageDimensions(jpeg(9000, 100, { app: false })), { width: 9000, height: 100 });
  assert.deepEqual(imageDimensions(jpeg(1200, 800, { sof: 0xc2 })), { width: 1200, height: 800 });
});

test('imageDimensions reads the size of a webp in its three layouts', () => {
  assert.deepEqual(imageDimensions(webp('VP8X', 3000, 2000)), { width: 3000, height: 2000 });
  assert.deepEqual(imageDimensions(webp('VP8L', 1024, 768)), { width: 1024, height: 768 });
  assert.deepEqual(imageDimensions(webp('VP8 ', 800, 600)), { width: 800, height: 600 });
});

test('imageDimensions gives null (never throws) for anything it cannot read', () => {
  assert.equal(imageDimensions(Buffer.alloc(0)), null);
  assert.equal(imageDimensions(Buffer.from('not a picture at all, just words')), null);
  assert.equal(imageDimensions(Buffer.from([0xff, 0xd8, 0xff])), null);
  assert.equal(imageDimensions(png(10, 10).subarray(0, 12)), null);
  assert.equal(imageDimensions(webp('VP8X', 10, 10).subarray(0, 20)), null);
  // a jpeg with picture data and no frame header before it
  assert.equal(imageDimensions(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda]), Buffer.alloc(30, 1)])), null);
  // a damaged segment length that points past the end
  assert.equal(imageDimensions(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xff, 0xff]), Buffer.alloc(30, 0)])), null);
});

// ---- loadForModel ----

let tmp;
let db;
const realFetch = globalThis.fetch;
const realKey = process.env.LINQ_API_KEY;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'media-limits-'));
  db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE photos (id TEXT PRIMARY KEY, home_id TEXT, path TEXT, mime TEXT, size INTEGER, created_at INTEGER)');
  process.env.LINQ_API_KEY = 'test-key';
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.LINQ_API_KEY;
  else process.env.LINQ_API_KEY = realKey;
  db.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

async function store(bytes) {
  globalThis.fetch = async () => new Response(bytes, { status: 200 });
  const saved = await saveInbound({ id: 'm1', url: CDN_URL }, { db, homeId: HOME, dataDir: tmp });
  db.prepare('INSERT INTO photos (id, home_id, path, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    saved.photoId,
    HOME,
    saved.path,
    saved.mime,
    saved.size,
    Date.now(),
  );
  return saved.photoId;
}

/** The old checks run when sharp cannot be loaded: make it so for the tests that are about them. */
function withoutSharp(t) {
  t.mock.method(console, 'warn', () => {});
  useSharpForTests(async () => {
    throw new Error('sharp is not available');
  });
  t.after(() => useSharpForTests(null));
}

/** A png header padded with zeros to this many bytes. */
const pngOfSize = (bytes, width = 100, height = 100) => Buffer.concat([png(width, height), Buffer.alloc(bytes - 33, 0)]);

test('without sharp: a photo at the per-image limit (10 MB of base64) goes to the model, one byte over does not', async (t) => {
  withoutSharp(t);
  const atLimit = 7_500_000;
  assert.equal(b64Size(atLimit), MAX_IMAGE_B64);
  const ok = await loadForModel(await store(pngOfSize(atLimit)), { db });
  assert.equal(ok.mime, 'image/png');
  assert.equal(ok.data.length, atLimit);

  assert.ok(b64Size(atLimit + 1) > MAX_IMAGE_B64);
  await assert.rejects(loadForModel(await store(pngOfSize(atLimit + 1)), { db }), { code: 'TOO_LARGE_FOR_MODEL' });
});

test('without sharp: a photo with more than 8000 px on a side is refused, 8000 x 8000 is allowed', async (t) => {
  withoutSharp(t);
  const edge = await loadForModel(await store(png(MAX_IMAGE_SIDE, MAX_IMAGE_SIDE)), { db });
  assert.equal(edge.mime, 'image/png');
  await assert.rejects(loadForModel(await store(png(9000, 100)), { db }), { code: 'TOO_LARGE_FOR_MODEL' });
  await assert.rejects(loadForModel(await store(png(100, 8001)), { db }), { code: 'TOO_LARGE_FOR_MODEL' });
  await assert.rejects(loadForModel(await store(jpeg(8001, 10)), { db }), { code: 'TOO_LARGE_FOR_MODEL' });
  await assert.rejects(loadForModel(await store(webp('VP8X', 8001, 10)), { db }), { code: 'TOO_LARGE_FOR_MODEL' });
});

test('without sharp: a photo whose size cannot be read is not refused for its size', async (t) => {
  withoutSharp(t);
  const jpegNoFrame = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xda]), Buffer.alloc(60, 1)]);
  const loaded = await loadForModel(await store(jpegNoFrame), { db });
  assert.equal(loaded.mime, 'image/jpeg');
});

test('the other errors stay as they were: HEIC needs conversion, a missing photo is not found', async () => {
  const head = Buffer.alloc(16, 0);
  head.writeUInt32BE(16, 0);
  head.write('ftypheic', 4, 'latin1');
  await assert.rejects(loadForModel(await store(Buffer.concat([head, Buffer.alloc(32, 1)])), { db }), { code: 'NEEDS_CONVERSION' });
  await assert.rejects(loadForModel('nope', { db }), { code: 'NOT_FOUND' });
});
