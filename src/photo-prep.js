// Photos for the model, and the one memory budget every photo job shares.
//
// New iPhones take 24 or 48 megapixel pictures (8064 x 6048 px, 10 to 25 MB as a JPEG). The model API refuses an image
// over 10 MB of base64 or over 8000 px a side (src/model-limits.js), and a big picture is slow and costs tokens for no
// gain: the model looks at about 1600 px anyway. So the copy that goes to the model is always made here, whatever the
// size: longest side at most 1600 px, JPEG, the camera's rotation applied, every bit of metadata (GPS, camera, time)
// left out. What we store and send back to the member is a separate question, see saveInbound in src/media.js.
//
// The library is `sharp` (libvips). Why it is safe to run on photos from strangers:
//  - it works off the event loop (libuv thread pool), so a slow or broken file never blocks other messages;
//  - `limitInputPixels` refuses a decompression bomb from its header, before anything is decoded (a 167 byte PNG
//    can claim 900 million pixels); media.js checks the header size too, and only jpeg, png, gif and webp are ever
//    handed over (never TIFF, SVG, AVIF or anything else libvips can open);
//  - JPEG is decoded with shrink-on-load (libjpeg scales by 1/2, 1/4 or 1/8 while decoding), so a 48 megapixel photo
//    costs about 20 MB of memory and 250 ms, not 150 MB (measured, docs/ARCHITECTURE.md);
//  - an animated gif or webp gives its first frame, and a damaged file is an error, never a crash;
//  - a job that does not finish in SCALE_TIMEOUT_MS is given up (the thread keeps running, the caller moves on).
// sharp's prebuilt libvips reads HEIC/HEIF only when it was made with AV1 (AVIF); it has no HEVC decoder, so an
// iPhone HEIC photo cannot be read here. Linq converts HEIC to JPEG before it reaches us (src/media.js), so that case
// is rare and is answered with a clear message instead of a second image library.
//
// sharp is loaded on first use. If the native module cannot be loaded (a platform without a prebuilt binary) the
// server still starts, says so once, and photos go to the model as they came, under the old size checks.

export const MODEL_SIDE = 1600; // longest side of the copy the model sees, px
export const MODEL_QUALITY = 85;
export const STORE_SIDE = 4096; // longest side of a stored photo that was too big to keep as it came, px
export const STORE_QUALITY = 90;
export const MAX_INPUT_PIXELS = 120_000_000; // 120 MP: a 48 MP photo or a wide panorama passes, a bomb does not
export const SCALE_TIMEOUT_MS = 12_000;
let scaleTimeoutMs = SCALE_TIMEOUT_MS;
/** A photo up to this size is stored exactly as it came; a bigger one is stored scaled to STORE_SIDE (media.js). */
export const KEEP_ORIGINAL_MAX_BYTES = 10_000_000;

/** Error of the scaling step. code: TOO_MANY_PIXELS, DAMAGED or TIMEOUT. */
export class PhotoError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = 'PhotoError';
    this.code = code;
  }
}

// ---- the memory budget -----------------------------------------------------------------------------------------

/**
 * A budget of bytes that photo jobs borrow while they hold a photo in memory (download, read, scale). A job that does
 * not fit waits its turn (first come, first served), so six 20 MB photos in one message cannot all sit in memory at
 * once on a small server. A single job is never refused: its weight is capped at the whole budget.
 */
export function createMemoryGate(limitBytes) {
  const limit = Math.max(1, limitBytes);
  let used = 0;
  const waiting = [];

  function release(weight) {
    used -= weight;
    while (waiting.length > 0 && used + waiting[0].weight <= limit) {
      const next = waiting.shift();
      used += next.weight;
      next.start();
    }
  }

  return {
    /** Run `fn` once `weight` bytes are free, give them back after it settles. */
    run(weight, fn) {
      const w = Math.min(Math.max(1, Math.round(weight)), limit);
      return new Promise((resolve, reject) => {
        const start = () => Promise.resolve().then(fn).then(resolve, reject).finally(() => release(w));
        if (waiting.length === 0 && used + w <= limit) {
          used += w;
          start();
        } else {
          waiting.push({ weight: w, start });
        }
      });
    },
    get used() {
      return used;
    },
    get waiting() {
      return waiting.length;
    },
  };
}

