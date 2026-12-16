import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/store.js';
import {
  INVITE_WORDS,
  createHomeFor,
  generateInviteCode,
  getMemberBySender,
  joinHome,
  listMembers,
  memberName,
  normalizeCode,
  getHome,
} from '../src/core/homes.js';
import {
  PENDING_TTL_MS,
  addItems,
  catalog,
  clearPending,
  forgetAll,
  getItem,
  getPending,
  historyFor,
  insertPhoto,
  lastAction,
  moveItem,
  deleteItem,
  places,
  renameItem,
  setPending,
  undoGroup,
  commitUndo,
  undoLast,
  photosForItems,
} from '../src/core/items.js';

import { SYSTEM } from '../src/core/secret.js';
const NOW = 1_800_000_000_000;

function world() {
  const db = openDb(':memory:');
  const a = createHomeFor(db, { senderHash: 'hash-a', chatId: 'chat-a', now: NOW });
  return { db, home: a.home, owner: a.member };
}

// ---- schema ----

test('openDb creates every table of the contract, and can be opened twice', () => {
  const db = openDb(':memory:');
  const names = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all()
    .map((r) => r.name);
  for (const t of ['homes', 'members', 'items', 'item_history', 'photos', 'pending', 'undo_log', 'processed_events', 'turns', 'invites', 'join_requests', 'join_failures', 'dashboard_tokens', 'dashboard_sessions']) {
    assert.ok(names.includes(t), `missing table ${t}`);
  }
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
});

test('importing store.js does not open the default database (no ./data in tests)', async () => {
  const mod = await import('../src/store.js');
  assert.equal(typeof mod.openDb, 'function');
  assert.equal(typeof mod.db, 'object');
});

// ---- homes ----

test('invite words: about 100, short, lowercase letters, no duplicates', () => {
  assert.ok(INVITE_WORDS.length >= 90 && INVITE_WORDS.length <= 120);
  assert.equal(new Set(INVITE_WORDS).size, INVITE_WORDS.length);
  for (const w of INVITE_WORDS) assert.match(w, /^[a-z]{3,6}$/);
});

test('createHomeFor makes an owner and a unique WORD-NN code', () => {
  const db = openDb(':memory:');
  const codes = new Set();
  for (let i = 0; i < 60; i++) {
    const { home, member } = createHomeFor(db, { senderHash: `h${i}`, chatId: `c${i}`, now: NOW });
    assert.match(home.invite_code, /^[A-Z]+-\d\d$/);
    assert.equal(member.role, 'owner');
    assert.equal(member.home_id, home.id);
    assert.equal(member.chat_id, `c${i}`);
    codes.add(home.invite_code);
  }
  assert.equal(codes.size, 60);
  assert.equal(getMemberBySender(db, 'h3').sender_hash, 'h3');
  assert.equal(getMemberBySender(db, 'nobody'), null);
  assert.match(generateInviteCode(db), /^[A-Z]+-\d\d$/);
});

test('normalizeCode is forgiving about case, spaces and the dash', () => {
  assert.equal(normalizeCode('maple-42'), 'MAPLE-42');
  assert.equal(normalizeCode('  Maple 42 '), 'MAPLE-42');
  assert.equal(normalizeCode('maple42'), 'MAPLE-42');
});

test('joinHome: case-insensitive code, deletes the empty home of a lone member', () => {
  const db = openDb(':memory:');
  const a = createHomeFor(db, { senderHash: 'a', chatId: 'ca', now: NOW });
  const b = createHomeFor(db, { senderHash: 'b', chatId: 'cb', now: NOW });
  const r = joinHome(db, b.member, a.home.invite_code.toLowerCase(), { now: NOW + 1 });
  assert.equal(r.ok, true);
  assert.equal(r.deletedHome, true);
  assert.equal(r.member.home_id, a.home.id);
  assert.equal(r.member.role, 'member');
  assert.equal(getHome(db, b.home.id), null);
  assert.deepEqual(listMembers(db, a.home.id).map((m) => m.sender_hash), ['a', 'b']);
});

