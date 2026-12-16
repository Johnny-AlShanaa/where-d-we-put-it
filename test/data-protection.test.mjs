// Data at rest (docs/PRIVACY.md): with DATA_KEY a copy of the database file or the photo folder alone shows
// nothing private. The checks look at the raw bytes on disk, after a household story that went through the real
// agent and core code. A control run without a key proves the scan can find things at all.
// Fake brain, mocked network, throwaway keys: nothing leaves the machine.
import assert from 'node:assert/strict';
import http from 'node:http';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import test from 'node:test';
import { addItems, catalog, countItems, forgetAll, getPending, lastAction, places } from '../src/core/items.js';
import { createHomeFor, listMembers, setMemberHint, setMemberName } from '../src/core/homes.js';
import { listInvites, senderHasher } from '../src/core/invites.js';
import { listJoinRequests } from '../src/core/joins.js';
import { createDashboardToken, exchangeToken } from '../src/core/dashboard.js';
import { isEncrypted } from '../src/core/crypto.js';
import { readPhotoBytes } from '../src/core/photo-files.js';
import { createHomeApi } from '../src/home-api.js';
import { createHomeExporter } from '../src/home-export.js';
import { collectHomeList } from '../src/home-list.js';
import { loadForModel, toOutboundPart } from '../src/media.js';
import { openDb, publicTurns } from '../src/store.js';
import { fakePdf } from './luxor-fake.mjs';
import { findInFiles, JPEG, KEY_A, KEY_B, mockNetwork, NEVER_STORED, PHOTO_MARKER, readAllFiles, runStory, SEEDS, sha256, tempDir } from './protect-helpers.mjs';

import { SYSTEM } from '../src/core/secret.js';
delete process.env.TURNS_SALT; // the sender salt then lives in the database, which is the case to protect

const ALL_SEEDS = Object.values(SEEDS);
const done = (s) => {
  s.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  s.db.close();
};

// ---- the control: without a key the same story is readable on disk ----

test('control: without a key the story is plain on disk, so the scan below proves something', async (t) => {
  const dir = await tempDir(t);
  const s = await runStory({ dir, key: null });
  assert.equal(isEncrypted(s.db), false);
  done(s);
  const found = new Set((await findInFiles(dir, ALL_SEEDS)).map((f) => f.needle));
  for (const seed of ALL_SEEDS) assert.ok(found.has(seed), `"${seed}" is in the plain database`);
  assert.deepEqual(await findInFiles(dir, NEVER_STORED), [], 'a sender number is only ever a hash, key or no key');
  assert.deepEqual((await findInFiles(dir, [PHOTO_MARKER])).map((f) => path.extname(f.name)), ['.jpg'], 'the plain photo file holds the picture');
  assert.match(s.photo.path, /\.jpg$/);
});

// ---- with a key: nothing private on disk ----

test('with a key: the database file, its WAL and the photo folder hold none of the seeded strings, the numbers or the picture', async (t) => {
  const dir = await tempDir(t);
  const s = await runStory({ dir, key: KEY_A });
  assert.equal(isEncrypted(s.db), true);

  // 1. while the database is open (the story is still in the WAL)
  assert.deepEqual(await findInFiles(dir, [...ALL_SEEDS, ...NEVER_STORED, PHOTO_MARKER]), [], 'open, WAL not checkpointed yet');
  // 2. after the checkpoint, closed
  done(s);
  assert.deepEqual(await findInFiles(dir, [...ALL_SEEDS, ...NEVER_STORED, PHOTO_MARKER]), [], 'checkpointed and closed');

  // the photo folder: only .enc files, no JPEG signature, no temporary file
  const photoFiles = (await readAllFiles(dir)).filter((f) => f.name.startsWith('photos/'));
  assert.equal(photoFiles.length, 1);
  assert.match(photoFiles[0].name, /\.jpg\.enc$/);
  assert.ok(!photoFiles[0].bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])), 'not a JPEG on disk');
  assert.equal(photoFiles[0].bytes.length, 12 + 16 + JPEG.length, 'iv, tag, ciphertext');
  assert.match(s.photo.path, /\.jpg\.enc$/);
  assert.ok(!(await readAllFiles(dir)).some((f) => f.name.endsWith('.tmp')));
});