const MB = 1024 * 1024;
// 96 MB of photo data at a time (about a fifth of a 512 MB server). PHOTO_MEMORY_MB changes it.
const envMb = Number(process.env.PHOTO_MEMORY_MB);
export const photoMemory = createMemoryGate((Number.isFinite(envMb) && envMb >= 8 ? envMb : 96) * MB);

/**
 * What a photo job may need, in bytes: the file once for the download, again for the copy read from disk and the
 * decrypted one, plus the decoder. JPEG is decoded shrunk, so little is added; the other formats are decoded whole
 * (measured: a 90 megapixel PNG needed about 90 MB).
 */
export function photoWeight(bytes, { jpeg = true } = {}) {
  const size = Number.isFinite(bytes) && bytes > 0 ? bytes : 8_000_000;
  return size * 2 + 4 * MB + (jpeg ? 0 : 48 * MB);
}

// ---- sharp -------------------------------------------------------------------------------------------------------

let loader = async () => (await import('sharp')).default;
let loaded = null;

async function loadSharp() {
  loaded ??= Promise.resolve()
    .then(loader)
    .then((sharp) => {
      sharp.concurrency(2); // libvips opens one thread per core by default; on a shared host that is 30 or more
      sharp.cache({ memory: 20, files: 0, items: 10 }); // a photo is never scaled twice, nothing to cache
      return sharp;
    })
    .catch((err) => {
      console.warn('[photos] sharp could not be loaded, photos are sent to the model as they came:', err?.code || err?.message);
      return null;
    });
  return loaded;
}

/** Tests only: use another sharp (a loader that throws: "not available"; nothing: the real one), and a shorter time limit. */
export function useSharpForTests(load, { timeoutMs } = {}) {
  loader = load ?? (async () => (await import('sharp')).default);
  loaded = null;
  scaleTimeoutMs = timeoutMs ?? SCALE_TIMEOUT_MS;
}

/**
 * Scale a jpeg, png, gif or webp picture down and give it back as a JPEG: rotation applied, no metadata, a
 * transparent background made white. A smaller picture is not enlarged.
 * @param {Buffer} input
 * @param {{side: number, quality: number}} opts longest side in px, JPEG quality
 * @returns {Promise<{data: Buffer, width: number, height: number} | null>} null when sharp is not available
 * @throws {PhotoError} TOO_MANY_PIXELS, DAMAGED (cannot be decoded, or cut short) or TIMEOUT
 */
export async function scaleToJpeg(input, { side, quality }) {
  const sharp = await loadSharp();
  if (!sharp) return null;
  let timer;
  const work = sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'truncated' })
    .rotate() // no angle: apply the EXIF orientation, then forget it
    .resize({ width: side, height: side, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality })
    .toBuffer({ resolveWithObject: true });
  work.catch(() => {}); // after a timeout the job may still fail: nobody is waiting for it any more
  const watchdog = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new PhotoError('TIMEOUT', 'scaling a photo took too long')), scaleTimeoutMs);
  });
  try {
    const { data, info } = await Promise.race([work, watchdog]);
    return { data, width: info.width, height: info.height };
  } catch (err) {
    if (err instanceof PhotoError) throw err;
    // The text of a libvips error names a format or a limit, never the content of the picture.
    const message = String(err?.message ?? '');
    throw new PhotoError(/pixel limit/i.test(message) ? 'TOO_MANY_PIXELS' : 'DAMAGED', message.split('\n')[0].slice(0, 200), { cause: err });
  } finally {
    clearTimeout(timer);
  }
}

/** The copy for the model: 1600 px, JPEG. */
export const scaleForModel = (input) => scaleToJpeg(input, { side: MODEL_SIDE, quality: MODEL_QUALITY });

/** The copy to keep when the original is too big to keep: 4096 px, JPEG. */
export const scaleForStorage = (input) => scaleToJpeg(input, { side: STORE_SIDE, quality: STORE_QUALITY });
