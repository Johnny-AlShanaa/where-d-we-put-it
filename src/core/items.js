// Items, places, history, undo, pending questions and photo rows. Every function takes the
// database first. Every item query is scoped by home id: an item of another home is never touched.
import crypto from 'node:crypto';
import { transaction } from '../store.js';
import { foodKey, isShoppingList, namesFoodPlace, sameFoodTranslated } from './food.js';
import { memberNames } from './homes.js';
import { seal } from './crypto.js';
import { unlinkHomeGroups } from './groups.js';
import { SYSTEM, canSee, isRealDay, lazyMembers, memberIdSet, secretOf, secretText, stillSecret } from './secret.js';

export const PENDING_TTL_MS = 30 * 60 * 1000;
export const MAX_ITEMS_PER_ADD = 40; // the same number the brain allows in one add_items; more is refused, never cut
export const CATALOG_LIMIT = 500;
export const MAX_COUNT = 99999; // how many of a thing: a whole number from 0 (none left) to this
export const MAX_HOLDER_CHARS = 60;
export const MAX_DESCRIPTION_CHARS = 500;
export const MAX_PLACE_CHARS = 200;

const idOf = (x) => (x && typeof x === 'object' ? x.id : x);
const text = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '');
const nul = (v) => (v === undefined ? null : v);

function rowToItem(r) {
  if (!r) return null;
  let tags = [];
  try {
    tags = JSON.parse(r.tags || '[]');
  } catch {
    tags = [];
  }
  // secret: who keeps the thing from whom, as an object (null when it is no secret); secret_until stays the plain day
  return { ...r, tags: Array.isArray(tags) ? tags : [], secret: secretOf(r) };
}

/** A count is a whole number from 0 to MAX_COUNT, else null (not counted). */
export function cleanCount(v) {
  return Number.isInteger(v) && v >= 0 && v <= MAX_COUNT ? v : null;
}

/** Who has an item: the person as the member said it (one line, at most MAX_HOLDER_CHARS), or null for nobody. */
export function cleanHolder(v) {
  return text(v, MAX_HOLDER_CHARS) || null;
}

function cleanItem(raw) {
  const name = text(raw?.name, 120);
  if (!name) return null;
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.map((t) => text(t, 40).toLowerCase()).filter(Boolean))].slice(0, 12)
    : [];
  return {
    name,
    description: text(raw.description, MAX_DESCRIPTION_CHARS),
    tags,
    seasonal: text(raw.seasonal, 40).toLowerCase() || null,
    count: cleanCount(raw.count),
  };
}

function writeHistory(db, { itemId, action, from = null, to = null, memberId, now }) {
  db.prepare(
    'INSERT INTO item_history (item_id, action, from_place, to_place, by_member, at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(itemId, action, seal(db, 'item_history.from_place', nul(from)), seal(db, 'item_history.to_place', nul(to)), nul(memberId), now);
}

// ---- photos ----

/** Record a stored photo (the file itself is written by media.js). */
export function insertPhoto(db, { id, homeId, path, mime = null, size = null, now = Date.now() }) {
  db.prepare('INSERT INTO photos (id, home_id, path, mime, size, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
    id,
    homeId,
    path,
    mime,
    size,
    now,
  );
}

export function getPhoto(db, homeId, photoId) {
  const row = db.prepare('SELECT * FROM photos WHERE id = ? AND home_id = ?').get(photoId, homeId);
  return row ? { ...row } : null;
}

/**
 * Photos to send back with a reply: for the given item ids (same home, not deleted, with a photo, and visible to the
 * viewer), one entry per distinct photo, at most `max`. Items from a photo of an open box share one photo. A photo that
 * also belongs to a thing the viewer may not see is not sent: it would show that thing.
 * @returns {{itemId: string, photoId: string}[]}
 */
export function photosForItems(db, homeId, itemIds, viewer, max = 3, now = Date.now()) {
  needViewer(viewer);
  const out = [];
  const seen = new Set();
  const members = lazyMembers(db, homeId);
  const get = db.prepare('SELECT * FROM items WHERE id = ? AND home_id = ? AND deleted_at IS NULL');
  for (const id of Array.isArray(itemIds) ? itemIds : []) {
    if (typeof id !== 'string') continue;
    const row = get.get(id, homeId);
    if (!row || !row.photo_id || seen.has(row.photo_id)) continue;
    if (!canSee(members, row, viewer, now) || photoShowsHidden(db, homeId, row.photo_id, viewer, now, members)) continue;
    seen.add(row.photo_id);
    out.push({ itemId: row.id, photoId: row.photo_id });
    if (out.length >= max) break;
  }
  return out;
}

/** True when a photo is also the photo of a live thing this viewer may not see (a box photographed with a present in it). */
export function photoShowsHidden(db, homeId, photoId, viewer, now = Date.now(), members = lazyMembers(db, homeId)) {
  needViewer(viewer);
  return db
    .prepare('SELECT * FROM items WHERE photo_id = ? AND home_id = ? AND deleted_at IS NULL')
    .all(photoId, homeId)
    .some((r) => !canSee(members, r, viewer, now));
}

// ---- reading ----

/**
 * Every read of items for a person says who is asking: a member id, null for the family group (where nobody is told apart,
 * so no secret is shown) or SYSTEM (code that never shows an item to a person). There is no default on purpose: a read
 * that forgot to say it fails here instead of leaking.
 */
function needViewer(viewer) {
  if (viewer === SYSTEM || viewer === null || typeof viewer === 'string') return viewer;
  throw new TypeError('a viewer is required: a member id, null (group chat) or SYSTEM');
}

// Changes are made by a member, who is the viewer unless the caller says otherwise (null in the group chat).
const AS_MEMBER = Symbol('as-member');
const viewerOf = (viewer, memberId) => (viewer === AS_MEMBER ? needViewer(memberId) : needViewer(viewer));

/** The live item of this home, whoever may see it. Only for code that has checked who may, or that changes it. */
function rawItem(db, homeId, itemId) {
  if (typeof itemId !== 'string') return null;
  return rowToItem(db.prepare('SELECT * FROM items WHERE id = ? AND home_id = ? AND deleted_at IS NULL').get(itemId, homeId));
}

/** The live items of a home that this viewer may see, newest change first. */
function visibleRows(db, homeId, viewer, now, members = lazyMembers(db, homeId)) {
  return db
    .prepare('SELECT * FROM items WHERE home_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC, rowid DESC')
    .all(homeId)
    .map(rowToItem)
    .filter((r) => canSee(members, r, viewer, now));
}

/**
 * One live item of this home that the viewer may see, or null. Null also for an id of another home and for a secret that
 * is kept from the viewer: it answers exactly like an id that does not exist.
 */
export function getItem(db, homeId, itemId, viewer, now = Date.now()) {
  needViewer(viewer);
  const item = rawItem(db, homeId, itemId);
  return item && canSee(lazyMembers(db, homeId), item, viewer, now) ? item : null;
}

/** How many live items the viewer may see. */
export function countItems(db, homeId, viewer, now = Date.now()) {
  needViewer(viewer);
  const live = `home_id = ? AND deleted_at IS NULL`;
  if (viewer === SYSTEM) return db.prepare(`SELECT COUNT(*) AS n FROM items WHERE ${live}`).get(homeId).n;
  const plain = db.prepare(`SELECT COUNT(*) AS n FROM items WHERE ${live} AND COALESCE(secret, '') = ''`).get(homeId).n;
  const members = lazyMembers(db, homeId);
  const kept = db.prepare(`SELECT * FROM items WHERE ${live} AND COALESCE(secret, '') <> ''`).all(homeId).map(rowToItem);
  return plain + kept.filter((r) => canSee(members, r, viewer, now)).length;
}

/**
 * The catalog in the exact shape the brain expects, newest change first, of the things this viewer may see. A secret that
 * is on carries a `secret` line ("secret from Mia before 2026-12-26") for the people who may see the thing.
 */
export function catalog(db, homeId, viewer, limit = CATALOG_LIMIT, now = Date.now()) {
  needViewer(viewer);
  const names = memberNames(db, homeId);
  const members = lazyMembers(db, homeId);
  return visibleRows(db, homeId, viewer, now, members)
    .slice(0, limit)
    .map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description,
      place: r.place,
      tags: r.tags,
      seasonal: r.seasonal,
      added_by_name: names.get(r.added_by) || 'Someone',
      updated_at: new Date(r.updated_at).toISOString(),
      // only items that have a holder or a count carry these keys, so the model's lines grow only for them
      ...(r.held_by ? { held_by: r.held_by, held_since: new Date(r.held_since ?? r.updated_at).toISOString() } : {}),
      ...(r.count !== null && r.count !== undefined ? { count: r.count } : {}),
      ...(stillSecret(members, r, now) ? { secret: secretText(r, names) } : {}),
    }));
}