test('with a key the app still sees plain values everywhere: catalog, members, invites, requests, pending, undo and turns', async (t) => {
  const dir = await tempDir(t);
  const s = await runStory({ dir, key: KEY_A });
  const { db, home, owner } = s;
  const [item] = catalog(db, home.id, SYSTEM);
  assert.deepEqual([item.name, item.place, item.description, item.tags], [SEEDS.item, SEEDS.newPlace, `call Anna on ${SEEDS.phoneInText}`, ['documents']]);
  assert.deepEqual(places(db, home.id, SYSTEM), [SEEDS.newPlace]);
  const [member] = listMembers(db, home.id);
  assert.deepEqual([member.display_name, member.chat_id, member.hint], [SEEDS.displayName, SEEDS.chatId, SEEDS.hint]);
  assert.equal(getPending(db, owner.id).payload.items[0].name, SEEDS.pendingItem);
  assert.match(lastAction(db, owner.id, home.id, SYSTEM).summary, /^Moved Passport from bedroom drawer to kitchen shelf$/);
  assert.equal(listInvites(db, home.id)[0].name, SEEDS.inviteName);
  assert.equal(listJoinRequests(db, home.id, Date.now())[0].hint, '***01');
  assert.equal(db.prepare('SELECT chat_id FROM join_requests').get().chat_id, SEEDS.guestChatId);
  const history = db.prepare('SELECT from_place, to_place FROM item_history ORDER BY id').all();
  assert.deepEqual(history.map((h) => [h.from_place, h.to_place]), [[null, SEEDS.place], [SEEDS.place, SEEDS.newPlace]]);
  assert.equal(publicTurns(db, 5)[0].text, SEEDS.turnText);
  done(s);
});

test('every column of ENCRYPTED_COLUMNS holds sealed text in the raw file, and ids, times and hashes stay readable', async (t) => {
  const dir = await tempDir(t);
  const s = await runStory({ dir, key: KEY_A });
  const columns = {
    items: ['name', 'description', 'place', 'tags'],
    item_history: ['to_place'],
    members: ['chat_id', 'display_name', 'hint'],
    invites: ['name', 'hint'],
    join_requests: ['chat_id', 'hint'],
    pending: ['payload'],
    undo_log: ['inverse', 'summary'],
    turns: ['text'],
  };
  done(s);
  const raw = new DatabaseSync(s.file, { readOnly: true });
  for (const [table, list] of Object.entries(columns)) {
    for (const column of list) {
      const values = raw.prepare(`SELECT ${column} AS v FROM ${table}`).all().map((r) => r.v).filter((v) => v !== null && v !== '');
      assert.ok(values.length > 0, `${table}.${column} holds something`);
      for (const v of values) assert.ok(String(v).startsWith('enc1:'), `${table}.${column} is sealed`);
    }
  }
  const member = raw.prepare('SELECT id, sender_hash, role, joined_at FROM members').get();
  assert.match(member.sender_hash, /^[0-9a-f]{64}$/);
  assert.equal(member.role, 'owner');
  raw.close();
});

// ---- migration of a database that is plain today ----

test('migration: a plain database and its photos are sealed at the next start, completely, and nothing is lost', async (t) => {
  const dir = await tempDir(t);
  const before = await runStory({ dir, key: null });
  const plainPhoto = before.photo.path;
  before.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  const items = catalog(before.db, before.home.id, SYSTEM);
  before.db.close();
  assert.ok((await findInFiles(dir, ALL_SEEDS)).length > 0, 'it starts plain');

  const db = openDb(path.join(dir, 'app.db'), { dataKey: KEY_A });
  assert.deepEqual(catalog(db, before.home.id, SYSTEM), items, 'everything reads back the same');
  const photo = db.prepare('SELECT * FROM photos').get();
  assert.equal(photo.path, `${plainPhoto}.enc`);
  assert.deepEqual(await readPhotoBytes(db, photo), JPEG, 'the photo reads back');
  await assert.rejects(readFile(plainPhoto), { code: 'ENOENT' }, 'the plain photo file is gone');
  db.close();

  assert.deepEqual(await findInFiles(dir, [...ALL_SEEDS, PHOTO_MARKER]), [], 'nothing readable is left in the file, the WAL or the photo folder (compacted)');
  const raw = new DatabaseSync(path.join(dir, 'app.db'), { readOnly: true });
  assert.equal(raw.prepare("SELECT COUNT(*) AS n FROM meta WHERE key = 'compact_pending'").get().n, 0, 'the compaction finished');
  assert.ok(raw.prepare("SELECT value FROM meta WHERE key = 'data_key_check'").get().value.startsWith('enc1:'), 'the key check value is stored sealed');
  assert.ok(raw.prepare("SELECT value FROM meta WHERE key = 'sender_salt'").get().value.startsWith('enc1:'), 'so is the sender salt');
  raw.close();
});

