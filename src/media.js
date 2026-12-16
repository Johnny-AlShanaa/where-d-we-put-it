// Media module: photos in (download from Linq, store privately) and out (Linq attachment upload).
//
// What the Linq docs say (read 2026-12-14):
//
// Pre-upload an attachment
//   POST https://api.linqapp.com/api/partner/v3/attachments, Bearer API key, JSON body
//   { filename, content_type, size_bytes }. size_bytes max 104857600 (100 MB). content_type is an
//   enum: image/jpeg, png, gif, heic, heif, tiff, bmp, webp, ... plus video, audio and documents.
//   (The prose says WebP is unsupported while the enum lists image/webp: unresolved, see report.)
//   Response: { attachment_id, upload_url, download_url, http_method: 'PUT', expires_at, required_headers }.
//   upload_url is presigned and valid 15 minutes (expires_at is that moment, not the attachment's).
//   Then PUT the raw bytes (no JSON, no multipart) to upload_url with required_headers exactly as
//   returned (typically Content-Type and Content-Length); the body must be exactly size_bytes long.
//   Docs: https://docs.linqapp.com/channel/imessage/api/resources/attachments/methods/create/index.md
//         https://docs.linqapp.com/channel/imessage/guides/messaging/attachments/index.md
//
// Send a pre-uploaded file
//   Message part { type: 'media', attachment_id }. MIME type is inferred server side. Pre-uploaded
//   attachments are exempt from the 40-parts cap of public-URL media (100 parts per message overall).
//   A send right after the upload can fail with error 2007 "attachment not ready" (HTTP 404):
//   wait a few seconds and retry.
//   Docs: https://docs.linqapp.com/channel/imessage/guides/messaging/sending-messages/index.md
//         https://docs.linqapp.com/channel/imessage/error/codes/2xxx/2007/index.md
//
// How long an attachment_id stays valid
//   Default (persistent tier): until DELETE /v3/attachments/{id}; it never expires on its own.
//   Ephemeral tier (opt in through Linq support): bytes removed about 24 to 48 hours after upload.
//   We cannot see which tier the account is on, so the cache below assumes the shorter case.
//
// Inbound media
//   A media part carries id, url, mime_type, size_bytes, filename. The url points to cdn.linqapp.com.
//   Persistent tier: long-lived URL that does not expire. Ephemeral tier: pre-signed URL with a
//   15 minute TTL (fresh one via GET /v3/attachments/{id}). Zero-day-retention lines: single use,
//   a second download gives 404 (code 2003). So the "about 24 h" belief is wrong in both directions.
//   The docs do NOT say whether the CDN download needs an Authorization header; the 2026-02-03
//   webhook examples show a ?signature= query on the url, which suggests none. We download without
//   the key first, and retry once with the Bearer key only on 401/403 and only for cdn.linqapp.com.
//   iMessage HEIC, HEIF and TIFF arrive already converted to JPEG, so HEIC should be rare inbound. The guide says
//   so in as many words: "On iMessage lines, inbound HEIC, HEIF, TIFF and CAF media is converted before it reaches
//   you" (mime_type image/jpeg, filename ending .jpeg, size_bytes the converted size). It names no limit for the size
//   of an inbound file and says nothing about Live Photos. When a HEIC does arrive (another line type, a file sent as
//   a file) we cannot read it: sharp's prebuilt libvips has no HEVC decoder (src/photo-prep.js). It is stored, kept
//   for the member's words, and the member is told how to send it so that it works (src/agent.js).
//   Docs: https://docs.linqapp.com/channel/imessage/guides/messaging/attachments/index.md
//         https://docs.linqapp.com/channel/imessage/guides/platform/zero-day-retention/index.md
//         https://docs.linqapp.com/channel/imessage/guides/webhooks/events/index.md
//
// Photos are private: files live under DATA_DIR/photos and we never build a public URL for them. With DATA_KEY
// (and the `db` that holds it passed in) a new photo is written encrypted, as <name>.enc, and every reader
// below decrypts in memory: a plain copy is never written to disk (src/core/photo-files.js).
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { uploadAttachment } from './linq.js';
import { readPhotoBytes, writePhotoFile } from './core/photo-files.js';
import { b64Size, MAX_IMAGE_B64, MAX_IMAGE_SIDE } from './model-limits.js';
import {
  KEEP_ORIGINAL_MAX_BYTES,
  MAX_INPUT_PIXELS,
  PhotoError,
  photoMemory,
  photoWeight,
  scaleForModel,
  scaleForStorage,
} from './photo-prep.js';

