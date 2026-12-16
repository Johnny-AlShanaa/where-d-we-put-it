// Items, places, history, undo, pending questions and photo rows. Every function takes the
// database first. Every item query is scoped by home id: an item of another home is never touched.
import crypto from 'node:crypto';
import { transaction } from '../store.js';
import { foodKey, isShoppingList, namesFoodPlace, sameFoodTranslated } from './food.js';
import { memberNames } from './homes.js';
import { seal } from './crypto.js';
import { unlinkHomeGroups } from './groups.js';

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
  return { ...r, tags: Array.isArray(tags) ? tags : [] };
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
 * Photos to send back with a reply: for the given item ids (same home, not deleted, with a photo),
 * one entry per distinct photo, at most `max`. Items from a photo of an open box share one photo.
 * @returns {{itemId: string, photoId: string}[]}
 */
export function photosForItems(db, homeId, itemIds, max = 3) {
  const out = [];
  const seen = new Set();
  const get = db.prepare('SELECT id, photo_id FROM items WHERE id = ? AND home_id = ? AND deleted_at IS NULL');
  for (const id of Array.isArray(itemIds) ? itemIds : []) {
    if (typeof id !== 'string') continue;
    const row = get.get(id, homeId);
    if (!row || !row.photo_id || seen.has(row.photo_id)) continue;
    seen.add(row.photo_id);
    out.push({ itemId: row.id, photoId: row.photo_id });
    if (out.length >= max) break;
  }
  return out;
}

// ---- reading ----

/** One live item of this home, or null (also null for an id of another home). */
export function getItem(db, homeId, itemId) {
  if (typeof itemId !== 'string') return null;
  return rowToItem(
    db.prepare('SELECT * FROM items WHERE id = ? AND home_id = ? AND deleted_at IS NULL').get(itemId, homeId),
  );
}

export function countItems(db, homeId) {
  return db.prepare('SELECT COUNT(*) AS n FROM items WHERE home_id = ? AND deleted_at IS NULL').get(homeId).n;
}

/** The catalog in the exact shape the brain expects, newest change first. */
export function catalog(db, homeId, limit = CATALOG_LIMIT) {
  const names = memberNames(db, homeId);
  return db
    .prepare('SELECT * FROM items WHERE home_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC, rowid DESC LIMIT ?')
    .all(homeId, limit)
    .map(rowToItem)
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
    }));
}

export const EXPORT_LIMIT = 1000;

/**
 * Everything saved in a home, for the PDF list: name, description, place, who saved it and when (a member
 * id and the first save time), who has it right now and since when, how many there are, and the stored photo
 * if there is one (its file path and type). Newest change first, at most EXPORT_LIMIT. Phone numbers and
 * hashes are not part of it.
 */
export function listForExport(db, homeId, limit = EXPORT_LIMIT) {
  return db
    .prepare(
      `SELECT i.id, i.name, i.description, i.place, i.added_by, i.created_at, i.updated_at,
              i.held_by, i.held_since, i.count, i.photo_id, p.path AS photo_path, p.mime AS photo_mime
       FROM items i LEFT JOIN photos p ON p.id = i.photo_id AND p.home_id = i.home_id
       WHERE i.home_id = ? AND i.deleted_at IS NULL ORDER BY i.updated_at DESC, i.rowid DESC LIMIT ?`,
    )
    .all(homeId, limit)
    .map((r) => ({ ...r }));
}

const asciiFold = (s) => s.replace(/[A-Z]/g, (c) => c.toLowerCase()); // what SQLite's NOCASE folds

/**
 * Distinct places already used in this home, most recently used first (letter case ignored, and the spelling
 * of the most recent use is the one returned). Done here and not in SQL because the place is stored sealed.
 */
export function places(db, homeId) {
  const seen = new Set();
  const out = [];
  const rows = db
    .prepare('SELECT place FROM items WHERE home_id = ? AND deleted_at IS NULL ORDER BY updated_at DESC, rowid DESC')
    .all(homeId);
  for (const { place } of rows) {
    const key = asciiFold(String(place));
    if (!key || seen.has(key)) continue; // a thing lent before its place was known has none (src/core/loan.js)
    seen.add(key);
    out.push(place);
  }
  return out;
}

