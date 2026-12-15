import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { saveInbound, loadForModel, toOutboundPart, documentToOutboundPart, detectType, discardSaved, MAX_PHOTO_DOWNLOAD_BYTES, UPLOAD_TTL_MS } from '../src/media.js';
import { inspect, makeJpeg } from './image-fixtures.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CDN_URL = 'https://cdn.linqapp.com/attachments/partners/p1/a1/photo.jpg';
const HOME = 'home-1';

function jpegBytes(extra = 64) {
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]), Buffer.from('JFIF\0'), Buffer.alloc(extra, 7)]);
}
function ftypBytes(major, compat = []) {
  const head = Buffer.alloc(16 + compat.length * 4);
  head.writeUInt32BE(head.length, 0);
  head.write('ftyp', 4, 'latin1');
  head.write(major, 8, 'latin1');
  compat.forEach((b, i) => head.write(b, 16 + i * 4, 'latin1'));
  return Buffer.concat([head, Buffer.alloc(32, 1)]);
}
const pngBytes = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 2)]);
const gifBytes = () => Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.alloc(32, 3)]);
const webpBytes = () => Buffer.concat([Buffer.from('RIFF', 'latin1'), Buffer.alloc(4, 4), Buffer.from('WEBP', 'latin1'), Buffer.alloc(32, 4)]);

let tmp;
let db;
let calls;
const realFetch = globalThis.fetch;
const realKey = process.env.LINQ_API_KEY;

beforeEach(async () => {
  tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'media-test-'));
  db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE photos (id TEXT PRIMARY KEY, home_id TEXT, path TEXT, mime TEXT, size INTEGER, created_at INTEGER)');
  calls = [];
  process.env.LINQ_API_KEY = 'test-key';
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  if (realKey === undefined) delete process.env.LINQ_API_KEY;
  else process.env.LINQ_API_KEY = realKey;
  db.close();
  await fs.rm(tmp, { recursive: true, force: true });
});

/** Replace fetch with a handler(url, init) that returns a Response; records every call. */
function mockFetch(handler) {
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init, calls.length);
  };
}

function insertPhoto(saved, homeId = HOME) {
  db.prepare('INSERT INTO photos (id, home_id, path, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    saved.photoId,
    homeId,
    saved.path,
    saved.mime,
    saved.size,
    Date.now(),
  );
}

async function saveBytes(bytes, part = {}) {
  mockFetch(() => new Response(bytes, { status: 200 }));
  const saved = await saveInbound({ id: 'm1', url: CDN_URL, ...part }, { db, homeId: HOME, dataDir: tmp });
  calls = [];
  return saved;
}

function headerOf(init, name) {
  return new Headers(init.headers).get(name);
}

