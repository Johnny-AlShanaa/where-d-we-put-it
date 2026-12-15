// Left-over photos: a photo nothing points to goes (row, cached upload id and file), a photo something still points
// to stays, whatever shape that pointer has. Runs on an in-memory database and a temp folder, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdir, writeFile, access, utimes, readdir } from 'node:fs/promises';
import path from 'node:path';
import { addItems, insertPhoto, recordUndo, setPending, PENDING_TTL_MS } from '../src/core/items.js';
import { sweepPhotos, startPhotoSweep, PHOTO_GRACE_MS } from '../src/core/photo-sweep.js';
import { makeWorld, chatIdFor, memberRowByChat } from './helpers.mjs';

const A = '+10000000001';
const HOUR = 60 * 60 * 1000;

const exists = (file) =>
  access(file).then(
    () => true,
    () => false,
  );
const rowCount = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

/** A world with one home and one member, so photos and items have somewhere to belong. */
async function start() {
  const w = await makeWorld();
  await w.send(A, 'hello');
  const member = memberRowByChat(w.db, chatIdFor(A));
  const home = { id: member.home_id };
  return { ...w, member, home };
}

/** A stored photo: the file on the disk and the row, made `ageMs` before now. */
async function storePhoto(w, { ageMs = 2 * HOUR, name = null } = {}) {
  const id = name ?? crypto.randomUUID();
  const dir = path.join(w.dataDir, 'photos', w.home.id);
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${id}.jpg`);
  await writeFile(file, 'bytes');
  const when = w.clock.t - ageMs;
  await utimes(file, when / 1000, when / 1000);
  insertPhoto(w.db, { id, homeId: w.home.id, path: file, mime: 'image/jpeg', size: 5, now: when });
  return { id, file };
}

const sweep = (w, extra = {}) => sweepPhotos(w.db, { dataDir: w.dataDir, now: w.clock.t, ...extra });
const photoRows = (w) => w.db.prepare('SELECT id FROM photos').all().map((r) => r.id);

test('an old photo nothing points to is removed: row and file', async (t) => {
  const w = await start();
  t.after(w.cleanup);
  const p = await storePhoto(w);
  const out = await sweep(w);
  assert.deepEqual(out, { photos: 1, files: 0 });
  assert.deepEqual(photoRows(w), []);
  assert.equal(await exists(p.file), false);
});

test('a photo of an item stays, also when the item was deleted (undo brings it back)', async (t) => {
  const w = await start();
  t.after(w.cleanup);
  const live = await storePhoto(w);
  const gone = await storePhoto(w);
  addItems(w.db, { home: w.home, member: w.member, place: 'shelf', items: [{ name: 'scissors' }], photoId: live.id, now: w.clock.t });
  addItems(w.db, { home: w.home, member: w.member, place: 'drawer', items: [{ name: 'tape' }], photoId: gone.id, now: w.clock.t });
  w.db.prepare('UPDATE items SET deleted_at = ? WHERE photo_id = ?').run(w.clock.t, gone.id);
  // the undo steps of those two adds would also protect them, so drop them to test the item rule alone
  w.db.prepare('DELETE FROM undo_log').run();
  const out = await sweep(w);
  assert.equal(out.photos, 0);
  assert.deepEqual(photoRows(w).sort(), [live.id, gone.id].sort());
  assert.equal(await exists(live.file), true);
  assert.equal(await exists(gone.file), true);
});

test('a photo in an open question stays, an expired question no longer protects it', async (t) => {
  const w = await start();
  t.after(w.cleanup);
  const p = await storePhoto(w);
  setPending(w.db, w.member, 'need_place', { photos: [p.id], items: [{ name: 'tape' }] }, w.clock.t - 5 * 60 * 1000);
  assert.equal((await sweep(w)).photos, 0, 'asked 5 minutes ago: the answer may still come');
  assert.equal(await exists(p.file), true);

  setPending(w.db, w.member, 'need_place', { photos: [p.id], items: [{ name: 'tape' }] }, w.clock.t - PENDING_TTL_MS - 1000);
  assert.equal((await sweep(w)).photos, 1, 'the question ran out');
  assert.equal(await exists(p.file), false);
});

test('a photo is found in a question whatever the shape of its payload', async (t) => {
  const w = await start();
  t.after(w.cleanup);
  const a = await storePhoto(w);
  const b = await storePhoto(w);
  const c = await storePhoto(w);
  // the old single "photo" key, the list, and a shape that does not exist yet
  setPending(w.db, w.member, 'need_place', { photo: a.id, items: [] }, w.clock.t);
  assert.equal((await sweep(w)).photos, 2, 'b and c go, a stays');
  assert.deepEqual(photoRows(w), [a.id]);
  setPending(w.db, w.member, 'need_place', { next: { shape: [{ nested: b.id }] } }, w.clock.t);
  assert.equal(await exists(c.file), false);
});

test('a photo an undo step points to stays', async (t) => {
  const w = await start();
  t.after(w.cleanup);
  const p = await storePhoto(w);
  const other = await storePhoto(w);
  recordUndo(w.db, { home: w.home, member: w.member, ops: [{ op: 'restore', item_id: 'x', photo_id: p.id }], summary: 'moved', now: w.clock.t });
  const out = await sweep(w);
  assert.equal(out.photos, 1);
  assert.deepEqual(photoRows(w), [p.id]);
  assert.equal(await exists(other.file), false);
});

test('a young photo is left alone by the periodic sweep, and the cached upload id goes with an old one', async (t) => {
  const w = await start();
  t.after(w.cleanup);
  const young = await storePhoto(w, { ageMs: 5 * 60 * 1000 });
  const old = await storePhoto(w);
  w.db.exec('CREATE TABLE IF NOT EXISTS photo_uploads (photo_id TEXT PRIMARY KEY, attachment_id TEXT, expires_at INTEGER)');
  const cache = w.db.prepare('INSERT INTO photo_uploads (photo_id, attachment_id, expires_at) VALUES (?, ?, ?)');
  cache.run(young.id, 'att_young', w.clock.t + HOUR);
  cache.run(old.id, 'att_old', w.clock.t + HOUR);
  const out = await sweep(w);
  assert.equal(out.photos, 1);
  assert.deepEqual(photoRows(w), [young.id]);
  assert.deepEqual(
    w.db.prepare('SELECT photo_id FROM photo_uploads').all().map((r) => r.photo_id),
    [young.id],
  );
  assert.equal(await exists(young.file), true);
  assert.equal(await exists(old.file), false);
  assert.equal(PHOTO_GRACE_MS, HOUR, 'the grace period is one hour');
});

test('a file no row knows is removed once it is old, and a fresh one is left (it may be written right now)', async (t) => {
  const w = await start();
  t.after(w.cleanup);
  const dir = path.join(w.dataDir, 'photos', w.home.id);
  await mkdir(dir, { recursive: true });
  const stale = path.join(dir, 'crashed.jpg');
  const fresh = path.join(dir, 'writing.jpg');
  await writeFile(stale, 'x');
  await writeFile(fresh, 'x');
  const old = (w.clock.t - 3 * HOUR) / 1000;
  await utimes(stale, old, old);
  const nowSec = w.clock.t / 1000;
  await utimes(fresh, nowSec, nowSec);
  const out = await sweep(w);
  assert.deepEqual(out, { photos: 0, files: 1 });
  assert.equal(await exists(stale), false);
  assert.equal(await exists(fresh), true);
});

test('with ids it looks only at those photos, with no age limit and no scan of the folders', async (t) => {
  const w = await start();
  t.after(w.cleanup);
  const mine = await storePhoto(w, { ageMs: 1000 });
  const kept = await storePhoto(w, { ageMs: 1000 });
  const bystander = await storePhoto(w, { ageMs: 1000 });
  addItems(w.db, { home: w.home, member: w.member, place: 'shelf', items: [{ name: 'lamp' }], photoId: kept.id, now: w.clock.t });
  w.db.prepare('DELETE FROM undo_log').run();
  const dir = path.join(w.dataDir, 'photos', w.home.id);
  const stray = path.join(dir, 'stray.jpg');
  await writeFile(stray, 'x');
  const old = (w.clock.t - 3 * HOUR) / 1000;
  await utimes(stray, old, old);

  const out = await sweepPhotos(w.db, { dataDir: w.dataDir, ids: [mine.id, kept.id, 'unknown-id', ''], now: w.clock.t });
  assert.deepEqual(out, { photos: 1, files: 0 });
  assert.deepEqual(photoRows(w).sort(), [bystander.id, kept.id].sort());
  assert.equal(await exists(mine.file), false);
  assert.equal(await exists(stray), true, 'the folders are not scanned in ids mode');
  assert.deepEqual(await sweepPhotos(w.db, { dataDir: w.dataDir, ids: [], now: w.clock.t }), { photos: 0, files: 0 });
});

test('an empty home folder is removed with its last photo, and a path outside dataDir is never touched', async (t) => {
  const w = await start();
  t.after(w.cleanup);
  const p = await storePhoto(w);
  const outside = path.join(w.dataDir, 'not-photos.txt');
  await writeFile(outside, 'keep me');
  const evilId = crypto.randomUUID();
  insertPhoto(w.db, { id: evilId, homeId: w.home.id, path: outside, mime: 'image/jpeg', size: 1, now: w.clock.t - 2 * HOUR });
  const out = await sweep(w);
  assert.equal(out.photos, 2, 'the row of the odd one goes too');
  assert.equal(await exists(outside), true, 'a file outside dataDir/photos is not ours to delete');
  assert.equal(await exists(p.file), false);
  assert.deepEqual(await readdir(path.join(w.dataDir, 'photos')), []);
});

test('items and questions protect their photos the same with and without DATA_KEY', async (t) => {
  // The tests run once with and once without DATA_KEY (npm run test:encrypted). Either way the statement reads the
  // columns back as plain text, which is the property this checks: items and pending rows protect their photos.
  const w = await start();
  t.after(w.cleanup);
  const a = await storePhoto(w);
  const b = await storePhoto(w);
  addItems(w.db, { home: w.home, member: w.member, place: 'attic', items: [{ name: 'tent' }], photoId: a.id, now: w.clock.t });
  setPending(w.db, w.member, 'need_place', { photos: [b.id], items: [{ name: 'rope' }] }, w.clock.t);
  assert.equal((await sweep(w)).photos, 0);
  assert.equal(rowCount(w.db, 'photos'), 2);
});

test('startPhotoSweep sweeps at once, again on the timer, logs counts only and survives a failure', async (t) => {
  const w = await start();
  t.after(w.cleanup);
  const first = await storePhoto(w);
  const lines = [];
  let tick = null;
  let cleared = null;
  const handle = startPhotoSweep({
    db: w.db,
    dataDir: w.dataDir,
    now: () => w.clock.t,
    log: (line) => lines.push(line),
    setTimer: (fn, ms) => {
      tick = fn;
      assert.equal(ms, 6 * HOUR);
      return { unref() {}, id: 'timer' };
    },
    clearTimer: (timer) => {
      cleared = timer;
    },
  });
  await handle.done;
  assert.equal(await exists(first.file), false);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /removed 1 unused photo\(s\) and 0 stray file\(s\)/);
  assert.ok(!lines[0].includes(first.id), 'the log has counts, no ids');

  await storePhoto(w);
  await tick();
  assert.equal(lines.length, 2);

  await tick(); // nothing to remove: no line
  assert.equal(lines.length, 2);

  w.db.exec('DROP TABLE undo_log'); // makes the next sweep fail
  await tick();
  assert.match(lines.at(-1), /^\[photos\] sweep failed: /);
  handle.stop();
  assert.equal(cleared.id, 'timer');
});