export function historyFor(db, itemId) {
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

/** What undo would revert (the brain's `lastAction`), or null. */
export function lastAction(db, member, home) {
  const row = db
    .prepare('SELECT summary FROM undo_log WHERE member_id = ? AND home_id = ? ORDER BY id DESC LIMIT 1')
    .get(idOf(member), idOf(home));
  return row ? { summary: row.summary } : null;
}

function setDeleted(db, homeId, itemId, memberId, now) {
  const item = getItem(db, homeId, itemId);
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
  const item = getItem(db, homeId, itemId);
  if (!item) return null;
  db.prepare('UPDATE items SET place = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(seal(db, 'items.place', place), now, itemId, homeId);
  writeHistory(db, { itemId, action: 'move', from: item.place || null, to: place || null, memberId, now });
  return item;
}

function setName(db, homeId, itemId, name, memberId, now) {
  const item = getItem(db, homeId, itemId);
  if (!item) return null;
  db.prepare('UPDATE items SET name = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(seal(db, 'items.name', name), now, itemId, homeId);
  writeHistory(db, { itemId, action: 'rename', from: item.place, to: item.place, memberId, now });
  return item;
}

/** Write who has an item and since when (null, null: it is at its place). The place is never touched here. */
function setHeld(db, homeId, itemId, { holder, since }, now) {
  const item = getItem(db, homeId, itemId);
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
  const item = getItem(db, homeId, itemId);
  if (!item) return null;
  db.prepare('UPDATE items SET count = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(count, now, itemId, homeId);
  return item;
}

function setDescribed(db, homeId, itemId, description, now) {
  const item = getItem(db, homeId, itemId);
  if (!item) return null;
  db.prepare('UPDATE items SET description = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(seal(db, 'items.description', description), now, itemId, homeId);
  return item;
}

function setPictured(db, homeId, itemId, photoId, now) {
  const item = getItem(db, homeId, itemId);
  if (!item) return null;
  db.prepare('UPDATE items SET photo_id = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(photoId, now, itemId, homeId);
  return item;
}

/** The inverse op that puts back whoever had the item (nobody, when it was at its place). */
const holderOp = (item) => ({ op: 'set_holder', item_id: item.id, holder: item.held_by ?? null, since: item.held_by ? (item.held_since ?? null) : null });

/**
 * Revert the member's last action. The inverse ops run newest first.
 * @returns {{ok: true, summary: string, names: string} | {ok: false}} names: the things it was about, in no language
 */
export function undoLast(db, { home, member, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  return transaction(db, () => {
    const row = db.prepare('SELECT * FROM undo_log WHERE member_id = ? ORDER BY id DESC LIMIT 1').get(memberId);
    if (!row) return { ok: false };
    db.prepare('DELETE FROM undo_log WHERE member_id = ?').run(memberId);
    if (row.home_id !== homeId) return { ok: false };
    let ops = [];
    try {
      ops = JSON.parse(row.inverse);
    } catch {
      return { ok: false };
    }
    let applied = 0;
    const names = new Set();
    for (const op of [...ops].reverse()) {
      let done = null;
      if (op.op === 'remove') done = setDeleted(db, homeId, op.item_id, memberId, now);
      else if (op.op === 'restore') done = setRestored(db, homeId, op.item_id, memberId, now);
      else if (op.op === 'set_place') done = setPlace(db, homeId, op.item_id, op.place, memberId, now);
      else if (op.op === 'set_name') done = setName(db, homeId, op.item_id, op.name, memberId, now);
      else if (op.op === 'set_holder') done = setHeld(db, homeId, op.item_id, { holder: op.holder ?? null, since: op.since ?? null }, now);
      else if (op.op === 'set_count') done = setCounted(db, homeId, op.item_id, cleanCount(op.count), now);
      else if (op.op === 'set_description') done = setDescribed(db, homeId, op.item_id, text(op.description, MAX_DESCRIPTION_CHARS), now);
      else if (op.op === 'set_photo') done = setPictured(db, homeId, op.item_id, op.photo_id && getPhoto(db, homeId, op.photo_id) ? op.photo_id : null, now);
      else if (op.op === 'touch') done = getItem(db, homeId, op.item_id); // saved again as it was: nothing to put back
      if (done) applied++;
      if (done?.name) names.add(done.name);
    }
    const told = [...names].reverse();
    return applied > 0 ? { ok: true, summary: row.summary, names: told.slice(0, 5).join(', ') + (told.length > 5 ? ` +${told.length - 5}` : '') } : { ok: false };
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
    ops.push({ op: 'set_place', item_id: before.id, place: '' });
  }
  if (photo && photo !== before.photo_id) {
    setPictured(db, homeId, before.id, photo, now);
    ops.push({ op: 'set_photo', item_id: before.id, photo_id: before.photo_id ?? null });
  }
  const left = count ?? (before.count === 0 ? null : before.count ?? null);
  if (left !== (before.count ?? null)) {
    setCounted(db, homeId, before.id, left, now);
    ops.push({ op: 'set_count', item_id: before.id, count: before.count ?? null });
  }
  if (description && !before.description) {
    setDescribed(db, homeId, before.id, description, now);
    ops.push({ op: 'set_description', item_id: before.id, description: '' });
  }
  const holds = holder ?? (adopted ? before.held_by : null);
  if (normPlace(holds) !== normPlace(before.held_by)) {
    setHeld(db, homeId, before.id, { holder: holds, since: now }, now);
    ops.push(holderOp(before));
  }
  if (ops.length > 0) return ops;
  db.prepare('UPDATE items SET updated_at = ? WHERE id = ? AND home_id = ?').run(now, before.id, homeId);
  return [{ op: 'touch', item_id: before.id }];
}

/**
 * Save new items, all at one place (and all with the same photo, if any). More than MAX_ITEMS_PER_ADD items
 * are refused as a whole (an empty result), never cut. A thing that is already saved under the same name at the same
 * place is updated (saveAgain), so the same sentence or the same box photographed twice never makes a second entry.
 * What was used up there ("Eggs", count 0) is also found as "egg", a food also under its name in another script, and what was on a shopping list is bought: off the list.
 * `holder`: somebody has the things right now, since `now` (a thing lent before it was saved, src/core/loan.js); `place` may
 * then be empty ("no home place yet"), and a thing saved without a place that is saved again with one takes it.
 * `undo`: pass an undoGroup() to batch several changes into one undo step; without it every call
 * records its own undo step.
 * @returns {{items: object[], summary: string}} items is empty when nothing valid was given
 */
export function addItems(db, { home, member, place, items, photoId = null, holder = null, undo = null, now = Date.now() }) {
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
    const insert = db.prepare(
      `INSERT INTO items (id, home_id, name, description, place, tags, seasonal, photo_id, added_by, created_at, updated_at, count, held_by, held_since)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const here = new Map(); // what is saved at this place already, by name
    const usedUp = new Map(); // and what was there and is used up, by kind of food
    const food = []; // in a fridge or pantry: to find a food that is saved under its name in another language
    const toBuy = new Map(); // what is on a shopping list
    const unplaced = new Map(); // and what has no place yet (lent before it was saved)
    for (const row of db.prepare('SELECT * FROM items WHERE home_id = ? AND deleted_at IS NULL ORDER BY updated_at, rowid').all(homeId)) {
      if (normPlace(row.place) === normPlace(where)) {
        here.set(normPlace(row.name), row.id);
        if (row.count === 0) usedUp.set(foodKey(row.name), row.id);
        if (namesFoodPlace(where)) food.push(rowToItem(row));
      } else if (!row.place) unplaced.set(normPlace(row.name), row.id);
      else if (isShoppingList(row.place)) toBuy.set(foodKey(row.name), row.id);
    }
    const ops = [];
    const saved = clean.map((c) => {
      const known = here.get(normPlace(c.name)) ?? usedUp.get(foodKey(c.name)) ?? food.find((f) => sameFoodTranslated(f, c))?.id ?? unplaced.get(normPlace(c.name));
      if (known) {
        ops.push(...saveAgain(db, homeId, getItem(db, homeId, known), { photo, count: c.count, description: c.description, place: where, holder: who, memberId }, now));
        return known;
      }
      const id = crypto.randomUUID();
      here.set(normPlace(c.name), id);
      ops.push({ op: 'remove', item_id: id });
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
      );
      writeHistory(db, { itemId: id, action: 'add', to: where || null, memberId, now });
      return id;
    });
    for (const id of isShoppingList(where) ? [] : new Set(clean.map((c) => toBuy.get(foodKey(c.name))))) {
      if (id && setDeleted(db, homeId, id, memberId, now)) ops.push({ op: 'restore', item_id: id });
    }
    const ids = [...new Set(saved)];
    const names = list(ids.map((id) => getItem(db, homeId, id).name));
    const summary = `Saved ${names}${where ? ` in ${where}` : ''}${who ? `, with ${who}` : ''}`;
    track(db, { home: homeId, member: memberId, undo, now }, ops, summary);
    return { items: ids.map((id) => getItem(db, homeId, id)), summary };
  });
}

/** Move an item to a new place. Returns the updated item, or null if it is not an item of this home. */
export function moveItem(db, { home, member, itemId, newPlace, back = false, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const place = text(newPlace, MAX_PLACE_CHARS);
  if (!place) return null;
  return transaction(db, () => {
    const before = setPlace(db, homeId, itemId, place, memberId, now);
    if (!before) return null;
    const summary = before.place ? `Moved ${before.name} from ${before.place} to ${place}` : `Set the place of ${before.name} to ${place}`;
    const ops = [{ op: 'set_place', item_id: itemId, place: before.place }];
    // Putting a thing somewhere is how it comes back: whoever had it does not any more. (move_place does not do
    // this: moving the box a thing belongs in changes nothing about who is holding it. Nor does the first place of a thing
    // that was lent before its place was known: that says where it belongs, not that it came back, unless `back` is set:
    // somebody carried it there by hand on the live map.)
    if (before.held_by && (before.place || back)) {
      setHeld(db, homeId, itemId, { holder: null, since: null }, now);
      ops.push(holderOp(before));
    }
    track(db, { home: homeId, member: memberId, undo, now }, ops, summary);
    return getItem(db, homeId, itemId);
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
 * @returns {{moved: number, contents: number, boxItems: number, summary: string}} moved is 0 when nothing was there
 */
export function movePlace(db, { home, member, place, newPlace, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const from = text(place, 200);
  const to = text(newPlace, 200);
  const none = { moved: 0, contents: 0, boxItems: 0, summary: '' };
  if (!from || !to || normPlace(from) === normPlace(to)) return none;
  return transaction(db, () => {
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
    for (const [r, target] of [...inside.map((r) => [r, to]), ...boxItems.map((r) => [r, b.head])]) {
      const before = setPlace(db, homeId, r.id, target, memberId, now);
      if (before) ops.push({ op: 'set_place', item_id: r.id, place: before.place });
    }
    const n = inside.length;
    const things = `${n} ${n === 1 ? 'thing' : 'things'}`;
    const summary = isBox ? `Moved ${a.last} (${things}) from ${a.head} to ${b.head}` : `Moved ${things} from ${from} to ${to}`;
    track(db, { home: homeId, member: memberId, undo, now }, ops, summary);
    return { moved: ops.length, contents: n, boxItems: boxItems.length, summary };
  });
}

/** Rename an item. Returns the updated item, or null if it is not an item of this home. */
export function renameItem(db, { home, member, itemId, newName, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const name = text(newName, 120);
  if (!name) return null;
  return transaction(db, () => {
    const before = setName(db, homeId, itemId, name, memberId, now);
    if (!before) return null;
    const summary = `Renamed ${before.name} to ${name}`;
    track(db, { home: homeId, member: memberId, undo, now }, [{ op: 'set_name', item_id: itemId, name: before.name }], summary);
    return getItem(db, homeId, itemId);
  });
}

/**
 * Mark who has an item right now ("Maria has the drill", "I took the passports with me"), since `now`, or clear the
 * mark with a null holder (it is back). The place stays: it is where the thing belongs. Saying who already has it
 * changes nothing, and the date is kept. Returns the item, or null when it is not an item of this home.
 */
export function setHolder(db, { home, member, itemId, holder, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const who = cleanHolder(holder);
  return transaction(db, () => {
    const before = getItem(db, homeId, itemId);
    if (!before) return null;
    if (normPlace(before.held_by) !== normPlace(who)) {
      setHeld(db, homeId, itemId, { holder: who, since: now }, now);
      const summary = who ? `Marked ${before.name} as with ${who}` : `Marked ${before.name} as back${before.place ? ` at ${before.place}` : ''}`;
      track(db, { home: homeId, member: memberId, undo, now }, [holderOp(before)], summary);
    }
    return getItem(db, homeId, itemId);
  });
}

/**
 * Set how many of an item there are: a whole number from 0 to MAX_COUNT. Zero means none left, the item stays saved
 * with its place. Returns the item, or null (not an item of this home, or not a count).
 */
export function setCount(db, { home, member, itemId, count, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const n = cleanCount(count);
  if (n === null) return null;
  return transaction(db, () => {
    const before = getItem(db, homeId, itemId);
    if (!before) return null;
    if (before.count !== n) {
      setCounted(db, homeId, itemId, n, now);
      track(db, { home: homeId, member: memberId, undo, now }, [{ op: 'set_count', item_id: itemId, count: before.count ?? null }], `Set ${before.name} to ${n}`);
    }
    return getItem(db, homeId, itemId);
  });
}

/**
 * Add a fact to what is known about an item ("the box says FRAGILE", "needs a new battery"): it goes after the
 * description. Said twice it is kept once; when the text gets too long the oldest facts go first.
 * Returns the item, or null (not an item of this home, or an empty note).
 */
export function addNote(db, { home, member, itemId, note, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const fact = text(note, 300);
  if (!fact) return null;
  return transaction(db, () => {
    const before = getItem(db, homeId, itemId);
    if (!before) return null;
    const parts = before.description ? before.description.split('; ') : [];
    if (!parts.some((p) => normPlace(p) === normPlace(fact))) {
      parts.push(fact);
      while (parts.length > 1 && parts.join('; ').length > MAX_DESCRIPTION_CHARS) parts.shift();
      setDescribed(db, homeId, itemId, parts.join('; '), now);
      track(db, { home: homeId, member: memberId, undo, now }, [{ op: 'set_description', item_id: itemId, description: before.description }], `Note on ${before.name}: ${fact}`);
    }
    return getItem(db, homeId, itemId);
  });
}

/**
 * What the history knows about an item, for "I can't find it": the item (its place is where it belongs, and who has
 * it, if someone does) and the last time its place was set: who, when, and where it was before (null when it was
 * saved there). `last` is null when the history holds no such row, or the row does not end at the current place:
 * nothing is said that the rows do not show. Nothing is changed.
 * @returns {{item: object, last: {action: 'add' | 'move', by: string | null, at: number, from: string | null} | null} | null}
 */
export function itemTrail(db, homeId, itemId) {
  const item = getItem(db, homeId, itemId);
  if (!item) return null;
  const names = memberNames(db, homeId);
  const last = historyFor(db, itemId)
    .filter((h) => h.action === 'add' || h.action === 'move')
    .at(-1);
  const found = last && item.place && normPlace(last.to_place) === normPlace(item.place);
  return { item, last: found ? { action: last.action, by: names.get(last.by_member) ?? null, by_member: last.by_member, at: last.at, from: last.from_place ?? null } : null };
}

/** Soft delete (the row stays, with deleted_at). Returns the deleted item, or null. */
export function deleteItem(db, { home, member, itemId, undo = null, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  return transaction(db, () => {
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