test('saveInbound stores a jpeg with the right extension, mime and private path', async () => {
  const bytes = jpegBytes();
  mockFetch(() => new Response(bytes, { status: 200, headers: { 'content-type': 'application/octet-stream' } }));
  const saved = await saveInbound({ id: 'm1', url: CDN_URL, mime: 'image/png', size: bytes.length, filename: 'x.png' }, { db, homeId: HOME, dataDir: tmp });

  assert.match(saved.photoId, UUID);
  assert.equal(saved.mime, 'image/jpeg'); // magic bytes win over the claimed png
  assert.equal(saved.isImage, true);
  assert.equal(saved.size, bytes.length);
  assert.equal(saved.path, path.join(path.resolve(tmp), 'photos', HOME, `${saved.photoId}.jpg`));
  assert.deepEqual(await fs.readFile(saved.path), bytes);
  assert.deepEqual(await fs.readdir(path.dirname(saved.path)), [`${saved.photoId}.jpg`]); // no temp file left
  assert.doesNotMatch(saved.path, /^https?:/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM photos').get().n, 0); // core inserts the row, not media.js

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, CDN_URL);
  assert.equal(headerOf(calls[0].init, 'authorization'), null);
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test('detectType recognises jpeg, png, gif, webp, heic, heif and rejects the rest', () => {
  assert.equal(detectType(jpegBytes()).ext, 'jpg');
  assert.equal(detectType(pngBytes()).ext, 'png');
  assert.equal(detectType(gifBytes()).ext, 'gif');
  assert.equal(detectType(webpBytes()).ext, 'webp');
  assert.equal(detectType(ftypBytes('heic', ['mif1', 'heic'])).mime, 'image/heic');
  assert.equal(detectType(ftypBytes('mif1', ['mif1', 'heic'])).mime, 'image/heic'); // heic listed as compatible brand
  assert.equal(detectType(ftypBytes('mif1', ['mif1'])).mime, 'image/heif');
  assert.equal(detectType(ftypBytes('avif', ['mif1'])).isImage, false);
  assert.equal(detectType(ftypBytes('isom', ['mp42'])).isImage, false); // mp4 video
  const pdf = detectType(Buffer.from('%PDF-1.7 hello world'));
  assert.deepEqual(pdf, { mime: 'application/octet-stream', ext: 'bin', isImage: false });
  assert.equal(detectType(Buffer.alloc(0)).isImage, false);
});

test('saveInbound stores png, gif, webp and unknown files with their detected type', async () => {
  const png = await saveBytes(pngBytes());
  assert.deepEqual([png.mime, path.extname(png.path), png.isImage], ['image/png', '.png', true]);
  const gif = await saveBytes(gifBytes());
  assert.deepEqual([gif.mime, path.extname(gif.path), gif.isImage], ['image/gif', '.gif', true]);
  const webp = await saveBytes(webpBytes());
  assert.deepEqual([webp.mime, path.extname(webp.path), webp.isImage], ['image/webp', '.webp', true]);

  const pdf = await saveBytes(Buffer.from('%PDF-1.7 not a photo'));
  assert.deepEqual([pdf.mime, path.extname(pdf.path), pdf.isImage], ['application/octet-stream', '.bin', false]);
  await discardSaved(pdf);
  await assert.rejects(fs.access(pdf.path));
});

test('heic is detected and loadForModel throws NEEDS_CONVERSION', async () => {
  const saved = await saveBytes(ftypBytes('heic', ['mif1', 'heic']));
  assert.equal(saved.mime, 'image/heic');
  assert.equal(path.extname(saved.path), '.heic');
  assert.equal(saved.isImage, true);
  insertPhoto(saved);
  await assert.rejects(loadForModel(saved.photoId, { db }), { code: 'NEEDS_CONVERSION' });
});

test('loadForModel returns a JPEG made for the model (a real picture is scaled, a broken one is DAMAGED)', async () => {
  const saved = await saveBytes(await makeJpeg({ width: 300, height: 200 }));
  insertPhoto(saved);
  const loaded = await loadForModel(saved.photoId, { db });
  assert.equal(loaded.mime, 'image/jpeg');
  assert.deepEqual(await inspect(loaded.data), { width: 300, height: 200, format: 'jpeg', orientation: undefined, hasExif: false, hasIcc: false });

  const broken = await saveBytes(jpegBytes(200)); // the signature of a jpeg and nothing behind it
  insertPhoto(broken);
  await assert.rejects(loadForModel(broken.photoId, { db }), { code: 'DAMAGED' });
});

test('loadForModel and toOutboundPart report NOT_FOUND for a missing row or file', async () => {
  await assert.rejects(loadForModel('nope', { db }), { code: 'NOT_FOUND' });
  await assert.rejects(toOutboundPart('nope', { db }), { code: 'NOT_FOUND' });

  const saved = await saveBytes(jpegBytes());
  insertPhoto(saved);
  await fs.rm(saved.path);
  await assert.rejects(loadForModel(saved.photoId, { db }), { code: 'NOT_FOUND' });
  await assert.rejects(toOutboundPart(saved.photoId, { db }), { code: 'NOT_FOUND' });
  assert.equal(calls.length, 0);
});

test('a download over the 30 MB photo cap is rejected, by content-length and by streamed size, and nothing is stored', async () => {
  const dest = { db, homeId: HOME, dataDir: tmp };
  const big = Buffer.alloc(MAX_PHOTO_DOWNLOAD_BYTES + 1, 9);
  const half = Math.floor(big.length / 2);

  mockFetch(() => new Response(big, { status: 200 })); // content-length is set by Response
  await assert.rejects(saveInbound({ url: CDN_URL }, dest), { code: 'TOO_LARGE' });

  mockFetch(() => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(big.subarray(0, half));
      controller.enqueue(big.subarray(half));
      controller.close();
    },
  }), { status: 200 })); // no content-length: the cap is enforced while reading
  await assert.rejects(saveInbound({ url: CDN_URL }, dest), { code: 'TOO_LARGE' });

  calls = [];
  await assert.rejects(saveInbound({ url: CDN_URL, size: big.length }, dest), { code: 'TOO_LARGE' });
  assert.equal(calls.length, 0); // the size reported by Linq is checked before downloading

  const left = await fs.readdir(path.join(tmp, 'photos', HOME)).catch(() => []);
  assert.deepEqual(left, []);
});