export const EXPORT_LIMIT = 1000;

/**
 * Everything saved in a home, for the PDF list: name, description, place, who saved it and when (a member
 * id and the first save time), who has it right now and since when, how many there are, and the stored photo
 * if there is one (its file path and type). Newest change first, at most EXPORT_LIMIT. Phone numbers and
 * hashes are not part of it. A list is printed and passed around, so it has NO secret in it, also not for the member who
 * keeps one, and no photo that is also the photo of a secret.
 */
export function listForExport(db, homeId, limit = EXPORT_LIMIT, now = Date.now()) {
  const members = lazyMembers(db, homeId);
  const rows = db
    .prepare(
      `SELECT i.id, i.name, i.description, i.place, i.added_by, i.created_at, i.updated_at,
              i.held_by, i.held_since, i.count, i.photo_id, i.secret, i.secret_until, i.home_id,
              p.path AS photo_path, p.mime AS photo_mime
       FROM items i LEFT JOIN photos p ON p.id = i.photo_id AND p.home_id = i.home_id
       WHERE i.home_id = ? AND i.deleted_at IS NULL ORDER BY i.updated_at DESC, i.rowid DESC`,
    )
    .all(homeId)
    .map((r) => ({ ...r }));
  const secretPhotos = new Set(rows.filter((r) => r.photo_id && stillSecret(members, r, now)).map((r) => r.photo_id));
  return rows
    .filter((r) => !stillSecret(members, r, now))
    .slice(0, limit)
    .map(({ secret, secret_until, home_id, ...r }) =>
      secretPhotos.has(r.photo_id) ? { ...r, photo_id: null, photo_path: null, photo_mime: null } : r,
    );
}

const asciiFold = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase()); // what SQLite's NOCASE folds

/**
 * Distinct places already used in this home by things the viewer may see, most recently used first (letter case ignored,
 * and the spelling of the most recent use is the one returned). Done here and not in SQL because the place is stored sealed.
 */
export function places(db, homeId, viewer, now = Date.now()) {
  needViewer(viewer);
  const seen = new Set();
  const out = [];
  for (const { place } of visibleRows(db, homeId, viewer, now)) {
    const key = asciiFold(String(place));
    if (!key || seen.has(key)) continue; // a thing lent before its place was known has none (src/core/loan.js)
    seen.add(key);
    out.push(place);
  }
  return out;
}

/** The place history of an item, when the viewer may see the item (else nothing, as for an item that does not exist). */
export function historyFor(db, itemId, viewer, now = Date.now()) {
  needViewer(viewer);
  const row = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId);
  if (row && !canSee(lazyMembers(db, row.home_id), rowToItem(row), viewer, now)) return [];
  return historyRows(db, itemId);
}

function historyRows(db, itemId) {
  return db
    .prepare('SELECT action, from_place, to_place, by_member, at FROM item_history WHERE item_id = ? ORDER BY id')
    .all(itemId)
    .map((r) => ({ ...r }));
}

// ---- undo bookkeeping ----

/** A batch that collects the inverse of every change made while handling one message. */
export function undoGroup() {
  return { ops: [], summaries: [] };
}

function track(db, { home, member, undo, now }, ops, summary) {
  if (undo) {
    undo.ops.push(...ops);
    undo.summaries.push(summary);
  } else {
    recordUndo(db, { home, member, ops, summary, now });
  }
}

/** Remember the inverse of the last action of a member (replaces the previous one). */
export function recordUndo(db, { home, member, ops, summary, now = Date.now() }) {
  if (!ops || ops.length === 0) return;
  transaction(db, () => {
    db.prepare('DELETE FROM undo_log WHERE member_id = ?').run(idOf(member));
    db.prepare('INSERT INTO undo_log (member_id, home_id, inverse, summary, at) VALUES (?, ?, ?, ?, ?)').run(
      idOf(member),
      idOf(home),
      seal(db, 'undo_log.inverse', JSON.stringify(ops)),
      seal(db, 'undo_log.summary', String(summary || '').slice(0, 300)),
      now,
    );
  });
}