/** The cap of the generic download (voice audio uses it too). Photos have their own, higher one below. */
export const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024;
/**
 * The most a photo may weigh when it arrives. A 48 megapixel iPhone JPEG is 15 to 25 MB, so the old 10 MB cap refused
 * ordinary photos. A photo over KEEP_ORIGINAL_MAX_BYTES is scaled down before it is stored (saveInbound).
 */
export const MAX_PHOTO_DOWNLOAD_BYTES = 30_000_000;
export const DOWNLOAD_TIMEOUT_MS = 15_000;
// Cached attachment ids are trusted for 20 h (ephemeral tier removes bytes after 24 h at the earliest)
// and are not reused in the last 10 minutes of that window.
export const UPLOAD_TTL_MS = 20 * 60 * 60 * 1000;
export const UPLOAD_SAFETY_MS = 10 * 60 * 1000;

const TYPES = {
  jpeg: { mime: 'image/jpeg', ext: 'jpg', isImage: true },
  png: { mime: 'image/png', ext: 'png', isImage: true },
  gif: { mime: 'image/gif', ext: 'gif', isImage: true },
  webp: { mime: 'image/webp', ext: 'webp', isImage: true },
  heic: { mime: 'image/heic', ext: 'heic', isImage: true },
  heif: { mime: 'image/heif', ext: 'heif', isImage: true },
  unknown: { mime: 'application/octet-stream', ext: 'bin', isImage: false },
};

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs']);
const HEIF_BRANDS = new Set(['mif1', 'msf1', 'heif']);
const AVIF_BRANDS = new Set(['avif', 'avis']);

// Errors carry a string `code` (NOT_FOUND, NEEDS_CONVERSION, TOO_LARGE, TIMEOUT, DOWNLOAD_FAILED, ...).
class MediaError extends Error {
  constructor(code, message, cause) {
    super(message, cause ? { cause } : undefined);
    this.name = 'MediaError';
    this.code = code;
  }
}

function fail(code, message, cause) {
  return new MediaError(code, message, cause);
}

/**
 * Detect the real file type from magic bytes (the mime type a sender claims is never trusted).
 * @param {Buffer} buf
 * @returns {{mime: string, ext: string, isImage: boolean}}
 */
export function detectType(buf) {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return TYPES.jpeg;
  if (buf.length >= 8 && buf.subarray(0, 8).equals(PNG_SIGNATURE)) return TYPES.png;
  if (buf.length >= 6) {
    const sig = buf.toString('latin1', 0, 6);
    if (sig === 'GIF87a' || sig === 'GIF89a') return TYPES.gif;
  }
  if (buf.length >= 12) {
    if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return TYPES.webp;
    if (buf.toString('latin1', 4, 8) === 'ftyp') {
      const boxSize = buf.readUInt32BE(0);
      const end = Math.min(buf.length, boxSize >= 16 ? boxSize : 64, 256);
      const brands = [buf.toString('latin1', 8, 12)];
      for (let i = 16; i + 4 <= end; i += 4) brands.push(buf.toString('latin1', i, i + 4));
      if (brands.some((b) => HEIC_BRANDS.has(b))) return TYPES.heic;
      if (brands.some((b) => AVIF_BRANDS.has(b))) return TYPES.unknown;
      if (brands.some((b) => HEIF_BRANDS.has(b))) return TYPES.heif;
    }
  }
  return TYPES.unknown;
}

