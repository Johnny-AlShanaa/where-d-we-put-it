// Real pictures made on the spot for the photo tests: a picture of any size, a rotated phone photo, a cut-off file, a
// file that claims a huge size, text with a picture's name. Nothing is read from disk and nothing comes from the
// network. sharp makes them, so they are what a phone would send as far as the decoder can tell.
import zlib from 'node:zlib';

const { default: sharp } = await import('sharp');

/** A flat picture of `width` x `height` pixels. Flat pictures are tiny as files and fast to make, even at 90 megapixels. */
async function flat(width, height, channels = 3, background = '#6a8caf') {
  return sharp({ create: { width, height, channels, background } });
}

/**
 * A JPEG. `orientation` is the EXIF orientation a phone writes (6 = the phone was held upright, the pixels are on their
 * side). `comment` is put into a JPEG comment segment, so a test can see whether it survives (metadata must not).
 */
export async function makeJpeg({ width = 64, height = 48, quality = 85, orientation = 0, comment = '', exifText = '', background } = {}) {
  let pipe = (await flat(width, height, 3, background)).jpeg({ quality });
  if (orientation || exifText) pipe = pipe.withMetadata({ ...(orientation ? { orientation } : {}), ...(exifText ? { exif: { IFD0: { ImageDescription: exifText } } } : {}) });
  const buf = await pipe.toBuffer();
  if (!comment) return buf;
  const text = Buffer.from(comment);
  const segment = Buffer.concat([Buffer.from([0xff, 0xfe, (text.length + 2) >> 8, (text.length + 2) & 0xff]), text]);
  return Buffer.concat([buf.subarray(0, 2), segment, buf.subarray(2)]);
}

/** A JPEG of noise: it does not compress, so the file is big (`megabytes` MB is reached by the size of the picture). */
export async function makeNoisyJpeg({ width = 4000, height = 3000, quality = 92, orientation = 0 } = {}) {
  const raw = Buffer.alloc(width * height * 3);
  let seed = 12345;
  for (let i = 0; i < raw.length; i++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    raw[i] = (seed >> 16) & 0xff;
  }
  let pipe = sharp(raw, { raw: { width, height, channels: 3 } }).jpeg({ quality });
  if (orientation) pipe = pipe.withMetadata({ orientation });
  return pipe.toBuffer();
}

export async function makePng({ width = 64, height = 48 } = {}) {
  return (await flat(width, height)).png().toBuffer();
}

export async function makeWebp({ width = 64, height = 48 } = {}) {
  return (await flat(width, height)).webp().toBuffer();
}

export async function makeGif({ width = 64, height = 48 } = {}) {
  return (await flat(width, height)).gif().toBuffer();
}

/** A picture with a red left half and a blue right half, so a test can tell which way up the pixels are after scaling. */
export async function makeTwoColour({ width = 200, height = 100, orientation = 0 } = {}) {
  const left = await sharp({ create: { width: width / 2, height, channels: 3, background: '#ff0000' } }).png().toBuffer();
  let pipe = sharp({ create: { width, height, channels: 3, background: '#0000ff' } }).composite([{ input: left, left: 0, top: 0 }]).jpeg({ quality: 95 });
  if (orientation) pipe = pipe.withMetadata({ orientation });
  return pipe.toBuffer();
}

/** The first `part` of a file (0 to 1): a download that stopped early. */
export const truncated = (buf, part = 0.5) => buf.subarray(0, Math.floor(buf.length * part));

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([length, body, crc]);
}

/** A PNG of a few hundred bytes whose header says `width` x `height`: what a decompression bomb looks like. */
export function pngClaiming(width, height) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8; // 8 bits
  header[9] = 2; // colour
  const data = zlib.deflateSync(Buffer.alloc(width * 3 + 1));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), pngChunk('IHDR', header), pngChunk('IDAT', data), pngChunk('IEND', Buffer.alloc(0))]);
}

/** A real JPEG whose frame header was changed to say `width` x `height`. */
export async function jpegClaiming(width, height) {
  const buf = Buffer.from(await makeJpeg());
  for (let i = 2; i < buf.length - 9; i++) {
    if (buf[i] === 0xff && (buf[i + 1] === 0xc0 || buf[i + 1] === 0xc2)) {
      buf.writeUInt16BE(height, i + 5);
      buf.writeUInt16BE(width, i + 7);
      return buf;
    }
  }
  throw new Error('no frame header in the test picture');
}

/** Text, a PDF and an SVG under the name of a picture: not one of them is a photo. */
export const notPictures = {
  text: Buffer.from('this is just some text, not a picture at all, the keys are in the drawer\n'.repeat(5)),
  pdf: Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n'),
  svg: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100"><rect width="100" height="100" fill="red"/></svg>'),
};

/** The start of an iPhone HEIC file (the ftyp box with the heic brand): enough for the type check, not decodable. */
export function heicLike(size = 400) {
  const head = Buffer.alloc(24);
  head.writeUInt32BE(24, 0);
  head.write('ftypheic', 4, 'latin1');
  head.write('mif1heic', 16, 'latin1');
  return Buffer.concat([head, Buffer.alloc(Math.max(size - 24, 0), 3)]);
}

/** Width and height of a picture (after any rotation is applied: `autoOrient`), and whether it carries metadata. */
export async function inspect(buf) {
  const meta = await sharp(buf).metadata();
  return { width: meta.width, height: meta.height, format: meta.format, orientation: meta.orientation, hasExif: Boolean(meta.exif), hasIcc: Boolean(meta.icc) };
}

/** The colour of one pixel as [r, g, b]. */
export async function pixelAt(buf, x, y) {
  const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true });
  const i = (y * info.width + x) * info.channels;
  return [data[i], data[i + 1], data[i + 2]];
}
