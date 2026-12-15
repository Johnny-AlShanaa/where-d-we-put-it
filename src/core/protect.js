// What openDb does about DATA_KEY, in order (docs/PRIVACY.md):
//
//   1. verifyKey      before anything is written: a database that was sealed with another key (or with a key
//                     when none is set now) is refused, nothing is changed.
//   2. protectDatabase  with a key: write the check value the first time, seal every plain value that is still
//                     in the encrypted columns (one transaction), seal the secrets in the meta table, encrypt
//                     the plain photo files, and when anything changed, compact the file (VACUUM, after a WAL
//                     checkpoint) so the old plain values do not stay in free pages.
//
// Everything here is idempotent and cheap when there is nothing to do. Nothing here prints a key or a value.
import { ENCRYPTED_COLUMNS, KEY_CHECK_AAD, KEY_CHECK_NAME, KEY_CHECK_VALUE, DataKeyError, SEALED_PREFIX, metaAad, isSealed } from './crypto.js';
import { encryptExistingPhotos } from './photo-files.js';

const COMPACT_FLAG = 'compact_pending';

const mismatch = () => new DataKeyError('DATA_KEY_MISMATCH', 'DATA_KEY does not match the data: the database was encrypted with another key. Nothing was changed. Set the key that was used before.');
const missing = () => new DataKeyError('DATA_KEY_MISSING', 'This database holds encrypted data but DATA_KEY is not set. Set the key that was used before. Nothing was changed.');

