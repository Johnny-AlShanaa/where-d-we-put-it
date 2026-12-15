// Photo files on disk. With DATA_KEY a photo is written encrypted (AES-256-GCM, see crypto.js) as
// `<name>.enc`; without it, as before. Every reader goes through `readPhotoBytes`, which decrypts in
// memory: a decrypted copy is never written anywhere.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cryptoOf, DataKeyError } from './crypto.js';

export const ENCRYPTED_PHOTO_EXT = '.enc';
export const isEncryptedPhotoPath = (file) => typeof file === 'string' && file.endsWith(ENCRYPTED_PHOTO_EXT);

/** Where a new photo goes: the plain path, or the same name with `.enc` when this database has a key. */
export const photoPathFor = (db, plainPath) => (cryptoOf(db)?.fc ? `${plainPath}${ENCRYPTED_PHOTO_EXT}` : plainPath);

/**
 * Write a photo to its final place, atomically (a temporary file next to it, then a rename). With a key the
 * bytes are encrypted first, so the plain photo never touches the disk.
 * @returns {Promise<string>} the path that was written (ends with `.enc` when encrypted)
 */
export async function writePhotoFile(db, { photoId, plainPath, bytes }) {
  const finalPath = photoPathFor(db, plainPath);
  const fc = cryptoOf(db)?.fc;
  const body = fc ? fc.sealBytes(photoId, bytes) : bytes;
  const tmpPath = `${finalPath}.${crypto.randomUUID()}.tmp`;
  try {
    await fs.writeFile(tmpPath, body, { flag: 'wx', mode: 0o600 });
    await fs.rename(tmpPath, finalPath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
  return finalPath;
}

/**
 * The plain bytes of a stored photo, decrypted in memory when the file is encrypted.
 * Throws the file system error for a missing file, and a DataKeyError (DATA_KEY_MISSING, DECRYPT_FAILED)
 * when an encrypted file cannot be opened.
 * @param {object} db the database the photo row lives in (it holds the key)
 * @param {{id: string, path: string}} photo
 * @returns {Promise<Buffer>}
 */
export async function readPhotoBytes(db, photo) {
  const raw = await fs.readFile(photo.path);
  if (!isEncryptedPhotoPath(photo.path)) return raw;
  const fc = cryptoOf(db)?.fc;
  if (!fc) throw new DataKeyError('DATA_KEY_MISSING', 'a photo is encrypted but DATA_KEY is not set');
  return fc.openBytes(photo.id, raw);
}

/**
 * Startup step with a key: encrypt every plain photo file that a photos row points to. For each file the
 * `.enc` file is written first, then all rows are updated in one transaction, and only after that commit
 * are the plain files removed (their bytes overwritten with zeros first, best effort). Safe to repeat: a
 * crash in between leaves the plain file and the row as they were, and the next start does it again.
 * @param {object} d the open database
 * @param {{fc: object, prepare: Function}} ctx
 * @param {(d: object, fn: () => void) => void} tx the store's transaction helper
 * @returns {number} how many photos were encrypted
 */
export function encryptExistingPhotos(d, ctx, tx) {
  const rows = ctx.prepare("SELECT id, path FROM photos WHERE path NOT LIKE '%.enc'").all();
  const done = [];
  for (const row of rows) {
    let plain;
    try {
      plain = readFileSync(row.path);
    } catch {
      continue; // the file is gone: nothing to protect, and the row stays as it is
    }
    const target = `${row.path}${ENCRYPTED_PHOTO_EXT}`;
    const tmp = `${target}.${crypto.randomUUID()}.tmp`;
    try {
      writeFileSync(tmp, ctx.fc.sealBytes(row.id, plain), { flag: 'wx', mode: 0o600 });
      renameSync(tmp, target);
    } catch {
      rmSync(tmp, { force: true });
      continue; // could not write it (disk, rights): the plain file stays, the next start tries again
    }
    done.push({ id: row.id, from: row.path, to: target });
  }
  if (done.length === 0) return 0;
  tx(d, () => {
    const update = ctx.prepare('UPDATE photos SET path = ? WHERE id = ?');
    for (const p of done) update.run(p.to, p.id);
  });
  for (const p of done) {
    try {
      const size = statSync(p.from).size;
      writeFileSync(p.from, Buffer.alloc(size)); // best effort: not a guarantee on every file system
    } catch {
      // the plain file is removed below anyway
    }
    rmSync(p.from, { force: true });
  }
  return done.length;
}