/** Store a finished group as the member's undoable action. */
export function commitUndo(db, { home, member, group, now = Date.now() }) {
  if (!group || group.ops.length === 0) return;
  recordUndo(db, { home, member, ops: group.ops, summary: group.summaries.join('; '), now });
}

/** True when a stored undo step touches a thing this viewer may not see (a thing that is gone from the table counts as seen). */
function touchesHidden(db, homeId, inverse, viewer, now) {
  if (viewer === SYSTEM) return false;
  let ops = [];
  try {
    ops = JSON.parse(inverse);
  } catch {
    return true; // a step that cannot be read is not shown
  }
  const members = lazyMembers(db, homeId);
  const get = db.prepare('SELECT * FROM items WHERE id = ? AND home_id = ?');
  return (Array.isArray(ops) ? ops : []).some((op) => {
    // a step of a box of the move (set_box) lists the things it moved in `moves`
    const ids = [op?.item_id, ...(Array.isArray(op?.moves) ? op.moves.map((m) => m?.item_id) : [])];
    return ids.some((id) => {
      const row = typeof id === 'string' ? get.get(id, homeId) : null;
      return Boolean(row) && !canSee(members, rowToItem(row), viewer, now);
    });
  });
}

/**
 * What undo would revert (the brain's `lastAction`), or null. A step that touched a thing the viewer may not see is not
 * shown at all: its words (what was saved, where) could name it.
 */
export function lastAction(db, member, home, viewer, now = Date.now()) {
  needViewer(viewer);
  const row = db
    .prepare('SELECT summary, inverse FROM undo_log WHERE member_id = ? AND home_id = ? ORDER BY id DESC LIMIT 1')
    .get(idOf(member), idOf(home));
  if (!row || touchesHidden(db, idOf(home), row.inverse, viewer, now)) return null;
  return { summary: row.summary };
}