test('joinHome: wrong code changes nothing', () => {
  const { db, home, owner } = world();
  const r = joinHome(db, owner, 'NOPE-00');
  assert.deepEqual(r, { ok: false, reason: 'not_found' });
  assert.equal(getMemberBySender(db, 'hash-a').home_id, home.id);
});

test('joinHome: a member who already has items keeps the old home; joining your own home is a no-op', () => {
  const db = openDb(':memory:');
  const a = createHomeFor(db, { senderHash: 'a', now: NOW });
  const b = createHomeFor(db, { senderHash: 'b', now: NOW });
  addItems(db, { home: b.home, member: b.member, place: 'attic', items: [{ name: 'lamp' }], now: NOW });
  const r = joinHome(db, b.member, a.home.invite_code);
  assert.equal(r.ok, true);
  assert.equal(r.deletedHome, false);
  assert.ok(getHome(db, b.home.id));
  const same = joinHome(db, getMemberBySender(db, 'b'), a.home.invite_code);
  assert.equal(same.already, true);
});

test('joinHome: when the owner leaves a shared home, the next member becomes owner', () => {
  const db = openDb(':memory:');
  const a = createHomeFor(db, { senderHash: 'a', now: NOW });
  const b = createHomeFor(db, { senderHash: 'b', now: NOW });
  joinHome(db, b.member, a.home.invite_code, { now: NOW + 1 });
  const c = createHomeFor(db, { senderHash: 'c', now: NOW + 2 });
  joinHome(db, a.member, c.home.invite_code, { now: NOW + 3 });
  const rest = listMembers(db, a.home.id);
  assert.equal(rest.length, 1);
  assert.equal(rest[0].sender_hash, 'b');
  assert.equal(rest[0].role, 'owner');
});

test('memberName falls back to Member N in join order', () => {
  const db = openDb(':memory:');
  const a = createHomeFor(db, { senderHash: 'a', now: NOW });
  const b = createHomeFor(db, { senderHash: 'b', now: NOW });
  joinHome(db, b.member, a.home.invite_code, { now: NOW + 1 });
  assert.equal(memberName(db, getMemberBySender(db, 'a')), 'Member 1');
  assert.equal(memberName(db, getMemberBySender(db, 'b')), 'Member 2');
  db.prepare("UPDATE members SET display_name = 'Sam' WHERE sender_hash = 'b'").run();
  assert.equal(memberName(db, getMemberBySender(db, 'b')), 'Sam');
});

// ---- items ----

test('addItems stores items, history and the catalog has the exact brain shape', () => {
  const { db, home, owner } = world();
  const r = addItems(db, {
    home,
    member: owner,
    place: ' garage, top shelf ',
    items: [
      { name: 'Christmas lights', description: 'two boxes', tags: ['Decor', 'decor', 'lights'], seasonal: 'Christmas' },
      { name: 'wrapping paper' },
      { name: '   ' },
    ],
    now: NOW,
  });
  assert.equal(r.items.length, 2);
  assert.equal(r.items[0].place, 'garage, top shelf');
  const cat = catalog(db, home.id, SYSTEM);
  assert.equal(cat.length, 2);
  const lights = cat.find((c) => c.name === 'Christmas lights');
  assert.deepEqual(Object.keys(lights).sort(), ['added_by_name', 'description', 'id', 'name', 'place', 'seasonal', 'tags', 'updated_at']);
  assert.deepEqual(lights.tags, ['decor', 'lights']);
  assert.equal(lights.seasonal, 'christmas');
  assert.equal(lights.added_by_name, 'Member 1');
  assert.equal(lights.updated_at, new Date(NOW).toISOString());
  const history = historyFor(db, lights.id, SYSTEM);
  assert.deepEqual(history.map((h) => [h.action, h.to_place]), [['add', 'garage, top shelf']]);
});