test('migration is idempotent: another start changes no byte of the database and writes no new key check', async (t) => {
  const dir = await tempDir(t);
  const plain = await runStory({ dir, key: null });
  plain.db.close();
  const file = path.join(dir, 'app.db');
  openDb(file, { dataKey: KEY_A }).close(); // the migration
  const after = await sha256(file);
  const photos = (await readAllFiles(dir)).filter((f) => f.name.startsWith('photos/')).map((f) => [f.name, f.bytes.toString('base64')]);
  for (let i = 0; i < 3; i++) {
    const db = openDb(file, { dataKey: KEY_A });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM items').get().n, 1);
    db.close();
  }
  assert.equal(await sha256(file), after, 'the database file is byte for byte the same');
  assert.deepEqual((await readAllFiles(dir)).filter((f) => f.name.startsWith('photos/')).map((f) => [f.name, f.bytes.toString('base64')]), photos, 'and so are the photos');
});

test('migration: a plain value that appears later (a row written without the key, an old server) is sealed at the next start', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'app.db');
  const db = openDb(file, { dataKey: KEY_A });
  const { home, member } = createHomeFor(db, { senderHash: 'h1', chatId: 'chat_x', hint: '***11' });
  db.prepare('INSERT INTO items (id, home_id, name, place, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)').run('i-old', home.id, 'Old plain thing', 'old plain place');
  assert.equal(catalog(db, home.id, SYSTEM)[0].name, 'Old plain thing', 'a plain value is read as plain');
  db.close();
  assert.ok((await findInFiles(dir, ['Old plain thing'])).length > 0, 'it really is plain in the file');
  const again = openDb(file, { dataKey: KEY_A });
  assert.equal(catalog(again, home.id, SYSTEM)[0].name, 'Old plain thing');
  assert.equal(member.id, listMembers(again, home.id)[0].id);
  again.close();
  assert.deepEqual(await findInFiles(dir, ['Old plain thing', 'old plain place']), []);
});

test('migration: a photo row whose file is missing is left alone and does not stop the start', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'app.db');
  const plain = openDb(file, { dataKey: null });
  const { home } = createHomeFor(plain, { senderHash: 'h1' });
  plain.prepare('INSERT INTO photos (id, home_id, path, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)').run('p1', home.id, path.join(dir, 'photos', home.id, 'gone.jpg'), 'image/jpeg', 3, 1);
  plain.close();
  const db = openDb(file, { dataKey: KEY_A });
  assert.equal(db.prepare('SELECT path FROM photos').get().path, path.join(dir, 'photos', home.id, 'gone.jpg'));
  db.close();
});

// ---- the key and the data have to belong together ----

test('a wrong key stops the start with a clear message, and not one byte is changed', async (t) => {
  const dir = await tempDir(t);
  const s = await runStory({ dir, key: KEY_A });
  done(s);
  const file = path.join(dir, 'app.db');
  const before = { db: await sha256(file), files: (await readAllFiles(dir)).map((f) => f.name).sort() };
  const beforePhoto = await sha256(s.photo.path);

  for (const wrong of [KEY_B, null]) {
    assert.throws(
      () => openDb(file, { dataKey: wrong }),
      (err) => {
        assert.equal(err.code, wrong ? 'DATA_KEY_MISMATCH' : 'DATA_KEY_MISSING');
        assert.match(err.message, wrong ? /DATA_KEY does not match the data/ : /encrypted data but DATA_KEY is not set/);
        assert.ok(!err.message.includes(KEY_A) && !err.message.includes(KEY_B), 'no key in the message');
        return true;
      },
    );
  }
  assert.equal(await sha256(file), before.db, 'the database file is untouched');
  assert.equal(await sha256(s.photo.path), beforePhoto);
  const files = (await readAllFiles(dir)).filter((f) => !f.name.endsWith('-wal') && !f.name.endsWith('-shm')).map((f) => f.name).sort();
  assert.deepEqual(files, before.files.filter((n) => !n.endsWith('-wal') && !n.endsWith('-shm')), 'no file added or removed');

  const ok = openDb(file, { dataKey: KEY_A });
  assert.equal(countItems(ok, s.home.id, SYSTEM), 1, 'and the right key still works');
  ok.close();
});

