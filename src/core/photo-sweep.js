// Photos nothing points to any more: a message that failed after its photos were stored, a photo the model
// looked at but the answer did not use, a picture that turned out to be broken, a question that ran out. They sit in
// the `photos` table and on the disk for nothing, and a photo is private data (docs/PRIVACY.md), so it must not stay.
//
// Two ways in, one rule:
//  - `sweepPhotos(db, {dataDir, ids})` right after a message, for the photos that message stored (src/agent.js);
//  - `startPhotoSweep` at start and every few hours, for everything that is old enough and for files on the disk that
//    no row knows (a crash between writing the file and writing the row).
// The rule is conservative. A photo is kept when ANY of these still points to it:
//  - an item, whatever its state: a deleted item stays in the table and "undo" brings it back;
//  - an open question (a `pending` row younger than the 30 minutes it lives), of any kind, in any payload shape;
//  - an undo step (`undo_log`).
// The last two are searched as text for the photo id (a UUID), so a payload shape that does not exist yet is covered
// too. A photo younger than PHOTO_GRACE_MS is never touched by the periodic sweep (a message may still be working
// on it). Nothing is logged but counts.
import { readdir, rm, rmdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { transaction } from '../store.js';
import { PENDING_TTL_MS } from './items.js';

export const PHOTO_GRACE_MS = 60 * 60 * 1000;
export const PHOTO_SWEEP_EVERY_MS = 6 * 60 * 60 * 1000;

const hasTable = (db, name) => Boolean(db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));

/** The photo ids that something still points to, as one lookup: `isUsed(id)`. */
function usage(db, now, pendingTtlMs) {
  const byItem = new Set(
    db
      .prepare('SELECT DISTINCT photo_id FROM items WHERE photo_id IS NOT NULL')
      .all()
      .map((r) => r.photo_id),
  );
  // Encrypted columns are read back as plain text by the statement, so this works with and without DATA_KEY.
  const texts = [
    ...db
      .prepare('SELECT payload, created_at FROM pending')
      .all()
      .filter((r) => now - r.created_at <= pendingTtlMs)
      .map((r) => String(r.payload ?? '')),
    ...db
      .prepare('SELECT inverse FROM undo_log')
      .all()
      .map((r) => String(r.inverse ?? '')),
  ];
  const blob = texts.join('\n');
  return (id) => byItem.has(id) || blob.includes(id);
}

/** Delete a photo file (never anything outside dataDir/photos) and, when it is the last one, the empty folder. */
async function removeFile(file, root) {
  const abs = path.resolve(file);
  if (!abs.startsWith(root)) return false;
  try {
    await rm(abs, { force: true });
    await rmdir(path.dirname(abs)).catch(() => {}); // only works while the folder is empty
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove the photos nothing points to.
 * @param {object} db
 * @param {{dataDir?: string, ids?: string[] | null, graceMs?: number, now?: number, pendingTtlMs?: number}} [opts]
 *   ids: look only at these photos (the ones one message just stored): no age limit, no scan of the folders.
 *   Without ids: every photo older than graceMs, and the stray files on the disk older than graceMs.
 *   Without dataDir only the rows go.
 * @returns {Promise<{photos: number, files: number}>} photos removed (row and file), stray files removed
 */
export async function sweepPhotos(db, { dataDir, ids = null, graceMs = PHOTO_GRACE_MS, now = Date.now(), pendingTtlMs = PENDING_TTL_MS } = {}) {
  const out = { photos: 0, files: 0 };
  const only = Array.isArray(ids) ? new Set(ids.filter((id) => typeof id === 'string' && id)) : null;
  if (only && only.size === 0) return out;

  const isUsed = usage(db, now, pendingTtlMs);
  const rows = db.prepare('SELECT id, path, created_at FROM photos').all();
  const doomed = rows.filter((r) => (only ? only.has(r.id) : now - r.created_at >= graceMs) && !isUsed(r.id));

  if (doomed.length > 0) {
    const cache = hasTable(db, 'photo_uploads');
    transaction(db, () => {
      const del = db.prepare('DELETE FROM photos WHERE id = ?');
      const delCache = cache ? db.prepare('DELETE FROM photo_uploads WHERE photo_id = ?') : null;
      for (const r of doomed) {
        del.run(r.id);
        delCache?.run(r.id);
      }
    });
    const root = dataDir ? path.resolve(dataDir, 'photos') + path.sep : null;
    for (const r of doomed) {
      out.photos++;
      if (root) await removeFile(r.path, root);
    }
  }

  // Files on the disk that no row knows: left by a crash, or by a failed delete above.
  if (!only && dataDir) out.files = await sweepStrayFiles(db, { dataDir, graceMs, now });
  return out;
}

async function sweepStrayFiles(db, { dataDir, graceMs, now }) {
  const base = path.resolve(dataDir, 'photos');
  const root = base + path.sep;
  const known = new Set(
    db
      .prepare('SELECT path FROM photos')
      .all()
      .map((r) => path.resolve(r.path)),
  );
  let removed = 0;
  let homes = [];
  try {
    homes = await readdir(base, { withFileTypes: true });
  } catch {
    return 0; // no photos folder yet
  }
  for (const home of homes) {
    if (!home.isDirectory()) continue;
    const dir = path.join(base, home.name);
    let files = [];
    try {
      files = await readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.isFile()) continue;
      const file = path.join(dir, f.name);
      if (known.has(path.resolve(file))) continue;
      try {
        if (now - (await stat(file)).mtimeMs < graceMs) continue; // maybe being written right now
      } catch {
        continue;
      }
      if (await removeFile(file, root)) removed++;
    }
  }
  return removed;
}

/**
 * Sweep once now (not awaited: the server does not wait for it) and then every few hours for as long as the
 * process runs. The timer does not keep the process alive. A failed sweep is one line with an error code and the next
 * round tries again. Counts only, and only when something was removed.
 * @returns {{stop: () => void, done: Promise<unknown>}} `done` ends when the first sweep has
 */
export function startPhotoSweep({ db, dataDir, everyMs = PHOTO_SWEEP_EVERY_MS, graceMs = PHOTO_GRACE_MS, now = Date.now, log = console.log, setTimer = setInterval, clearTimer = clearInterval } = {}) {
  const run = async () => {
    try {
      const swept = await sweepPhotos(db, { dataDir, graceMs, now: now() });
      if (swept.photos > 0 || swept.files > 0) log(`[photos] removed ${swept.photos} unused photo(s) and ${swept.files} stray file(s)`);
    } catch (err) {
      log(`[photos] sweep failed: ${err?.code || err?.name || 'Error'}`);
    }
  };
  const done = run();
  const timer = setTimer(run, everyMs);
  timer?.unref?.();
  return { stop: () => clearTimer(timer), done };
}