test('addItems ignores empty input and a photo of another home', () => {
  const { db, home, owner } = world();
  assert.deepEqual(addItems(db, { home, member: owner, place: '', items: [{ name: 'x' }] }).items, []);
  assert.deepEqual(addItems(db, { home, member: owner, place: 'shed', items: [] }).items, []);
  const other = createHomeFor(db, { senderHash: 'z', now: NOW });
  insertPhoto(db, { id: 'p-other', homeId: other.home.id, path: 'x.jpg', now: NOW });
  const r = addItems(db, { home, member: owner, place: 'shed', items: [{ name: 'saw' }], photoId: 'p-other' });
  assert.equal(r.items[0].photo_id, null);
});

test('places lists distinct places, most recent first, case-insensitive', () => {
  const { db, home, owner } = world();
  addItems(db, { home, member: owner, place: 'Garage', items: [{ name: 'a' }], now: NOW });
  addItems(db, { home, member: owner, place: 'kitchen drawer', items: [{ name: 'b' }], now: NOW + 10 });
  addItems(db, { home, member: owner, place: 'garage', items: [{ name: 'c' }], now: NOW + 20 });
  assert.deepEqual(places(db, home.id, SYSTEM), ['garage', 'kitchen drawer']);
});

test('move and rename write history and update the catalog', () => {
  const { db, home, owner } = world();
  const { items } = addItems(db, { home, member: owner, place: 'shed', items: [{ name: 'spade' }], now: NOW });
  const id = items[0].id;
  assert.equal(moveItem(db, { home, member: owner, itemId: id, newPlace: 'garage', now: NOW + 1 }).place, 'garage');
  assert.equal(renameItem(db, { home, member: owner, itemId: id, newName: 'big spade', now: NOW + 2 }).name, 'big spade');
  assert.deepEqual(historyFor(db, id, SYSTEM).map((h) => h.action), ['add', 'move', 'rename']);
  assert.equal(historyFor(db, id, SYSTEM)[1].from_place, 'shed');
  assert.equal(historyFor(db, id, SYSTEM)[1].to_place, 'garage');
  assert.equal(catalog(db, home.id, SYSTEM)[0].place, 'garage');
});

test('deleteItem is a soft delete: gone from the catalog, row and history stay', () => {
  const { db, home, owner } = world();
  const { items } = addItems(db, { home, member: owner, place: 'shed', items: [{ name: 'spade' }], now: NOW });
  const id = items[0].id;
  assert.ok(deleteItem(db, { home, member: owner, itemId: id, now: NOW + 1 }));
  assert.equal(catalog(db, home.id, SYSTEM).length, 0);
  assert.equal(getItem(db, home.id, id, SYSTEM), null);
  assert.ok(db.prepare('SELECT deleted_at FROM items WHERE id = ?').get(id).deleted_at);
  assert.deepEqual(historyFor(db, id, SYSTEM).map((h) => h.action), ['add', 'delete']);
  assert.equal(deleteItem(db, { home, member: owner, itemId: id }), null);
});

test('items of another home cannot be moved, renamed or deleted', () => {
  const { db, home, owner } = world();
  const other = createHomeFor(db, { senderHash: 'z', now: NOW });
  const { items } = addItems(db, { home: other.home, member: other.member, place: 'attic', items: [{ name: 'trunk' }], now: NOW });
  const id = items[0].id;
  assert.equal(moveItem(db, { home, member: owner, itemId: id, newPlace: 'x' }), null);
  assert.equal(renameItem(db, { home, member: owner, itemId: id, newName: 'x' }), null);
  assert.equal(deleteItem(db, { home, member: owner, itemId: id }), null);
  assert.equal(getItem(db, other.home.id, id, SYSTEM).place, 'attic');
});

// ---- undo ----