const tableExists = (ctx, name) => Boolean(ctx.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
const hasColumn = (ctx, table, column) => ctx.prepare(`PRAGMA table_info(${table})`).all().some((c) => c.name === column);

/** One sealed value found in the encrypted columns, to test a key against: `{aad, value}` or null. */
function findSealedValue(ctx) {
  for (const [table, columns] of Object.entries(ENCRYPTED_COLUMNS)) {
    if (!tableExists(ctx, table)) continue;
    for (const column of columns) {
      if (!hasColumn(ctx, table, column)) continue;
      const row = ctx.prepare(`SELECT ${column} AS v FROM ${table} WHERE substr(${column}, 1, ${SEALED_PREFIX.length}) = ? LIMIT 1`).get(SEALED_PREFIX);
      if (row) return { aad: `${table}.${column}`, value: row.v };
    }
  }
  return null;
}

/**
 * Read only. Throws DataKeyError (DATA_KEY_MISMATCH, DATA_KEY_MISSING) when the key and the data do not belong together.
 * @param {{fc: object | null, prepare: Function}} ctx the raw statements of the database
 */
export function verifyKey(ctx) {
  const marker = tableExists(ctx, 'meta') ? ctx.prepare('SELECT value FROM meta WHERE key = ?').get(KEY_CHECK_NAME) : undefined;
  if (!ctx.fc) {
    if (marker || findSealedValue(ctx)) throw missing();
    return;
  }
  if (marker) {
    let text;
    try {
      text = ctx.fc.open(KEY_CHECK_AAD, marker.value);
    } catch {
      throw mismatch();
    }
    if (text !== KEY_CHECK_VALUE) throw mismatch();
    return;
  }
  // No check value yet. If sealed values exist anyway (the meta row was lost), they must open with this key.
  const sample = findSealedValue(ctx);
  if (sample) {
    try {
      ctx.fc.open(sample.aad, sample.value);
    } catch {
      throw mismatch();
    }
  }
}

/** SQL for "one of these columns holds a value that is not sealed yet". */
const plainWhere = (columns) =>
  columns.map((c) => `(${c} IS NOT NULL AND ${c} != '' AND substr(${c}, 1, ${SEALED_PREFIX.length}) != '${SEALED_PREFIX}')`).join(' OR ');

/** Read only and quick: is there anything to seal (a plain value in a column or in the meta table)? */
function hasPlainValues(ctx) {
  for (const [table, columns] of Object.entries(ENCRYPTED_COLUMNS)) {
    if (ctx.prepare(`SELECT 1 AS found FROM ${table} WHERE ${plainWhere(columns)} LIMIT 1`).get()) return true;
  }
  return Boolean(
    ctx
      .prepare('SELECT key, value FROM meta WHERE key NOT IN (?, ?)')
      .all(KEY_CHECK_NAME, COMPACT_FLAG)
      .find((row) => !isSealed(row.value)),
  );
}

/** Seal what is still plain in the encrypted columns and in the meta table. Returns how many values changed. */
function sealPlainValues(d, ctx) {
  let changed = 0;
  for (const [table, columns] of Object.entries(ENCRYPTED_COLUMNS)) {
    const rows = ctx.prepare(`SELECT rowid AS rid, ${columns.join(', ')} FROM ${table} WHERE ${plainWhere(columns)}`).all();
    for (const row of rows) {
      const sets = [];
      const values = [];
      for (const c of columns) {
        const v = row[c];
        if (v === null || v === undefined || v === '' || isSealed(v)) continue;
        sets.push(`${c} = ?`);
        values.push(ctx.fc.seal(`${table}.${c}`, v));
      }
      if (sets.length === 0) continue;
      ctx.prepare(`UPDATE ${table} SET ${sets.join(', ')} WHERE rowid = ?`).run(...values, row.rid);
      changed += sets.length;
    }
  }
  // Secrets kept in the meta table (the sender salt, when TURNS_SALT is not set).
  for (const row of ctx.prepare('SELECT key, value FROM meta WHERE key NOT IN (?, ?)').all(KEY_CHECK_NAME, COMPACT_FLAG)) {
    if (isSealed(row.value)) continue;
    ctx.prepare('UPDATE meta SET value = ? WHERE key = ?').run(ctx.fc.seal(metaAad(row.key), row.value), row.key);
    changed++;
  }
  return changed;
}

/**
 * With a key: the check value, the sealing of plain values and plain photo files, and the compaction.
 * Without a key it does nothing (verifyKey has already refused an encrypted database).
 * @param {object} d
 * @param {{fc: object | null, prepare: Function}} ctx
 * @param {{inMemory: boolean, tx: (d: object, fn: () => unknown) => unknown, warn?: (line: string) => void}} opts
 * @returns {{changed: number, photos: number}}
 */
export function protectDatabase(d, ctx, { inMemory, tx, warn = console.warn }) {
  if (!ctx.fc) return { changed: 0, photos: 0 };

  // Look first: a start with nothing to do takes no write lock at all (the invite tool opens this file too).
  const needsMarker = !ctx.prepare('SELECT 1 AS found FROM meta WHERE key = ?').get(KEY_CHECK_NAME);
  const changed =
    needsMarker || hasPlainValues(ctx)
      ? tx(d, () => {
          ctx.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(KEY_CHECK_NAME, ctx.fc.seal(KEY_CHECK_AAD, KEY_CHECK_VALUE));
          const n = sealPlainValues(d, ctx);
          if (n > 0 && !inMemory) ctx.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(COMPACT_FLAG, '1');
          return n;
        })
      : 0;
  const photos = encryptExistingPhotos(d, ctx, tx);
  if (photos > 0 && !inMemory) ctx.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(COMPACT_FLAG, '1');

  // Compact once after a migration that changed something (or one that could not finish earlier): the
  // old plain values would otherwise stay in free pages and in the WAL. Needs the WAL checkpointed first.
  if (!inMemory && ctx.prepare('SELECT 1 AS found FROM meta WHERE key = ?').get(COMPACT_FLAG)) {
    try {
      d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      d.exec('VACUUM');
      d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      ctx.prepare('DELETE FROM meta WHERE key = ?').run(COMPACT_FLAG);
      d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch (err) {
      // Another connection holds the file right now. The flag stays, so the next start compacts it.
      warn(`[storage] could not compact the database yet (${err?.code || err?.name || 'error'}), it will be tried again at the next start`);
    }
  }
  return { changed, photos };
}