test('a download that never finishes times out', async () => {
  globalThis.fetch = (url, init) =>
    new Promise((_, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason));
    });
  const started = Date.now();
  const keepAlive = setTimeout(() => {}, 5000); // AbortSignal.timeout does not keep the event loop alive (a real socket would)
  try {
    await assert.rejects(saveInbound({ url: CDN_URL }, { db, homeId: HOME, dataDir: tmp, timeoutMs: 40 }), { code: 'TIMEOUT' });
  } finally {
    clearTimeout(keepAlive);
  }
  assert.ok(Date.now() - started < 2000);
});

/** A response whose body keeps trickling one byte every few ms, whatever anybody aborts. `state.pulled` counts the pieces read. */
function trickle(state, { everyMs = 5, declared = null } = {}) {
  const body = new ReadableStream({
    async pull(controller) {
      await new Promise((r) => setTimeout(r, everyMs));
      state.pulled++;
      controller.enqueue(new Uint8Array([7]));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return new Response(body, { status: 200, headers: declared ? { 'content-length': String(declared) } : {} });
}

test('a server that trickles bytes and ignores the abort still ends at the deadline, and reading stops', async () => {
  const state = { pulled: 0, cancelled: false };
  mockFetch(() => trickle(state));
  const keepAlive = setTimeout(() => {}, 5000);
  const started = Date.now();
  try {
    await assert.rejects(saveInbound({ url: CDN_URL }, { db, homeId: HOME, dataDir: tmp, timeoutMs: 150 }), { code: 'TIMEOUT' });
  } finally {
    clearTimeout(keepAlive);
  }
  assert.ok(Date.now() - started < 1500, 'the wait ends at the deadline, not when the server is done');
  await new Promise((r) => setTimeout(r, 120));
  const afterwards = state.pulled;
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(state.pulled, afterwards, 'nobody keeps reading a body nobody waits for');
  assert.equal(state.cancelled, true, 'the stream was told to stop');
  assert.deepEqual(await fs.readdir(path.join(tmp, 'photos', HOME)).catch(() => []), []);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM photos').get().n, 0);
});

test('headers arrive in time but the body never does: timeout, no file', async () => {
  mockFetch(() => new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), { status: 200 }));
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    await assert.rejects(saveInbound({ url: CDN_URL }, { db, homeId: HOME, dataDir: tmp, timeoutMs: 60 }), { code: 'TIMEOUT' });
  } finally {
    clearTimeout(keepAlive);
  }
  assert.deepEqual(await fs.readdir(path.join(tmp, 'photos', HOME)).catch(() => []), []);
});

test('download errors: http status, empty body, bad url, bad home id', async () => {
  const dest = { db, homeId: HOME, dataDir: tmp };
  mockFetch(() => new Response('gone', { status: 404 }));
  await assert.rejects(saveInbound({ url: `${CDN_URL}?signature=secret` }, dest), (err) => {
    assert.equal(err.code, 'DOWNLOAD_FAILED');
    assert.doesNotMatch(err.message, /secret/); // signed query strings stay out of messages
    return true;
  });

  mockFetch(() => new Response(new Uint8Array(0), { status: 200 }));
  await assert.rejects(saveInbound({ url: CDN_URL }, dest), { code: 'DOWNLOAD_FAILED' });

  await assert.rejects(saveInbound({ url: 'http://cdn.linqapp.com/a.jpg' }, dest), { code: 'BAD_URL' });
  await assert.rejects(saveInbound({ url: 'not a url' }, dest), { code: 'BAD_URL' });
  await assert.rejects(saveInbound({}, dest), { code: 'BAD_URL' });
  await assert.rejects(saveInbound({ url: CDN_URL }, { ...dest, homeId: '../escape' }), { code: 'BAD_HOME' });
});