function setDeleted(db, homeId, itemId, memberId, now) {
  const item = rawItem(db, homeId, itemId);
  if (!item) return null;
  db.prepare('UPDATE items SET deleted_at = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(now, now, itemId, homeId);
  writeHistory(db, { itemId, action: 'delete', from: item.place, memberId, now });
  return item;
}

function setRestored(db, homeId, itemId, memberId, now) {
  const row = db.prepare('SELECT * FROM items WHERE id = ? AND home_id = ? AND deleted_at IS NOT NULL').get(itemId, homeId);
  if (!row) return null;
  db.prepare('UPDATE items SET deleted_at = NULL, updated_at = ? WHERE id = ? AND home_id = ?').run(now, itemId, homeId);
  writeHistory(db, { itemId, action: 'restore', to: row.place, memberId, now });
  return rowToItem(row);
}

function setPlace(db, homeId, itemId, place, memberId, now) {
  const item = rawItem(db, homeId, itemId);
  if (!item) return null;
  db.prepare('UPDATE items SET place = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(seal(db, 'items.place', place), now, itemId, homeId);
  writeHistory(db, { itemId, action: 'move', from: item.place || null, to: place || null, memberId, now });
  return item;
}

function setName(db, homeId, itemId, name, memberId, now) {
  const item = rawItem(db, homeId, itemId);
  if (!item) return null;
  db.prepare('UPDATE items SET name = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(seal(db, 'items.name', name), now, itemId, homeId);
  writeHistory(db, { itemId, action: 'rename', from: item.place, to: item.place, memberId, now });
  return item;
}

/** Write who has an item and since when (null, null: it is at its place). The place is never touched here. */
function setHeld(db, homeId, itemId, { holder, since }, now) {
  const item = rawItem(db, homeId, itemId);
  if (!item) return null;
  db.prepare('UPDATE items SET held_by = ?, held_since = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(
    seal(db, 'items.held_by', holder),
    holder ? since : null,
    now,
    itemId,
    homeId,
  );
  return item;
}

function setCounted(db, homeId, itemId, count, now) {
  const item = rawItem(db, homeId, itemId);
  if (!item) return null;
  db.prepare('UPDATE items SET count = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(count, now, itemId, homeId);
  return item;
}

function setDescribed(db, homeId, itemId, description, now) {
  const item = rawItem(db, homeId, itemId);
  if (!item) return null;
  db.prepare('UPDATE items SET description = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(seal(db, 'items.description', description), now, itemId, homeId);
  return item;
}

function setPictured(db, homeId, itemId, photoId, now) {
  const item = rawItem(db, homeId, itemId);
  if (!item) return null;
  db.prepare('UPDATE items SET photo_id = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(photoId, now, itemId, homeId);
  return item;
}

/** What the secret columns hold, as a clean {by, from, names} and a date, or nulls (nothing is kept secret). */
function cleanSecret(s) {
  if (!s || typeof s !== 'object' || typeof s.by !== 'string' || !s.by) return null;
  const from = Array.isArray(s.from) ? [...new Set(s.from.filter((id) => typeof id === 'string' && id))] : null;
  const names = Array.isArray(s.names) ? s.names.map((n) => text(n, 60)).filter(Boolean).slice(0, 10) : [];
  // `gone`: the contacts (sender hashes) of removed members this was kept from, so that they stay kept out when they come back (src/core/homes.js)
  const gone = Array.isArray(s.gone) ? [...new Set(s.gone.filter((h) => typeof h === 'string' && h))].slice(-20) : [];
  return { by: s.by, from: from && from.length > 0 ? from : null, names, ...(gone.length > 0 ? { gone } : {}) };
}

/** Write the secret of an item (null: not a secret) and its last secret day. No place history: a secret is not a place. */
function setKept(db, homeId, itemId, secret, until, now) {
  const item = rawItem(db, homeId, itemId);
  if (!item) return null;
  const kept = cleanSecret(secret);
  db.prepare('UPDATE items SET secret = ?, secret_until = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(
    seal(db, 'items.secret', kept ? JSON.stringify(kept) : null),
    kept && isRealDay(until) ? until : null,
    now,
    itemId,
    homeId,
  );
  return item;
}

/**
 * The inverse op that puts back whoever had the item (nobody, when it was at its place). `expect` is who has it after the change
 * the op takes back (null: nobody): see `expect` below.
 */
const holderOp = (item, expect) => ({ op: 'set_holder', item_id: item.id, holder: item.held_by ?? null, since: item.held_by ? (item.held_since ?? null) : null, expect: expect ?? null });

/** The inverse op that puts back what was kept secret about an item (nothing, when it was no secret). */
const keptOp = (item) => ({ op: 'set_secret', item_id: item.id, secret: item.secret ?? null, until: item.secret_until ?? null });

const BOX_STATES = ['planned', 'packed', 'arrived', 'unpacked'];

/**
 * Take back one step of a box of the move (src/core/move.js): the things it moved go back to where they were, and the box
 * to the state, room and `back` record it had before (its version goes up, like with every change). Like every undo it puts
 * things back wherever they are now. Null when there was nothing to put back (the box and the things are gone).
 * @returns {{name: string, home_id: string, secret?: object, secret_until?: string} | null} an item-like for the line that says
 *   what was undone: the name of the box, carrying the secret of a thing it moved (if one is still kept) so that the caller
 *   neither names the box to somebody who must not know nor puts the answer on the public mirror
 */
function restoreBox(db, homeId, op, memberId, now) {
  let touched = false;
  const members = lazyMembers(db, homeId);
  let kept = null;
  for (const m of Array.isArray(op.moves) ? op.moves : []) {
    const before = typeof m?.item_id === 'string' && typeof m.place === 'string' ? setPlace(db, homeId, m.item_id, m.place, memberId, now) : null;
    if (!before) continue;
    touched = true;
    if (!kept && stillSecret(members, before, now)) kept = before;
  }
  const box = db.prepare('SELECT id FROM move_boxes WHERE id = ? AND home_id = ?').get(String(op.box_id), homeId);
  if (box && BOX_STATES.includes(op.state) && typeof op.room === 'string' && op.room) {
    db.prepare('UPDATE move_boxes SET state = ?, room = ?, back = ?, version = version + 1, by_member = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(
      op.state,
      seal(db, 'move_boxes.room', op.room),
      seal(db, 'move_boxes.back', typeof op.back === 'string' ? op.back : null),
      memberId,
      now,
      box.id,
      homeId,
    );
    touched = true;
  }
  if (!touched) return null;
  return { name: text(op.name, 120), home_id: homeId, ...(kept ? { secret: kept.secret, secret_until: kept.secret_until } : {}) };
}

/** Does the item still have what the undo step's op left in the one field it writes? Ops with no `expect` (older steps) always do. */
function stillAsLeft(item, op) {
  if (!Object.hasOwn(op, 'expect')) return true;
  const e = op.expect;
  switch (op.op) {
    case 'set_place':
    case 'remove': // a thing that was saved: it is still at the place it was saved at
      return normPlace(item.place) === normPlace(e);
    case 'set_name':
      return normPlace(item.name) === normPlace(e);
    case 'set_holder':
      return normPlace(item.held_by) === normPlace(e);
    case 'set_count':
      return (item.count ?? null) === (e ?? null);
    case 'set_description':
      return (item.description ?? '') === (e ?? '');
    case 'set_photo':
      return (item.photo_id ?? null) === (e ?? null);
    default:
      return true;
  }
}

/**
 * Revert the member's last action. The inverse ops run newest first.
 * Every inverse op that puts back a field of an item carries `expect`, the value that field had right after the change it takes
 * back. Undo puts a field back only while it still has that value: when somebody else (or the page) changed the item since,
 * nothing at all is undone (the ops already run are rolled back), the step is dropped and the answer is `stale`. Steps stored
 * before `expect` existed carry none and are undone as before.
 * In the group chat (viewer null) a step that touched a secret is neither shown nor undone: it stays for the private chat,
 * and the group is told the same as when there is nothing to undo. In the private chat the names told are only those
 * of things the member may see.
 * @returns {{ok: true, summary: string, names: string} | {ok: false, stale?: true}} names: the things it was about, in no language
 */
export function undoLast(db, { home, member, viewer = AS_MEMBER, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const seeing = viewerOf(viewer, memberId);
  return transaction(db, () => {
    const row = db.prepare('SELECT * FROM undo_log WHERE member_id = ? ORDER BY id DESC LIMIT 1').get(memberId);
    if (!row) return { ok: false };
    if (seeing === null && row.home_id === homeId && touchesHidden(db, homeId, row.inverse, null, now)) return { ok: false };
    db.prepare('DELETE FROM undo_log WHERE member_id = ?').run(memberId);
    if (row.home_id !== homeId) return { ok: false };
    let ops = [];
    try {
      ops = JSON.parse(row.inverse);
    } catch {
      return { ok: false };
    }
    db.exec('SAVEPOINT undo_step'); // a step that turns out to be stale is taken back as a whole
    let applied = 0;
    let stale = false;
    let secret = false; // the step touched a thing that is (or was just made) a secret: the caller keeps the answer off the public mirror
    const names = new Set();
    const members = lazyMembers(db, homeId);
    const after = (id) => (typeof id === 'string' ? rowToItem(db.prepare('SELECT * FROM items WHERE id = ? AND home_id = ?').get(id, homeId)) : null);
    for (const op of [...ops].reverse()) {
      let done = null;
      const live = typeof op?.item_id === 'string' ? rawItem(db, homeId, op.item_id) : null;
      if (live && !stillAsLeft(live, op)) {
        stale = true;
        break;
      }
      if (op.op === 'remove') done = setDeleted(db, homeId, op.item_id, memberId, now);
      else if (op.op === 'restore') done = setRestored(db, homeId, op.item_id, memberId, now);
      else if (op.op === 'set_place') done = setPlace(db, homeId, op.item_id, op.place, memberId, now);
      else if (op.op === 'set_name') done = setName(db, homeId, op.item_id, op.name, memberId, now);
      else if (op.op === 'set_holder') done = setHeld(db, homeId, op.item_id, { holder: op.holder ?? null, since: op.since ?? null }, now);
      else if (op.op === 'set_count') done = setCounted(db, homeId, op.item_id, cleanCount(op.count), now);
      else if (op.op === 'set_description') done = setDescribed(db, homeId, op.item_id, text(op.description, MAX_DESCRIPTION_CHARS), now);
      else if (op.op === 'set_photo') done = setPictured(db, homeId, op.item_id, op.photo_id && getPhoto(db, homeId, op.photo_id) ? op.photo_id : null, now);
      else if (op.op === 'set_secret') done = setKept(db, homeId, op.item_id, op.secret, op.until, now);
      else if (op.op === 'touch') done = rawItem(db, homeId, op.item_id); // saved again as it was: nothing to put back
      else if (op.op === 'set_box') done = restoreBox(db, homeId, op, memberId, now); // one step of a box of the move, with the things it moved
      if (done) applied++;
      if (done && (stillSecret(members, done, now) || stillSecret(members, after(op.item_id) ?? done, now))) secret = true;
      // a thing that is hidden from the member is put back like the rest but never named
      if (done?.name && canSee(members, after(op.item_id) ?? done, seeing, now)) names.add(done.name);
    }
    if (stale) {
      db.exec('ROLLBACK TO undo_step');
      db.exec('RELEASE undo_step');
      return { ok: false, stale: true };
    }
    db.exec('RELEASE undo_step');
    const told = [...names].reverse();
    return applied > 0 ? { ok: true, ...(secret ? { secret } : {}), summary: row.summary, names: told.slice(0, 5).join(', ') + (told.length > 5 ? ` +${told.length - 5}` : '') } : { ok: false };
  });
}

// ---- changing items ----

const list = (names) => names.slice(0, 5).join(', ') + (names.length > 5 ? ` and ${names.length - 5} more` : '');

/**
 * The same thing saved again at the same place ("the drill is in the cellar" twice, a second photo of the same box) is
 * one entry, not two: the newer photo and number win, a description only fills an empty one, and it is at its place, so
 * nobody has it any more and it is not used up (a count of 0 becomes "not counted"). A thing that was lent before its place
 * was known (no place yet) takes the place it is saved at now and keeps whoever has it; `holder` (saved again as lent)
 * says who has it now. Returns the inverse ops.
 */
function saveAgain(db, homeId, before, { photo, count, description, place, holder, memberId }, now) {
  const ops = [];
  const adopted = Boolean(place) && !before.place;
  if (adopted) {
    setPlace(db, homeId, before.id, place, memberId, now);
    ops.push({ op: 'set_place', item_id: before.id, place: '', expect: place });
  }
  if (photo && photo !== before.photo_id) {
    setPictured(db, homeId, before.id, photo, now);
    ops.push({ op: 'set_photo', item_id: before.id, photo_id: before.photo_id ?? null, expect: photo });
  }
  const left = count ?? (before.count === 0 ? null : before.count ?? null);
  if (left !== (before.count ?? null)) {
    setCounted(db, homeId, before.id, left, now);
    ops.push({ op: 'set_count', item_id: before.id, count: before.count ?? null, expect: left });
  }
  if (description && !before.description) {
    setDescribed(db, homeId, before.id, description, now);
    ops.push({ op: 'set_description', item_id: before.id, description: '', expect: description });
  }
  const holds = holder ?? (adopted ? before.held_by : null);
  if (normPlace(holds) !== normPlace(before.held_by)) {
    setHeld(db, homeId, before.id, { holder: holds, since: now }, now);
    ops.push(holderOp(before, holds));
  }
  if (ops.length > 0) return ops;
  db.prepare('UPDATE items SET updated_at = ? WHERE id = ? AND home_id = ?').run(now, before.id, homeId);
  return [{ op: 'touch', item_id: before.id }];
}

/**
 * A request to keep something secret, made safe: `from` is a list of members of this home or null (everybody but the
 * member), a list with no member in it is "everybody" (never "nobody"), the date is a real day or null.
 * @returns {{secret: {by: string, from: string[] | null, names: string[]}, until: string | null} | null}
 */
function secretRequest(db, homeId, memberId, request) {
  if (!request || typeof request !== 'object') return null;
  const ids = memberIdSet(db, homeId);
  const from = Array.isArray(request.from) ? request.from.filter((id) => typeof id === 'string' && id !== memberId && ids.has(id)) : null;
  const secret = cleanSecret({ by: memberId, from: from && from.length > 0 ? from : null, names: request.names });
  return { secret, until: isRealDay(request.until) ? request.until : null };
}

/**
 * Save new items, all at one place (and all with the same photo, if any). More than MAX_ITEMS_PER_ADD items
 * are refused as a whole (an empty result), never cut. A thing that is already saved under the same name at the same
 * place is updated (saveAgain), so the same sentence or the same box photographed twice never makes a second entry.
 * What was used up there ("Eggs", count 0) is also found as "egg", a food also under its name in another script, and what was on a shopping list is bought: off the list.
 * `holder`: somebody has the things right now, since `now` (a thing lent before it was saved, src/core/loan.js); `place` may
 * then be empty ("no home place yet"), and a thing saved without a place that is saved again with one takes it.
 * `secret`: {from, names, until}, the things are kept secret from those members (src/core/secret.js). A secret thing is
 * always a new entry of its own, and no secret thing is ever the entry that a plain save merges into: whoever saves the same
 * name at the same place finds no trace of it.
 * `undo`: pass an undoGroup() to batch several changes into one undo step; without it every call
 * records its own undo step.
 * @returns {{items: object[], summary: string}} items is empty when nothing valid was given
 */
export function addItems(db, { home, member, place, items, photoId = null, holder = null, secret = null, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const where = text(place, 200);
  const who = cleanHolder(holder);
  const given = Array.isArray(items) ? items : [];
  if (given.length > MAX_ITEMS_PER_ADD) return { items: [], summary: '' }; // refused whole: a cut list would make the reply claim more than was saved
  const clean = given.map(cleanItem).filter(Boolean);
  if ((!where && !who) || clean.length === 0) return { items: [], summary: '' };

  return transaction(db, () => {
    const photo = photoId && getPhoto(db, homeId, photoId) ? photoId : null;
    const kept = secretRequest(db, homeId, memberId, secret);
    const insert = db.prepare(
      `INSERT INTO items (id, home_id, name, description, place, tags, seasonal, photo_id, added_by, created_at, updated_at, count, held_by, held_since, secret, secret_until)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const here = new Map(); // what is saved at this place already, by name
    const usedUp = new Map(); // and what was there and is used up, by kind of food
    const food = []; // in a fridge or pantry: to find a food that is saved under its name in another language
    const toBuy = new Map(); // what is on a shopping list
    const unplaced = new Map(); // and what has no place yet (lent before it was saved)
    const members = lazyMembers(db, homeId);
    // A secret thing is new every time, and a plain save never meets one: the rows that are a secret are left out here.
    const known = kept ? [] : db.prepare('SELECT * FROM items WHERE home_id = ? AND deleted_at IS NULL ORDER BY updated_at, rowid').all(homeId);
    for (const row of known) {
      if (stillSecret(members, row, now)) continue;
      if (normPlace(row.place) === normPlace(where)) {
        here.set(normPlace(row.name), row.id);
        if (row.count === 0) usedUp.set(foodKey(row.name), row.id);
        if (namesFoodPlace(where)) food.push(rowToItem(row));
      } else if (!row.place) unplaced.set(normPlace(row.name), row.id);
      else if (isShoppingList(row.place)) toBuy.set(foodKey(row.name), row.id);
    }
    const ops = [];
    const saved = clean.map((c) => {
      const again = here.get(normPlace(c.name)) ?? usedUp.get(foodKey(c.name)) ?? food.find((f) => sameFoodTranslated(f, c))?.id ?? unplaced.get(normPlace(c.name));
      if (again) {
        ops.push(...saveAgain(db, homeId, rawItem(db, homeId, again), { photo, count: c.count, description: c.description, place: where, holder: who, memberId }, now));
        return again;
      }
      const id = crypto.randomUUID();
      here.set(normPlace(c.name), id);
      ops.push({ op: 'remove', item_id: id, expect: where });
      insert.run(
        id,
        homeId,
        seal(db, 'items.name', c.name),
        seal(db, 'items.description', c.description),
        seal(db, 'items.place', where),
        seal(db, 'items.tags', JSON.stringify(c.tags)),
        seal(db, 'items.seasonal', c.seasonal),
        photo,
        memberId,
        now,
        now,
        c.count,
        seal(db, 'items.held_by', who),
        who ? now : null,
        seal(db, 'items.secret', kept ? JSON.stringify(kept.secret) : null),
        kept ? kept.until : null,
      );
      writeHistory(db, { itemId: id, action: 'add', to: where || null, memberId, now });
      return id;
    });
    for (const id of isShoppingList(where) ? [] : new Set(clean.map((c) => toBuy.get(foodKey(c.name))))) {
      if (id && setDeleted(db, homeId, id, memberId, now)) ops.push({ op: 'restore', item_id: id });
    }
    const ids = [...new Set(saved)];
    const names = list(ids.map((id) => rawItem(db, homeId, id).name));
    const summary = `Saved ${names}${where ? ` in ${where}` : ''}${who ? `, with ${who}` : ''}`;
    track(db, { home: homeId, member: memberId, undo, now }, ops, summary);
    return { items: ids.map((id) => rawItem(db, homeId, id)), summary };
  });
}

/** Put an item at a place: the inverse ops and the summary of it (the caller records the step). Null when there is no such item. */
function relocate(db, homeId, itemId, place, memberId, back, now) {
  const before = setPlace(db, homeId, itemId, place, memberId, now);
  if (!before) return null;
  const summary = before.place ? `Moved ${before.name} from ${before.place} to ${place}` : `Set the place of ${before.name} to ${place}`;
  const ops = [{ op: 'set_place', item_id: itemId, place: before.place, expect: place }];
  // Putting a thing somewhere is how it comes back: whoever had it does not any more. (move_place does not do
  // this: moving the box a thing belongs in changes nothing about who is holding it. Nor does the first place of a thing
  // that was lent before its place was known: that says where it belongs, not that it came back, unless `back` is set:
  // somebody carried it there by hand on the live map.)
  if (before.held_by && (before.place || back)) {
    setHeld(db, homeId, itemId, { holder: null, since: null }, now);
    ops.push(holderOp(before, null));
  }
  return { before, ops, summary };
}

/**
 * Move an item to a new place. Returns the updated item, or null if it is not an item of this home (or a secret that
 * is kept from the viewer: that answers like an item that does not exist).
 */
export function moveItem(db, { home, member, viewer = AS_MEMBER, itemId, newPlace, back = false, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const seeing = viewerOf(viewer, memberId);
  const place = text(newPlace, MAX_PLACE_CHARS);
  if (!place) return null;
  return transaction(db, () => {
    if (!getItem(db, homeId, itemId, seeing, now)) return null;
    const moved = relocate(db, homeId, itemId, place, memberId, back, now);
    if (!moved) return null;
    track(db, { home: homeId, member: memberId, undo, now }, moved.ops, moved.summary);
    return rawItem(db, homeId, itemId);
  });
}

/**
 * Keep an item secret (`secret`: {from, names, until}, see addItems) or open it (`secret: null`: everybody at home sees it
 * again). `newPlace` moves it too. Only the member who keeps an active secret may change or open it. A secret that is over
 * (its date has passed, or its keeper has left) is no secret: it can be set again, but only by the member who saved the thing.
 * A member hides (newly, or again) only a thing THEY saved: hiding it from the others is a way to take it away, which is what the
 * member's right to delete is for, and the owner has no special right here either. A thing somebody else saved is refused as a
 * whole (`not_saved_by_you`: nothing moved, nothing written).
 * @returns {{ok: true, item: object, opened: boolean} | {ok: false, reason: 'not_found' | 'not_yours' | 'not_saved_by_you', by?: string, item?: string}}
 *   not_found is also what a secret kept from the viewer answers
 */
export function setSecret(db, { home, member, viewer = AS_MEMBER, itemId, secret = null, newPlace = null, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const seeing = viewerOf(viewer, memberId);
  const place = text(newPlace, MAX_PLACE_CHARS);
  return transaction(db, () => {
    const before = getItem(db, homeId, itemId, seeing, now);
    if (!before) return { ok: false, reason: 'not_found' };
    const on = stillSecret(lazyMembers(db, homeId), before, now);
    if (on && before.secret.by !== memberId) return { ok: false, reason: 'not_yours', by: before.secret.by, item: before.name };
    const kept = secretRequest(db, homeId, memberId, secret);
    if (kept && !on && before.added_by !== memberId) return { ok: false, reason: 'not_saved_by_you', item: before.name };
    const ops = [];
    let summary = kept ? `Kept ${before.name} secret` : `Opened the secret of ${before.name}`;
    if (place && normPlace(place) !== normPlace(before.place)) {
      const moved = relocate(db, homeId, itemId, place, memberId, false, now);
      ops.push(...moved.ops);
      summary = `${summary}, ${moved.summary}`;
    }
    if (kept || before.secret) {
      ops.push(keptOp(before));
      setKept(db, homeId, itemId, kept?.secret ?? null, kept?.until ?? null, now);
    }
    if (ops.length > 0) track(db, { home: homeId, member: memberId, undo, now }, ops, summary);
    return { ok: true, item: rawItem(db, homeId, itemId), opened: !kept };
  });
}

const normPlace = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

/** "garage, Christmas box" -> { head: 'garage', last: 'Christmas box' }. The comma may be the Arabic one. */
function splitPlace(place) {
  const cut = Math.max(place.lastIndexOf(','), place.lastIndexOf('\u060C'));
  return cut < 0 ? { head: '', last: place.trim() } : { head: place.slice(0, cut).trim(), last: place.slice(cut + 1).trim() };
}

/**
 * Move EVERY live item of the home whose place is `place` (compared trimmed, whitespace collapsed, letter case
 * ignored) to `newPlace`: one transaction, one history row per item, one undo step, no limit on the count (it reads
 * the database, not the catalog the model saw). Used for a box ("garage, Christmas box" to "attic, Christmas box")
 * and for any other place ("garage, top shelf" to "attic"); items already at the new place stay, the rest merge in.
 * When both places end in the same last part (the box name) and a saved item is named like it and sits at the old
 * place without that last part ("garage"), that item (the box itself) moves along to the new place without it ("attic").
 * The things in the box that the viewer may not see (a present kept secret from them) move along too, but are not
 * counted, not named and not told in any way: the answer is the same as for a box that holds nothing else.
 * @returns {{moved: number, contents: number, boxItems: number, summary: string}} moved is 0 when nothing was there to see
 */
export function movePlace(db, { home, member, viewer = AS_MEMBER, place, newPlace, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const seeing = viewerOf(viewer, memberId);
  const from = text(place, 200);
  const to = text(newPlace, 200);
  const none = { moved: 0, contents: 0, boxItems: 0, summary: '' };
  if (!from || !to || normPlace(from) === normPlace(to)) return none;
  return transaction(db, () => {
    const members = lazyMembers(db, homeId);
    const shown = (r) => canSee(members, r, seeing, now);
    const rows = db
      .prepare('SELECT * FROM items WHERE home_id = ? AND deleted_at IS NULL ORDER BY rowid')
      .all(homeId)
      .map(rowToItem);
    const inside = rows.filter((r) => normPlace(r.place) === normPlace(from));
    if (inside.length === 0) return none;
    const a = splitPlace(from);
    const b = splitPlace(to);
    const isBox = Boolean(a.head && b.head) && normPlace(a.last) === normPlace(b.last);
    const boxItems = isBox ? rows.filter((r) => normPlace(r.name) === normPlace(a.last) && normPlace(r.place) === normPlace(a.head)) : [];
    const ops = [];
    let moved = 0;
    for (const [r, target] of [...inside.map((r) => [r, to]), ...boxItems.map((r) => [r, b.head])]) {
      const before = setPlace(db, homeId, r.id, target, memberId, now);
      if (!before) continue;
      ops.push({ op: 'set_place', item_id: r.id, place: before.place, expect: target });
      if (shown(r)) moved++;
    }
    const n = inside.filter(shown).length;
    const boxShown = boxItems.filter(shown).length;
    if (n === 0 && boxShown === 0) {
      track(db, { home: homeId, member: memberId, undo, now }, ops, `Moved things from ${from} to ${to}`);
      return none; // only things kept from the viewer were there: it looks like an empty place
    }
    const things = `${n} ${n === 1 ? 'thing' : 'things'}`;
    const summary = isBox ? `Moved ${a.last} (${things}) from ${a.head} to ${b.head}` : `Moved ${things} from ${from} to ${to}`;
    track(db, { home: homeId, member: memberId, undo, now }, ops, summary);
    return { moved, contents: n, boxItems: boxShown, summary };
  });
}

/** Rename an item. Returns the updated item, or null if it is not an item of this home (or is kept secret from the viewer). */
export function renameItem(db, { home, member, viewer = AS_MEMBER, itemId, newName, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const seeing = viewerOf(viewer, memberId);
  const name = text(newName, 120);
  if (!name) return null;
  return transaction(db, () => {
    if (!getItem(db, homeId, itemId, seeing, now)) return null;
    const before = setName(db, homeId, itemId, name, memberId, now);
    if (!before) return null;
    const summary = `Renamed ${before.name} to ${name}`;
    track(db, { home: homeId, member: memberId, undo, now }, [{ op: 'set_name', item_id: itemId, name: before.name, expect: name }], summary);
    return rawItem(db, homeId, itemId);
  });
}

/**
 * Mark who has an item right now ("Maria has the drill", "I took the passports with me"), since `now`, or clear the
 * mark with a null holder (it is back). The place stays: it is where the thing belongs. Saying who already has it
 * changes nothing, and the date is kept. Returns the item, or null when it is not an item of this home.
 */
export function setHolder(db, { home, member, viewer = AS_MEMBER, itemId, holder, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const seeing = viewerOf(viewer, memberId);
  const who = cleanHolder(holder);
  return transaction(db, () => {
    const before = getItem(db, homeId, itemId, seeing, now);
    if (!before) return null;
    if (normPlace(before.held_by) !== normPlace(who)) {
      setHeld(db, homeId, itemId, { holder: who, since: now }, now);
      const summary = who ? `Marked ${before.name} as with ${who}` : `Marked ${before.name} as back${before.place ? ` at ${before.place}` : ''}`;
      track(db, { home: homeId, member: memberId, undo, now }, [holderOp(before, who)], summary);
    }
    return rawItem(db, homeId, itemId);
  });
}

/**
 * Set how many of an item there are: a whole number from 0 to MAX_COUNT. Zero means none left, the item stays saved
 * with its place. Returns the item, or null (not an item of this home, or not a count).
 */
export function setCount(db, { home, member, viewer = AS_MEMBER, itemId, count, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const seeing = viewerOf(viewer, memberId);
  const n = cleanCount(count);
  if (n === null) return null;
  return transaction(db, () => {
    const before = getItem(db, homeId, itemId, seeing, now);
    if (!before) return null;
    if (before.count !== n) {
      setCounted(db, homeId, itemId, n, now);
      track(db, { home: homeId, member: memberId, undo, now }, [{ op: 'set_count', item_id: itemId, count: before.count ?? null, expect: n }], `Set ${before.name} to ${n}`);
    }
    return rawItem(db, homeId, itemId);
  });
}

/**
 * Add a fact to what is known about an item ("the box says FRAGILE", "needs a new battery"): it goes after the
 * description. Said twice it is kept once; when the text gets too long the oldest facts go first.
 * Returns the item, or null (not an item of this home, or an empty note).
 */
export function addNote(db, { home, member, viewer = AS_MEMBER, itemId, note, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const seeing = viewerOf(viewer, memberId);
  const fact = text(note, 300);
  if (!fact) return null;
  return transaction(db, () => {
    const before = getItem(db, homeId, itemId, seeing, now);
    if (!before) return null;
    const parts = before.description ? before.description.split('; ') : [];
    if (!parts.some((p) => normPlace(p) === normPlace(fact))) {
      parts.push(fact);
      while (parts.length > 1 && parts.join('; ').length > MAX_DESCRIPTION_CHARS) parts.shift();
      setDescribed(db, homeId, itemId, parts.join('; '), now);
      track(db, { home: homeId, member: memberId, undo, now }, [{ op: 'set_description', item_id: itemId, description: before.description, expect: parts.join('; ') }], `Note on ${before.name}: ${fact}`);
    }
    return rawItem(db, homeId, itemId);
  });
}

/**
 * What the history knows about an item, for "I can't find it": the item (its place is where it belongs, and who has
 * it, if someone does) and the last time its place was set: who, when, and where it was before (null when it was
 * saved there). `last` is null when the history holds no such row, or the row does not end at the current place:
 * nothing is said that the rows do not show. Nothing is changed. Null for an item the viewer may not see.
 * @returns {{item: object, last: {action: 'add' | 'move', by: string | null, at: number, from: string | null} | null} | null}
 */
export function itemTrail(db, homeId, itemId, viewer, now = Date.now()) {
  const item = getItem(db, homeId, itemId, viewer, now);
  if (!item) return null;
  const names = memberNames(db, homeId);
  const last = historyRows(db, itemId)
    .filter((h) => h.action === 'add' || h.action === 'move')
    .at(-1);
  const found = last && item.place && normPlace(last.to_place) === normPlace(item.place);
  return { item, last: found ? { action: last.action, by: names.get(last.by_member) ?? null, by_member: last.by_member, at: last.at, from: last.from_place ?? null } : null };
}

/** Soft delete (the row stays, with deleted_at). Returns the deleted item, or null (also for a secret kept from the viewer). */
export function deleteItem(db, { home, member, viewer = AS_MEMBER, itemId, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const seeing = viewerOf(viewer, memberId);
  return transaction(db, () => {
    if (!getItem(db, homeId, itemId, seeing, now)) return null;
    const before = setDeleted(db, homeId, itemId, memberId, now);
    if (!before) return null;
    track(db, { home: homeId, member: memberId, undo, now }, [{ op: 'restore', item_id: itemId }], `Deleted ${before.name}`);
    return before;
  });
}

// ---- pending state ----

const PENDING_KINDS = ['need_place', 'confirm_forget'];

/** The member's open question, or null (also null, and removed, once it is older than 30 minutes). */
export function getPending(db, member, now = Date.now()) {
  const memberId = idOf(member);
  const row = db.prepare('SELECT kind, payload, created_at FROM pending WHERE member_id = ?').get(memberId);
  if (!row) return null;
  if (now - row.created_at > PENDING_TTL_MS) {
    clearPending(db, memberId);
    return null;
  }
  let payload = {};
  try {
    payload = JSON.parse(row.payload || '{}');
  } catch {
    payload = {};
  }
  return { kind: row.kind, payload, created_at: row.created_at };
}

export function setPending(db, member, kind, payload = {}, now = Date.now()) {
  if (!PENDING_KINDS.includes(kind)) throw new Error(`unknown pending kind: ${kind}`);
  db.prepare('INSERT OR REPLACE INTO pending (member_id, kind, payload, created_at) VALUES (?, ?, ?, ?)').run(
    idOf(member),
    kind,
    seal(db, 'pending.payload', JSON.stringify(payload ?? {})),
    now,
  );
}

export function clearPending(db, member) {
  db.prepare('DELETE FROM pending WHERE member_id = ?').run(idOf(member));
}

// ---- forget everything ----

/**
 * Delete every item, history row and photo row of a home (and the cached upload ids of those photos),
 * plus pending questions and undo steps.
 * Members and the home itself stay. Returns the stored photo paths so the caller can delete the files.
 * @returns {string[]}
 */
export function forgetAll(db, home) {
  const homeId = idOf(home);
  return transaction(db, () => {
    const paths = db
      .prepare('SELECT path FROM photos WHERE home_id = ?')
      .all(homeId)
      .map((r) => r.path);
    db.prepare('DELETE FROM item_history WHERE item_id IN (SELECT id FROM items WHERE home_id = ?)').run(homeId);
    db.prepare('DELETE FROM items WHERE home_id = ?').run(homeId);
    db.prepare('DELETE FROM move_boxes WHERE home_id = ?').run(homeId); // a move in progress is part of what the home remembers
    // media.js creates photo_uploads (the Linq attachment cache) lazily: it may not exist yet.
    const cache = db.prepare("SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'photo_uploads'").get();
    if (cache) db.prepare('DELETE FROM photo_uploads WHERE photo_id IN (SELECT id FROM photos WHERE home_id = ?)').run(homeId);
    db.prepare('DELETE FROM photos WHERE home_id = ?').run(homeId);
    db.prepare('DELETE FROM pending WHERE substr(member_id, 1, 36) IN (SELECT id FROM members WHERE home_id = ?)').run(homeId);
    db.prepare('DELETE FROM undo_log WHERE home_id = ?').run(homeId);
    db.prepare('DELETE FROM reminders WHERE home_id = ?').run(homeId);
    unlinkHomeGroups(db, homeId); // a home that was erased is not answered for in its group chat any more
    return paths;
  });
}

/** What src/core/move.js needs of the place and row rules above, so that a box of the move reads and moves things exactly like `movePlace`. */
export { normPlace, rawItem, rowToItem, setPlace, splitPlace };