test('a wrong key is caught by the check value alone, even when the data is empty', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'app.db');
  openDb(file, { dataKey: KEY_A }).close();
  assert.throws(() => openDb(file, { dataKey: KEY_B }), { code: 'DATA_KEY_MISMATCH' });
});

test('a database whose check value is lost is still tested against the first sealed value it holds', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'app.db');
  const db = openDb(file, { dataKey: KEY_A });
  createHomeFor(db, { senderHash: 'h1', chatId: 'chat_x' });
  db.prepare("DELETE FROM meta WHERE key = 'data_key_check'").run();
  db.close();
  assert.throws(() => openDb(file, { dataKey: KEY_B }), { code: 'DATA_KEY_MISMATCH' });
  const ok = openDb(file, { dataKey: KEY_A });
  assert.equal(ok.prepare("SELECT COUNT(*) AS n FROM meta WHERE key = 'data_key_check'").get().n, 1, 'the check value is written again');
  ok.close();
});

test('a changed byte in a stored value, or a sealed value copied into another column, fails when it is read and is never returned', async (t) => {
  const dir = await tempDir(t);
  const s = await runStory({ dir, key: KEY_A });
  done(s);
  const file = path.join(dir, 'app.db');
  const raw = new DatabaseSync(file);
  const row = raw.prepare('SELECT name, place FROM items').get();

  // swapped: the sealed name sits in the place column
  raw.prepare('UPDATE items SET place = ?').run(row.name);
  const swapped = openDb(file, { dataKey: KEY_A });
  assert.throws(() => catalog(swapped, s.home.id, SYSTEM), { code: 'DECRYPT_FAILED' });
  swapped.close();

  // changed: one character of the sealed name is different
  const flip = row.name.slice(0, 20) + (row.name[20] === 'A' ? 'B' : 'A') + row.name.slice(21);
  raw.prepare('UPDATE items SET place = ?, name = ?').run(row.place, flip);
  const changed = openDb(file, { dataKey: KEY_A });
  let leaked = '';
  try {
    leaked = JSON.stringify(catalog(changed, s.home.id, SYSTEM));
  } catch (err) {
    assert.equal(err.code, 'DECRYPT_FAILED');
    assert.ok(!err.message.includes(SEEDS.item) && !err.message.includes(row.name), 'the error holds no value');
  }
  assert.equal(leaked, '', 'no value came back');
  changed.close();
  raw.close();
});

// ---- without a key: exactly as before ----

test('no key: nothing is wrapped, nothing is sealed, no check value, secure_delete is on', async (t) => {
  const dir = await tempDir(t);
  const s = await runStory({ dir, key: null });
  assert.equal(isEncrypted(s.db), false);
  assert.equal(Object.hasOwn(s.db, 'prepare'), false, 'the statements are the plain ones');
  assert.equal(s.db.prepare("SELECT COUNT(*) AS n FROM meta WHERE key IN ('data_key_check', 'compact_pending')").get().n, 0);
  assert.equal(s.db.prepare('SELECT name FROM items').get().name, SEEDS.item);
  assert.equal(s.db.prepare('PRAGMA secure_delete').get().secure_delete, 1);
  assert.equal(openDb(':memory:', { dataKey: KEY_A }).prepare('PRAGMA secure_delete').get().secure_delete, 1, 'and with a key');
  done(s);
});