test('the Linq key is only sent to cdn.linqapp.com, and only after a 401 or 403', async () => {
  const bytes = jpegBytes();
  mockFetch((url, init) => (headerOf(init, 'authorization') ? new Response(bytes) : new Response('no', { status: 403 })));
  const saved = await saveInbound({ url: CDN_URL }, { db, homeId: HOME, dataDir: tmp });
  assert.equal(saved.mime, 'image/jpeg');
  assert.equal(calls.length, 2);
  assert.equal(headerOf(calls[0].init, 'authorization'), null);
  assert.equal(headerOf(calls[1].init, 'authorization'), 'Bearer test-key');

  calls = [];
  await assert.rejects(saveInbound({ url: 'https://example.com/a.jpg' }, { db, homeId: HOME, dataDir: tmp }), { code: 'DOWNLOAD_FAILED' });
  assert.equal(calls.length, 1);
  assert.equal(headerOf(calls[0].init, 'authorization'), null);
});

function linqUploadMock({ failPut = false, ids = ['att-1', 'att-2', 'att-3'] } = {}) {
  let n = 0;
  mockFetch((url, init) => {
    if (url === 'https://api.linqapp.com/api/partner/v3/attachments') {
      const id = ids[n++];
      const body = JSON.parse(init.body);
      return Response.json({
        attachment_id: id,
        upload_url: `https://uploads.linqapp.com/attachments/${id}?X-Amz-Signature=abc`,
        download_url: `https://cdn.linqapp.com/uploads/p/${id}/photo.jpg`,
        http_method: 'PUT',
        expires_at: '2026-12-14T10:45:00Z',
        required_headers: { 'Content-Type': body.content_type, 'Content-Length': String(body.size_bytes) },
      });
    }
    if (url.startsWith('https://uploads.linqapp.com/')) return failPut ? new Response('denied', { status: 403 }) : new Response(null, { status: 200 });
    throw new Error(`unexpected request ${url}`);
  });
}

test('toOutboundPart uploads once, caches the attachment id and matches the documented request shape', async () => {
  const bytes = jpegBytes(500);
  const saved = await saveBytes(bytes);
  insertPhoto(saved);

  mockFetch((url, init) => {
    if (url.endsWith('/attachments')) {
      const body = JSON.parse(init.body);
      return Response.json({
        attachment_id: 'att-1',
        upload_url: 'https://uploads.linqapp.com/attachments/att-1?X-Amz-Signature=abc',
        download_url: 'https://cdn.linqapp.com/uploads/p/att-1/x.jpg',
        http_method: 'PUT',
        expires_at: '2026-12-14T10:45:00Z',
        required_headers: { 'Content-Type': body.content_type, 'Content-Length': String(body.size_bytes) },
      });
    }
    return new Response(null, { status: 200 });
  });

  const first = await toOutboundPart(saved.photoId, { db });
  assert.deepEqual(first, { type: 'media', attachment_id: 'att-1' });
  assert.equal(calls.length, 2);

  const [create, put] = calls;
  assert.equal(create.url, 'https://api.linqapp.com/api/partner/v3/attachments');
  assert.equal(create.init.method, 'POST');
  assert.equal(headerOf(create.init, 'authorization'), 'Bearer test-key');
  assert.equal(headerOf(create.init, 'content-type'), 'application/json');
  assert.deepEqual(JSON.parse(create.init.body), {
    filename: `${saved.photoId}.jpg`,
    content_type: 'image/jpeg',
    size_bytes: bytes.length,
  });

  assert.equal(put.url, 'https://uploads.linqapp.com/attachments/att-1?X-Amz-Signature=abc');
  assert.equal(put.init.method, 'PUT');
  assert.equal(headerOf(put.init, 'content-type'), 'image/jpeg');
  assert.equal(headerOf(put.init, 'content-length'), String(bytes.length));
  assert.equal(headerOf(put.init, 'authorization'), null); // presigned url: no API key
  assert.deepEqual(Buffer.from(put.init.body), bytes);

  const second = await toOutboundPart(saved.photoId, { db });
  assert.deepEqual(second, first);
  assert.equal(calls.length, 2); // served from photo_uploads, no new request

  const row = db.prepare('SELECT attachment_id, expires_at FROM photo_uploads WHERE photo_id = ?').get(saved.photoId);
  assert.equal(row.attachment_id, 'att-1');
  assert.ok(row.expires_at > Date.now() + UPLOAD_TTL_MS - 60_000);
});