function isLinqCdn(url) {
  return url.hostname === 'cdn.linqapp.com';
}

/**
 * The body, at most maxBytes. When the server said how long it is (`expected`), one buffer of that size is filled
 * in place: a 25 MB photo is 25 MB in memory, not 50 MB while the pieces are joined. When `signal` aborts (the deadline),
 * reading stops at the next piece, so a server that keeps trickling bytes cannot keep this loop alive.
 */
async function readCapped(res, maxBytes, expected = null, signal = null) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const whole = Buffer.from(await res.arrayBuffer());
    if (whole.length > maxBytes) throw fail('TOO_LARGE', `download is larger than ${maxBytes} bytes`);
    return whole;
  }
  const reader = res.body.getReader();
  let chunks = [];
  let buffer = Number.isSafeInteger(expected) && expected > 0 && expected <= maxBytes ? Buffer.allocUnsafe(expected) : null;
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (signal?.aborted) {
      await reader.cancel().catch(() => {});
      throw fail('TIMEOUT', 'download was cut off at its deadline');
    }
    if (total + value.length > maxBytes) {
      await reader.cancel().catch(() => {});
      throw fail('TOO_LARGE', `download is larger than ${maxBytes} bytes`);
    }
    if (buffer && total + value.length <= buffer.length) {
      buffer.set(value, total);
    } else {
      // No length given, or the server sent more than it said: collect the pieces instead.
      if (buffer) chunks = [buffer.subarray(0, total)];
      buffer = null;
      chunks.push(value);
    }
    total += value.length;
  }
  return buffer ? buffer.subarray(0, total) : Buffer.concat(chunks);
}