test('a database that was never encrypted opens without a key as before, even when DATA_KEY used to exist elsewhere', async (t) => {
  const dir = await tempDir(t);
  const s = await runStory({ dir, key: null });
  done(s);
  const db = openDb(path.join(dir, 'app.db'), { dataKey: null });
  assert.equal(catalog(db, s.home.id, SYSTEM)[0].name, SEEDS.item);
  db.close();
});

test('places keeps its meaning with a key: distinct places, letter case ignored, newest spelling, most recently used first', async (t) => {
  const results = [];
  for (const key of [null, KEY_A]) {
    const db = openDb(':memory:', { dataKey: key });
    const { home, member } = createHomeFor(db, { senderHash: 'h1' });
    const add = (place, name, now) => addItems(db, { home: home.id, member: member.id, place, items: [{ name }], now });
    add('Garage', 'a', 1000);
    add('attic', 'b', 2000);
    add('GARAGE', 'c', 3000);
    add('Cellar', 'd', 1500);
    add('Ärmel', 'e', 500); // only ASCII letters fold, like the SQL it replaces
    add('ärmel', 'f', 400);
    results.push(places(db, home.id, SYSTEM));
  }
  assert.deepEqual(results[0], ['GARAGE', 'attic', 'Cellar', 'Ärmel', 'ärmel']);
  assert.deepEqual(results[1], results[0]);
});

test('the sender salt kept in the database is sealed with the key, and the hashes stay the same after a restart', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'app.db');
  const first = openDb(file, { dataKey: KEY_A });
  const hash = senderHasher(first)('+4915100000000');
  assert.match(hash, /^[0-9a-f]{64}$/);
  first.close();
  const raw = new DatabaseSync(file, { readOnly: true });
  assert.ok(raw.prepare("SELECT value FROM meta WHERE key = 'sender_salt'").get().value.startsWith('enc1:'));
  raw.close();
  const second = openDb(file, { dataKey: KEY_A });
  assert.equal(senderHasher(second)('+4915100000000'), hash);
  second.close();
  // and a database that already had a plain salt keeps the same hashes after it is sealed
  const old = path.join(dir, 'old.db');
  const plain = openDb(old, { dataKey: null });
  const oldHash = senderHasher(plain)('+4915100000000');
  plain.close();
  const migrated = openDb(old, { dataKey: KEY_B });
  assert.equal(senderHasher(migrated)('+4915100000000'), oldHash, 'members found by their hash before are found after');
  migrated.close();
});

// ---- photos: every reader decrypts in memory ----