test('an expired or nearly expired cache entry is uploaded again', async () => {
  const saved = await saveBytes(jpegBytes());
  insertPhoto(saved);
  linqUploadMock();

  assert.deepEqual(await toOutboundPart(saved.photoId, { db }), { type: 'media', attachment_id: 'att-1' });
  assert.equal(calls.length, 2);

  db.prepare('UPDATE photo_uploads SET expires_at = ? WHERE photo_id = ?').run(Date.now() - 1000, saved.photoId);
  assert.deepEqual(await toOutboundPart(saved.photoId, { db }), { type: 'media', attachment_id: 'att-2' });
  assert.equal(calls.length, 4);

  // inside the safety margin counts as expired too
  db.prepare('UPDATE photo_uploads SET expires_at = ? WHERE photo_id = ?').run(Date.now() + 60_000, saved.photoId);
  assert.deepEqual(await toOutboundPart(saved.photoId, { db }), { type: 'media', attachment_id: 'att-3' });
  assert.equal(calls.length, 6);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM photo_uploads').get().n, 1);
});

test('concurrent requests for one photo share a single upload', async () => {
  const saved = await saveBytes(jpegBytes());
  insertPhoto(saved);
  linqUploadMock();
  const [a, b] = await Promise.all([toOutboundPart(saved.photoId, { db }), toOutboundPart(saved.photoId, { db })]);
  assert.deepEqual(a, b);
  assert.equal(calls.length, 2);
});

test('a failed upload throws and caches nothing', async () => {
  const saved = await saveBytes(jpegBytes());
  insertPhoto(saved);
  linqUploadMock({ failPut: true });
  await assert.rejects(toOutboundPart(saved.photoId, { db }), /403/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM photo_uploads').get().n, 0);

  linqUploadMock({ ids: ['att-9'] });
  assert.deepEqual(await toOutboundPart(saved.photoId, { db }), { type: 'media', attachment_id: 'att-9' });
});

test('the returned part never contains a url of our own', async () => {
  const saved = await saveBytes(jpegBytes());
  insertPhoto(saved);
  linqUploadMock();
  const part = await toOutboundPart(saved.photoId, { db });
  assert.deepEqual(Object.keys(part).sort(), ['attachment_id', 'type']);
  assert.equal(part.url, undefined);
});
test('documentToOutboundPart uploads the home list PDF with its own name and content type, and caches nothing', async () => {
  const pdf = Buffer.from('%PDF-1.4\n%a list\n%%EOF\n');
  linqUploadMock({ ids: ['att-pdf-1', 'att-pdf-2'] });
  const part = await documentToOutboundPart({ filename: 'home-list-2026-12-15.pdf', contentType: 'application/pdf', data: pdf });
  assert.deepEqual(part, { type: 'media', attachment_id: 'att-pdf-1' });
  const [create, put] = calls;
  assert.deepEqual(JSON.parse(create.init.body), { filename: 'home-list-2026-12-15.pdf', content_type: 'application/pdf', size_bytes: pdf.length });
  assert.equal(headerOf(put.init, 'content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(put.init.body), pdf);
  assert.equal(headerOf(put.init, 'authorization'), null);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'photo_uploads'").get().n, 0, 'no cache table is touched or made for a document');
  // asked again: a new upload, a new attachment (a list is made once and sent once)
  assert.deepEqual(await documentToOutboundPart({ filename: 'a.pdf', contentType: 'application/pdf', data: pdf }), { type: 'media', attachment_id: 'att-pdf-2' });
});

test('documentToOutboundPart refuses an empty file and reports a failed upload', async () => {
  linqUploadMock();
  await assert.rejects(documentToOutboundPart({ filename: 'a.pdf', contentType: 'application/pdf', data: new Uint8Array(0) }), /non-empty/);
  await assert.rejects(documentToOutboundPart({ filename: 'a.pdf', contentType: 'application/pdf', data: 'text' }), /non-empty/);
  assert.equal(calls.length, 0, 'nothing was sent');
  linqUploadMock({ failPut: true });
  await assert.rejects(documentToOutboundPart({ filename: 'a.pdf', contentType: 'application/pdf', data: Buffer.from('%PDF-1.4 x') }), /403/);
});