test('undo reverts the last action of a member: move, then add, then nothing left', () => {
  const { db, home, owner } = world();
  const { items } = addItems(db, { home, member: owner, place: 'shed', items: [{ name: 'spade' }, { name: 'rake' }], now: NOW });
  assert.match(lastAction(db, owner, home, SYSTEM).summary, /Saved spade, rake in shed/);
  moveItem(db, { home, member: owner, itemId: items[0].id, newPlace: 'garage', now: NOW + 1 });
  assert.match(lastAction(db, owner, home, SYSTEM).summary, /Moved spade from shed to garage/);

  const first = undoLast(db, { home, member: owner, now: NOW + 2 });
  assert.equal(first.ok, true);
  assert.equal(getItem(db, home.id, items[0].id, SYSTEM).place, 'shed');
  // only the last action is kept: the add can no longer be undone
  assert.deepEqual(undoLast(db, { home, member: owner }), { ok: false });
  assert.equal(catalog(db, home.id, SYSTEM).length, 2);
});

test('undo of an add removes all its items; undo of a delete brings the item back', () => {
  const { db, home, owner } = world();
  addItems(db, { home, member: owner, place: 'shed', items: [{ name: 'spade' }, { name: 'rake' }], now: NOW });
  assert.equal(undoLast(db, { home, member: owner, now: NOW + 1 }).ok, true);
  assert.equal(catalog(db, home.id, SYSTEM).length, 0);

  const { items } = addItems(db, { home, member: owner, place: 'attic', items: [{ name: 'lamp' }], now: NOW + 2 });
  deleteItem(db, { home, member: owner, itemId: items[0].id, now: NOW + 3 });
  undoLast(db, { home, member: owner, now: NOW + 4 });
  assert.equal(getItem(db, home.id, items[0].id, SYSTEM).name, 'lamp');
  assert.deepEqual(historyFor(db, items[0].id, SYSTEM).map((h) => h.action), ['add', 'delete', 'restore']);
});

test('undo is per member and a group of changes is one undo step', () => {
  const { db, home, owner } = world();
  const other = createHomeFor(db, { senderHash: 'b', now: NOW });
  joinHome(db, other.member, home.invite_code, { now: NOW + 1 });
  const { items } = addItems(db, { home, member: owner, place: 'shed', items: [{ name: 'a' }, { name: 'b' }], now: NOW });
  assert.deepEqual(undoLast(db, { home, member: other.member }), { ok: false });

  const group = undoGroup();
  moveItem(db, { home, member: owner, itemId: items[0].id, newPlace: 'x', undo: group, now: NOW + 2 });
  moveItem(db, { home, member: owner, itemId: items[1].id, newPlace: 'y', undo: group, now: NOW + 3 });
  commitUndo(db, { home, member: owner, group, now: NOW + 4 });
  assert.equal(undoLast(db, { home, member: owner, now: NOW + 5 }).ok, true);
  assert.deepEqual(catalog(db, home.id, SYSTEM).map((c) => c.place), ['shed', 'shed']);
});

// ---- pending ----