export async function download(rawUrl, { timeoutMs, maxBytes }) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw fail('BAD_URL', 'media part has no valid url');
  }
  if (url.protocol !== 'https:') throw fail('BAD_URL', 'media url must be https');

  // Error messages carry the host only: media urls can hold signed query strings.
  // The deadline covers the whole download, the body included, and it is enforced twice: the request is aborted, and
  // the wait ends at the deadline even if a body stream ignores the abort (a server that trickles bytes forever).
  const ac = new AbortController();
  const signal = ac.signal;
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      ac.abort();
      reject(fail('TIMEOUT', `download from ${url.host} timed out after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  const work = (async () => {
    try {
      let res = await fetch(url, { headers: { Accept: '*/*' }, signal });
      if ((res.status === 401 || res.status === 403) && isLinqCdn(url) && process.env.LINQ_API_KEY) {
        await res.body?.cancel?.().catch(() => {});
        res = await fetch(url, { headers: { Accept: '*/*', Authorization: `Bearer ${process.env.LINQ_API_KEY}` }, signal });
      }
      if (!res.ok) {
        await res.body?.cancel?.().catch(() => {});
        throw fail('DOWNLOAD_FAILED', `download from ${url.host} -> HTTP ${res.status}`);
      }
      const declared = Number(res.headers.get('content-length'));
      if (Number.isFinite(declared) && declared > maxBytes) {
        await res.body?.cancel?.().catch(() => {});
        throw fail('TOO_LARGE', `download is ${declared} bytes, limit ${maxBytes}`);
      }
      const buf = await readCapped(res, maxBytes, Number.isFinite(declared) ? declared : null, signal);
      if (buf.length === 0) throw fail('DOWNLOAD_FAILED', `download from ${url.host} was empty`);
      return buf;
    } catch (err) {
      if (err instanceof MediaError) throw err;
      if (err.name === 'TimeoutError' || err.name === 'AbortError') {
        throw fail('TIMEOUT', `download from ${url.host} timed out after ${timeoutMs} ms`, err);
      }
      throw fail('DOWNLOAD_FAILED', `download from ${url.host} failed: ${err.message}`, err);
    }
  })();
  work.catch(() => {}); // after the deadline the work may still fail: nobody is waiting for it any more
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

/** The formats we hand to the scaling step. TIFF, SVG, AVIF and the rest are never opened, whatever the sender claims. */
const SCALABLE = new Set([TYPES.jpeg, TYPES.png, TYPES.gif, TYPES.webp]);

/** What a PhotoError (src/photo-prep.js) means for the caller: a MediaError with a code the agent can name. */
function scaleFailure(err, what) {
  if (!(err instanceof PhotoError)) return err;
  if (err.code === 'TOO_MANY_PIXELS') return fail('TOO_LARGE', `${what} has more than ${MAX_INPUT_PIXELS} pixels`, err);
  if (err.code === 'TIMEOUT') return fail('TIMEOUT', `${what} took too long to scale`, err);
  return fail('DAMAGED', `${what} could not be decoded`, err);
}

/** The pixel count in the header of a picture, or 0 when it is not readable there. Nothing is decoded. */
function pixelsOf(buf) {
  const size = imageDimensions(buf);
  return size ? size.width * size.height : 0;
}

/**
 * Download an inbound media part and store it privately.
 * Does not touch the photos table: the caller inserts the row from the returned fields.
 * Non-image files are stored too (isImage false); the caller may remove them with discardSaved.
 *
 * What is stored: the file exactly as it came, up to KEEP_ORIGINAL_MAX_BYTES (10 MB, the old cap, so everything that
 * worked before is kept byte for byte, with its metadata, and is sent back to the member as it was). A bigger
 * jpeg, png, gif or webp (a 24 or 48 megapixel iPhone photo is 12 to 25 MB) is stored as a JPEG of at most 4096 px
 * on the longest side, rotated upright and without metadata: it is still sharp on any phone screen and about 3 MB
 * instead of 20 MB on the disk, in every upload back to Linq and in the PDF of the home. The model gets a
 * 1600 px copy in every case (loadForModel).
 * @param {{id?: string, url: string, mime?: string, size?: number, filename?: string}} part from linq.parseInbound
 * @param {{db?: unknown, homeId: string, dataDir: string, timeoutMs?: number, maxBytes?: number}} opts
 *   db: the database that will hold the photo row. With a key it decides that the file is written encrypted.
 * @returns {Promise<{photoId: string, path: string, mime: string, size: number, isImage: boolean}>}
 */
export async function saveInbound(part, { db, homeId, dataDir, timeoutMs = DOWNLOAD_TIMEOUT_MS, maxBytes = MAX_PHOTO_DOWNLOAD_BYTES } = {}) {
  if (!part?.url) throw fail('BAD_URL', 'media part has no url');
  if (!dataDir) throw new Error('saveInbound: dataDir is required');
  if (typeof homeId !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(homeId)) throw fail('BAD_HOME', 'saveInbound: invalid homeId');
  if (Number.isFinite(part.size) && part.size > maxBytes) {
    throw fail('TOO_LARGE', `media part reports ${part.size} bytes, limit ${maxBytes}`);
  }

  // A photo in memory counts against the shared budget from the download until it is written (src/photo-prep.js).
  return photoMemory.run(photoWeight(part.size), async () => {
    const buf = await download(part.url, { timeoutMs, maxBytes });
    const type = detectType(buf);

    let bytes = buf;
    let kept = type;
    if (SCALABLE.has(type) && buf.length > KEEP_ORIGINAL_MAX_BYTES) {
      if (pixelsOf(buf) > MAX_INPUT_PIXELS) throw fail('TOO_LARGE', `photo has more than ${MAX_INPUT_PIXELS} pixels`);
      try {
        const small = await scaleForStorage(buf);
        if (small) {
          bytes = small.data;
          kept = TYPES.jpeg;
        }
      } catch (err) {
        throw scaleFailure(err, 'photo');
      }
    }

    const photoId = crypto.randomUUID();
    const dir = path.resolve(dataDir, 'photos', homeId);
    await fs.mkdir(dir, { recursive: true });
    const stored = await writePhotoFile(db, { photoId, plainPath: path.join(dir, `${photoId}.${kept.ext}`), bytes });
    return { photoId, path: stored, mime: kept.mime, size: bytes.length, isImage: kept.isImage };
  });
}

/** Remove a file written by saveInbound that the caller decided not to keep. */
export async function discardSaved(saved) {
  if (saved?.path) await fs.rm(saved.path, { force: true });
}

function getPhotoRow(db, photoId) {
  const row = db.prepare('SELECT id, home_id, path, mime, size FROM photos WHERE id = ?').get(photoId);
  if (!row) throw fail('NOT_FOUND', `photo ${photoId} not found`);
  return row;
}

async function readPhotoFile(db, row) {
  try {
    return await readPhotoBytes(db, row);
  } catch (err) {
    if (err.code === 'ENOENT') throw fail('NOT_FOUND', `file of photo ${row.id} is missing`, err);
    throw err;
  }
}

/**
 * The pixel size written in the header of a jpeg, png, gif or webp file, or null when it cannot be read
 * (any other format, or a damaged header). Nothing is decoded.
 * @param {Buffer} buf
 * @returns {{width: number, height: number} | null}
 */
export function imageDimensions(buf) {
  try {
    const type = detectType(buf);
    if (type === TYPES.png && buf.length >= 24) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
    if (type === TYPES.gif && buf.length >= 10) return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
    if (type === TYPES.jpeg) {
      // Walk the marker segments up to the start-of-frame one, which holds the size.
      let i = 2;
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff || buf[i + 1] === 0xff) {
          i++;
          continue;
        }
        const marker = buf[i + 1];
        if (marker === 0xda || marker === 0xd9) return null; // picture data or the end, and no frame header before it
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
          i += 2; // markers with no length
          continue;
        }
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
        }
        i += 2 + buf.readUInt16BE(i + 2);
      }
      return null;
    }
    if (type === TYPES.webp && buf.length >= 30) {
      const kind = buf.toString('latin1', 12, 16);
      if (kind === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
      if (kind === 'VP8L') {
        const bits = buf.readUInt32LE(21);
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >> 14) & 0x3fff) };
      }
      if (kind === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    }
  } catch {
    /* a short or damaged file: no size */
  }
  return null;
}

/**
 * The copy of a stored photo the model looks at: JPEG, longest side at most 1600 px, upright, no metadata. It is
 * always made here (src/photo-prep.js), whatever the size of the original, so the size limits of the model API
 * (src/model-limits.js) are never the reason a photo fails.
 * Errors (all with a string `code`): NOT_FOUND (a missing row or file); NEEDS_CONVERSION (HEIC and HEIF: sharp's
 * libvips cannot decode HEVC); UNSUPPORTED_TYPE (not a jpeg, png, gif or webp); TOO_LARGE (more than 120 megapixels,
 * read from the header, nothing decoded); DAMAGED (cannot be decoded, or cut short); TIMEOUT.
 * Without sharp (the native module could not be loaded) the photo is passed on as it is, under the API's own size
 * limits: TOO_LARGE_FOR_MODEL as before.
 * @returns {Promise<{data: Buffer, mime: string}>}
 */
export async function loadForModel(photoId, { db }) {
  const row = getPhotoRow(db, photoId);
  return photoMemory.run(photoWeight(row.size, { jpeg: row.mime === 'image/jpeg' }), async () => {
    const data = await readPhotoFile(db, row);
    const sniffed = detectType(data);
    if (sniffed === TYPES.heic || sniffed === TYPES.heif) {
      throw fail('NEEDS_CONVERSION', `photo ${photoId} is ${sniffed.mime}, which cannot be decoded here`);
    }
    if (!SCALABLE.has(sniffed)) throw fail('UNSUPPORTED_TYPE', `photo ${photoId} is not an image the model accepts`);
    if (pixelsOf(data) > MAX_INPUT_PIXELS) throw fail('TOO_LARGE', `photo ${photoId} has more than ${MAX_INPUT_PIXELS} pixels`);

    let scaled;
    try {
      scaled = await scaleForModel(data);
    } catch (err) {
      throw scaleFailure(err, `photo ${photoId}`);
    }
    if (scaled) return { data: scaled.data, mime: 'image/jpeg' };

    // sharp is not available: the old way, the photo as it is, if the API would take it.
    if (b64Size(data.length) > MAX_IMAGE_B64) throw fail('TOO_LARGE_FOR_MODEL', `photo ${photoId} is too large for the model`);
    const size = imageDimensions(data);
    if (size && (size.width > MAX_IMAGE_SIDE || size.height > MAX_IMAGE_SIDE)) {
      throw fail('TOO_LARGE_FOR_MODEL', `photo ${photoId} has more than ${MAX_IMAGE_SIDE} px on a side`);
    }
    return { data, mime: sniffed.mime };
  });
}

const cacheReady = new WeakSet();
const inFlight = new WeakMap();

function ensureCacheTable(db) {
  if (cacheReady.has(db)) return;
  db.exec(
    'CREATE TABLE IF NOT EXISTS photo_uploads (photo_id TEXT PRIMARY KEY, attachment_id TEXT, expires_at INTEGER)',
  );
  cacheReady.add(db);
}

/**
 * Turn a stored photo into a Linq media part. The file is uploaded once and the attachment id is
 * cached in photo_uploads (expires_at in epoch ms) until shortly before it may expire.
 * @param {string} photoId
 * @param {{db: import('node:sqlite').DatabaseSync, now?: number, ttlMs?: number}} opts
 * @returns {Promise<{type: 'media', attachment_id: string}>}
 */
export async function toOutboundPart(photoId, { db, now = Date.now(), ttlMs = UPLOAD_TTL_MS }) {
  const row = getPhotoRow(db, photoId);
  ensureCacheTable(db);

  const cached = db.prepare('SELECT attachment_id, expires_at FROM photo_uploads WHERE photo_id = ?').get(photoId);
  if (cached?.attachment_id && cached.expires_at > now + UPLOAD_SAFETY_MS) {
    return { type: 'media', attachment_id: cached.attachment_id };
  }

  let pending = inFlight.get(db);
  if (!pending) inFlight.set(db, (pending = new Map()));
  let upload = pending.get(photoId);
  if (!upload) {
    upload = (async () => {
      const data = await readPhotoFile(db, row);
      const sniffed = detectType(data);
      const contentType = sniffed.isImage ? sniffed.mime : row.mime || sniffed.mime;
      const { attachmentId } = await uploadAttachment({
        filename: `${photoId}${sniffed.isImage ? `.${sniffed.ext}` : path.extname(row.path.replace(/\.enc$/, ''))}`,
        contentType,
        data,
      });
      db.prepare('INSERT OR REPLACE INTO photo_uploads (photo_id, attachment_id, expires_at) VALUES (?, ?, ?)').run(
        photoId,
        attachmentId,
        now + ttlMs,
      );
      return attachmentId;
    })().finally(() => pending.delete(photoId));
    pending.set(photoId, upload);
  }
  return { type: 'media', attachment_id: await upload };
}

/**
 * Upload a file we made ourselves (the home list PDF, the picture of the house: image/jpeg or image/png) to Linq and
 * turn it into a media part. Unlike photos, nothing is cached: a list is made once and sent once.
 * @param {{filename: string, contentType: string, data: Buffer|Uint8Array}} file
 * @returns {Promise<{type: 'media', attachment_id: string}>}
 */
export async function documentToOutboundPart({ filename, contentType, data }) {
  const { attachmentId } = await uploadAttachment({ filename, contentType, data });
  return { type: 'media', attachment_id: attachmentId };
}
