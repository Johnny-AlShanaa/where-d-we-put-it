// Data at rest for the boxes of a move (docs/PRIVACY.md): with DATA_KEY the name, the room and the back record of a box are
// sealed in the file, and nothing else about it is (ids, state, version, times stay readable). Looks at the raw bytes on disk,
// like test/data-protection.test.mjs. Throwaway keys, no network.
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { ENCRYPTED_COLUMNS } from '../src/core/crypto.js';
import { createHomeFor } from '../src/core/homes.js';
import { addBox, changeBox, listMove } from '../src/core/move.js';
import { openDb } from '../src/store.js';
import { findInFiles, KEY_A, tempDir } from './protect-helpers.mjs';

const SEEDS = { name: 'Zebra crate', room: 'Sunroom seed', thing: 'Antique telescope' };
const T0 = Date.parse('2026-12-16T12:00:00Z');

/** A home with one box that went planned, packed, arrived: so the back record holds the places the telescope was at. */
function story(file, key) {
  const db = openDb(file, { dataKey: key });
  const { home, member } = createHomeFor(db, { senderHash: 'h1', chatId: 'chat_x', now: T0 });
  const made = addBox(db, { home: home.id, member: member.id, room: SEEDS.room, name: SEEDS.name, things: [SEEDS.thing], fragile: true, now: T0 });
  let box = made.box;
  for (const state of ['packed', 'arrived']) box = changeBox(db, { home: home.id, member: member.id, boxId: box.id, version: box.version, patch: { state }, now: T0 + 1000 }).box;
  return { db, home, member, box };
}
const closeAndFlush = (db) => {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
};

test('the columns of a box that hold what people wrote are in the list of encrypted columns, the rest is not', () => {
  assert.deepEqual([...ENCRYPTED_COLUMNS.move_boxes], ['name', 'room', 'back']);
  const db = openDb(':memory:', { dataKey: null });
  const columns = db.prepare('PRAGMA table_info(move_boxes)').all().map((c) => c.name);
  assert.deepEqual(columns, ['id', 'home_id', 'name', 'room', 'state', 'fragile', 'version', 'by_member', 'created_at', 'updated_at', 'back']);
  db.close();
});

test('control: without a key the box is plain on disk, so the scan below proves something', async (t) => {
  const dir = await tempDir(t);
  const s = story(path.join(dir, 'app.db'), null);
  closeAndFlush(s.db);
  const found = new Set((await findInFiles(dir, Object.values(SEEDS))).map((f) => f.needle));
  for (const seed of Object.values(SEEDS)) assert.ok(found.has(seed), `"${seed}" is in the plain database`);
});

test('with a key: the name, the room and the places a box remembers are not readable on disk, open or closed', async (t) => {
  const dir = await tempDir(t);
  const s = story(path.join(dir, 'app.db'), KEY_A);
  assert.deepEqual(await findInFiles(dir, Object.values(SEEDS)), [], 'open, the WAL not checkpointed yet');
  assert.deepEqual([s.box.name, s.box.room, s.box.things.map((x) => x.name)], [SEEDS.name, SEEDS.room, [SEEDS.thing]], 'and the app still reads them plain');
  closeAndFlush(s.db);
  assert.deepEqual(await findInFiles(dir, Object.values(SEEDS)), [], 'checkpointed and closed');

  const raw = new DatabaseSync(path.join(dir, 'app.db'), { readOnly: true });
  const row = raw.prepare('SELECT * FROM move_boxes').get();
  for (const column of ['name', 'room', 'back']) assert.ok(String(row[column]).startsWith('enc1:'), `move_boxes.${column} is sealed`);
  assert.deepEqual([row.state, row.fragile, row.version], ['arrived', 1, 3], 'state, fragile and version are plain');
  assert.match(row.id, /^[0-9a-f-]{36}$/);
  assert.equal(row.created_at, T0);
  raw.close();

  const again = openDb(path.join(dir, 'app.db'), { dataKey: KEY_A });
  const { boxes } = listMove(again, { home: s.home.id, viewer: s.member.id });
  assert.deepEqual([boxes[0].name, boxes[0].room, boxes[0].state], [SEEDS.name, SEEDS.room, 'arrived']);
  // the step back still finds what it needs in the sealed record
  const back = changeBox(again, { home: s.home.id, member: s.member.id, boxId: boxes[0].id, version: boxes[0].version, patch: { state: 'packed' }, now: T0 + 5000 });
  assert.equal(back.ok, true);
  assert.equal(again.prepare('SELECT place FROM items').all()[0].place, SEEDS.name, 'the telescope is back at the box');
  again.close();
});

test('a box row written without the key (an old server) is read as it is and sealed at the next start', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'app.db');
  const db = openDb(file, { dataKey: KEY_A });
  const { home } = createHomeFor(db, { senderHash: 'h1', chatId: 'chat_x', now: T0 });
  db.prepare('INSERT INTO move_boxes (id, home_id, name, room, state, created_at, updated_at, back) VALUES (?, ?, ?, ?, ?, 1, 1, ?)').run(
    'b-old',
    home.id,
    'Old plain box',
    'Old plain room',
    'packed',
    '[{"to":"packed","moves":[]}]',
  );
  assert.equal(listMove(db, { home: home.id, viewer: null }).boxes[0].name, 'Old plain box');
  db.close();
  assert.ok((await findInFiles(dir, ['Old plain box'])).length > 0, 'it really is plain in the file');
  openDb(file, { dataKey: KEY_A }).close();
  assert.deepEqual(await findInFiles(dir, ['Old plain box', 'Old plain room']), []);
  const again = openDb(file, { dataKey: KEY_A });
  assert.deepEqual(listMove(again, { home: home.id, viewer: null }).boxes.map((b) => [b.name, b.room]), [['Old plain box', 'Old plain room']]);
  again.close();
});