test('pending: set, get, clear, replace and 30 minute expiry', () => {
  const { db, owner } = world();
  setPending(db, owner, 'need_place', { items: [{ name: 'lamp' }], photoId: 'p1' }, NOW);
  assert.deepEqual(getPending(db, owner, NOW + 1000), {
    kind: 'need_place',
    payload: { items: [{ name: 'lamp' }], photoId: 'p1' },
    created_at: NOW,
  });
  setPending(db, owner, 'confirm_forget', {}, NOW + 2000);
  assert.equal(getPending(db, owner, NOW + 3000).kind, 'confirm_forget');
  clearPending(db, owner);
  assert.equal(getPending(db, owner, NOW + 3000), null);

  setPending(db, owner, 'need_place', {}, NOW);
  assert.ok(getPending(db, owner, NOW + PENDING_TTL_MS));
  assert.equal(getPending(db, owner, NOW + PENDING_TTL_MS + 1), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM pending').get().n, 0, 'expired row is removed');
  assert.throws(() => setPending(db, owner, 'bogus', {}), /unknown pending kind/);
});

// ---- photos and forgetAll ----

test('photosForItems: same home, with a photo, one per distinct photo, at most 3', () => {
  const { db, home, owner } = world();
  for (const id of ['p1', 'p2', 'p3', 'p4']) insertPhoto(db, { id, homeId: home.id, path: `${id}.jpg`, now: NOW });
  const box = addItems(db, { home, member: owner, place: 'box', items: [{ name: 'a' }, { name: 'b' }], photoId: 'p1', now: NOW }).items;
  const others = ['p2', 'p3', 'p4'].map((p, i) => addItems(db, { home, member: owner, place: 'x', items: [{ name: `n${i}` }], photoId: p, now: NOW }).items[0]);
  const noPhoto = addItems(db, { home, member: owner, place: 'x', items: [{ name: 'plain' }], now: NOW }).items[0];
  const ids = [box[0].id, box[1].id, noPhoto.id, 'unknown-id', ...others.map((o) => o.id)];
  const got = photosForItems(db, home.id, ids, SYSTEM, 3);
  assert.deepEqual(got.map((g) => g.photoId), ['p1', 'p2', 'p3']);
  assert.deepEqual(photosForItems(db, 'another-home', ids, SYSTEM), []);
});

test('forgetAll removes items, history, photo rows, pending and undo, and returns the file paths', () => {
  const { db, home, owner } = world();
  insertPhoto(db, { id: 'p1', homeId: home.id, path: 'photos/h/p1.jpg', now: NOW });
  insertPhoto(db, { id: 'p2', homeId: home.id, path: 'photos/h/p2.jpg', now: NOW });
  const { items } = addItems(db, { home, member: owner, place: 'box', items: [{ name: 'a' }], photoId: 'p1', now: NOW });
  setPending(db, owner, 'confirm_forget', {}, NOW);
  const other = createHomeFor(db, { senderHash: 'z', now: NOW });
  addItems(db, { home: other.home, member: other.member, place: 'attic', items: [{ name: 'keep me' }], now: NOW });

  const paths = forgetAll(db, home);
  assert.deepEqual(paths.sort(), ['photos/h/p1.jpg', 'photos/h/p2.jpg']);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM items WHERE home_id = ?').get(home.id).n, 0);
  assert.equal(historyFor(db, items[0].id, SYSTEM).length, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM photos WHERE home_id = ?').get(home.id).n, 0);
  assert.equal(getPending(db, owner, NOW), null);
  assert.equal(lastAction(db, owner, home, SYSTEM), null);
  assert.equal(catalog(db, other.home.id, SYSTEM).length, 1, 'other homes are untouched');
  assert.ok(getMemberBySender(db, 'hash-a'), 'members stay');
});

test('forgetAll also removes the cached upload ids of the deleted photos, and works when that table does not exist', () => {
  const { db, home, owner } = world();
  insertPhoto(db, { id: 'p1', homeId: home.id, path: 'photos/h/p1.jpg', now: NOW });
  addItems(db, { home, member: owner, place: 'box', items: [{ name: 'a' }], photoId: 'p1', now: NOW });
  // media.js creates photo_uploads lazily: without it there is nothing to clean and nothing may fail
  assert.deepEqual(forgetAll(db, home), ['photos/h/p1.jpg']);

  insertPhoto(db, { id: 'p2', homeId: home.id, path: 'photos/h/p2.jpg', now: NOW });
  const other = createHomeFor(db, { senderHash: 'z', now: NOW });
  insertPhoto(db, { id: 'p3', homeId: other.home.id, path: 'photos/o/p3.jpg', now: NOW });
  db.exec('CREATE TABLE photo_uploads (photo_id TEXT PRIMARY KEY, attachment_id TEXT, expires_at INTEGER)');
  const cache = db.prepare('INSERT INTO photo_uploads (photo_id, attachment_id, expires_at) VALUES (?, ?, ?)');
  cache.run('p2', 'att_2', NOW + 1000);
  cache.run('p3', 'att_3', NOW + 1000);

  forgetAll(db, home);
  assert.deepEqual(db.prepare('SELECT photo_id FROM photo_uploads').all().map((r) => r.photo_id), ['p3'], 'only the other home keeps its cache row');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM photos WHERE home_id = ?').get(other.home.id).n, 1);
});