test('photos round trip with a key: the model, the Linq upload, the dashboard route and the PDF export all get the real picture', async (t) => {
  const dir = await tempDir(t);
  const uploads = [];
  const s = await runStory({ dir, key: KEY_A, uploads });
  const { db, home, owner, photo, item } = s;
  assert.match(photo.path, /\.jpg\.enc$/);

  // the brain
  const forModel = await loadForModel(photo.id, { db });
  // the model gets its own scaled copy: a JPEG again, and the metadata (here the comment) is not in it
  assert.equal(forModel.mime, 'image/jpeg');
  assert.ok(forModel.data.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])), 'a JPEG');
  assert.ok(!forModel.data.includes(Buffer.from(PHOTO_MARKER)), 'no metadata in the copy for the model');

  // a reply or an upload: the bytes Linq receives are the plain picture, the file name has the real extension
  const restore = mockNetwork({ uploads });
  try {
    const part = await toOutboundPart(photo.id, { db });
    assert.deepEqual(part, { type: 'media', attachment_id: 'att-1' });
  } finally {
    restore();
  }
  assert.deepEqual(uploads.at(-1), JPEG);

  // the owner's dashboard route
  const api = createHomeApi({ db, dataDir: dir, log: () => {} });
  const server = http.createServer((req, res) => {
    api.handle(req, res, new URL(req.url, 'http://localhost')).then((answered) => {
      if (!answered) res.writeHead(404).end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { token } = createDashboardToken(db, owner);
  const { session } = exchangeToken(db, token);
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/home/photos/${item.id}`, { headers: { Cookie: `home_session=${session}` } });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/jpeg');
  assert.equal(res.headers.get('cache-control'), 'private, no-store');
  assert.deepEqual(Buffer.from(await res.arrayBuffer()), JPEG);
  const other = await fetch(`http://127.0.0.1:${server.address().port}/api/home/photos/${item.id}`);
  assert.equal(other.status, 401, 'no session, no photo');

  // the PDF export path: the photos copied into the sandbox are the plain pictures
  const list = await collectHomeList(db, home.id, { dataDir: dir });
  assert.equal(list.files.length, 1);
  assert.deepEqual(Buffer.from(list.files[0].data), JPEG);
  const sent = [];
  const exporter = createHomeExporter({
    render: async (job) => {
      sent.push(...job.files);
      return { pdf: fakePdf(), proof: { sessionId: 'sbx_test', chromeVersion: '1', ms: 1 } };
    },
    configured: () => true,
  });
  const started = exporter.start(db, { homeId: home.id, dataDir: dir, keys: { home: home.id } });
  assert.equal(started.ok, true);
  const out = await started.run();
  assert.equal(out.counts.photos, 1);
  assert.deepEqual(Buffer.from(sent[0].data), JPEG);

  // nothing decrypted was left behind: still only .enc files in the photo folder, no temporary file anywhere
  const left = (await readAllFiles(dir)).map((f) => f.name).filter((n) => !n.startsWith('app.db'));
  assert.deepEqual(left, [path.relative(dir, photo.path).replaceAll('\\', '/')]);
  assert.ok(left[0].endsWith('.enc'));
  done(s);
});

test('a photo file that was changed, or that belongs to another photo id, is not served and not sent', async (t) => {
  const dir = await tempDir(t);
  const s = await runStory({ dir, key: KEY_A });
  const { db, home, photo } = s;
  assert.deepEqual(await readPhotoBytes(db, photo), JPEG);
  // the same file under another photo id does not open: the id is the AAD
  await assert.rejects(readPhotoBytes(db, { id: 'some-other-photo-id', path: photo.path }), { code: 'DECRYPT_FAILED' });
  // one changed byte
  const bytes = await readFile(photo.path);
  bytes[bytes.length - 1] ^= 1;
  await writeFile(photo.path, bytes);
  await assert.rejects(readPhotoBytes(db, photo), { code: 'DECRYPT_FAILED' });
  await assert.rejects(loadForModel(photo.id, { db }), { code: 'DECRYPT_FAILED' });
  const list = await collectHomeList(db, home.id, { dataDir: dir });
  assert.equal(list.files.length, 0, 'the list is made without that photo');
  done(s);
});

test('forgetting everything removes the encrypted photo files and the rows', async (t) => {
  const dir = await tempDir(t);
  const s = await runStory({ dir, key: KEY_A });
  const paths = forgetAll(s.db, s.home.id);
  assert.deepEqual(paths, [s.photo.path]);
  await rm(paths[0]);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM items').get().n, 0);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM photos').get().n, 0);
  done(s);
  assert.deepEqual((await readAllFiles(dir)).filter((f) => f.name.startsWith('photos/')), []);
});

test('deleted text does not linger in the file: secure_delete overwrites it (plain database), and the sealed one never held it', async (t) => {
  for (const key of [null, KEY_A]) {
    const dir = await tempDir(t);
    const db = openDb(path.join(dir, 'app.db'), { dataKey: key });
    const { home, member } = createHomeFor(db, { senderHash: 'h1' });
    addItems(db, { home: home.id, member: member.id, place: 'the zebra shelf', items: [{ name: 'quartz turnip' }] });
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    forgetAll(db, home.id);
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
    assert.deepEqual(await findInFiles(dir, ['quartz turnip', 'zebra shelf']), [], key ? 'with a key' : 'without a key');
  }
});

test('a hint or a name written through the core helpers is sealed too', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'app.db');
  const db = openDb(file, { dataKey: KEY_A });
  const { member } = createHomeFor(db, { senderHash: 'h1' });
  setMemberName(db, member.id, 'Ludwig Quasimodo');
  setMemberHint(db, member.id, 'q***@example.org');
  assert.deepEqual([db.prepare('SELECT display_name, hint FROM members').get().display_name, db.prepare('SELECT hint FROM members').get().hint], ['Ludwig Quasimodo', 'q***@example.org']);
  db.close();
  assert.deepEqual(await findInFiles(dir, ['Ludwig Quasimodo', 'q***@example.org']), []);
});
