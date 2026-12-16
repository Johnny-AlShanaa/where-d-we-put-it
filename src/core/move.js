// Moving day: the boxes of a move and the one rule that matters, a box goes planned -> packed -> arrived -> unpacked and
// its things follow it. Nothing here knows about chat, pages or languages; src/move.js (chat) and src/home-api.js (the
// page) call this, so both change a box in exactly the same way.
//
//   - A box has no list of things. Its contents are the live things whose place ENDS in the box's name ("Box 3",
//     "garage, Box 3"), the same comparison movePlace uses, so a thing saved by chat is in the box without any bookkeeping.
//   - Arriving puts the things at "<room>, <box name>" (a saved thing that is the box itself goes to "<room>"); unpacking
//     puts them at "<room>": from then on "where are the plates?" finds the kitchen, not the box.
//   - `back` remembers, step by step, which things were where before, so one step back puts back exactly the things that
//     are still where the step put them (a thing somebody moved since is left alone).
//   - Every change from the page carries the version the page saw. Another version in the database: nothing changes and the
//     box as it is now comes back. Chat has no version: it works on the box as it is.
//   - Nobody's `held_by` changes (setPlace never touches it). A secret thing moves along with its box like in movePlace,
//     but is never counted or named for a person who may not see it (canSee).
//   - name, room and back are encrypted like the names of things (ENCRYPTED_COLUMNS); never filter or sort on them in SQL.

import crypto from 'node:crypto';
import { transaction } from '../store.js';
import { boxesFromItems } from '../../web/labels/boxes.mjs'; // the one rule for what counts as a box already saved in a home
import { seal } from './crypto.js';
import { memberNames } from './homes.js';
import { addItems, commitUndo, deleteItem, normPlace, rowToItem, setPlace, splitPlace, undoGroup, MAX_ITEMS_PER_ADD } from './items.js';
import { SYSTEM, canSee, foldName, lazyMembers } from './secret.js';

export const STATES = Object.freeze(['planned', 'packed', 'arrived', 'unpacked']);
export const MAX_BOXES = 100;
export const MAX_ROOM_CHARS = 60;
export const MAX_NAME_CHARS = 60;
const MAX_THING_CHARS = 120; // the same cut as every thing name (items.js)

const idOf = (x) => (x && typeof x === 'object' ? x.id : x);
const order = new Intl.Collator('en', { numeric: true, sensitivity: 'base' }); // Box 2 before Box 10
const rank = (state) => STATES.indexOf(state);

const oneLine = (v, max) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max).trim() : '');
/** A box name never holds a comma: the last comma of a place is where the box name starts. */
const cleanName = (v) => oneLine(typeof v === 'string' ? v.replace(/[,،]/g, ' ') : v, MAX_NAME_CHARS);
const cleanRoom = (v) => oneLine(v, MAX_ROOM_CHARS);

function needViewer(viewer) {
  if (viewer === SYSTEM || viewer === null || typeof viewer === 'string') return viewer;
  throw new TypeError('a viewer is required: a member id, null (group chat) or SYSTEM');
}

// ---- reading ----

function parseBack(raw) {
  let list = [];
  try {
    list = JSON.parse(raw || '[]');
  } catch {
    return [];
  }
  const text = (v) => (typeof v === 'string' ? v : '');
  return (Array.isArray(list) ? list : [])
    .filter((e) => e && STATES.includes(e.to))
    .map((e) => ({
      to: e.to,
      moves: (Array.isArray(e.moves) ? e.moves : []).filter((m) => m && typeof m.id === 'string').map((m) => ({ id: m.id, from: text(m.from), to: text(m.to) })),
    }));
}

const backText = (back) => (back.length > 0 ? JSON.stringify(back) : null);

function boxRows(db, homeId) {
  return db
    .prepare('SELECT * FROM move_boxes WHERE home_id = ? ORDER BY created_at, rowid')
    .all(homeId)
    .map((r) => ({ ...r, fragile: r.fragile === 1, back: parseBack(r.back) }));
}

const liveRows = (db, homeId) => db.prepare('SELECT * FROM items WHERE home_id = ? AND deleted_at IS NULL ORDER BY rowid').all(homeId).map(rowToItem);

const lastPart = (place) => normPlace(splitPlace(String(place ?? '')).last);
const inBox = (box, row) => lastPart(row.place) === normPlace(box.name);
/** The things of a box, whoever may see them (code that moves them), and the saved thing that is the box itself. */
const contentsOf = (rows, box) => rows.filter((r) => inBox(box, r));
const boxItemsOf = (rows, box) => rows.filter((r) => normPlace(r.name) === normPlace(box.name) && !inBox(box, r));

/** True when the home has a move (at least one box). */
export function hasMove(db, home) {
  return Boolean(db.prepare('SELECT 1 AS found FROM move_boxes WHERE home_id = ? LIMIT 1').get(idOf(home)));
}

/** One box the way a person sees it: only the things this viewer may see, and who changed it last. */
function view(box, rows, ctx) {
  return {
    id: box.id,
    name: box.name,
    room: box.room,
    state: box.state,
    fragile: box.fragile,
    things: contentsOf(rows, box)
      .filter((r) => canSee(ctx.members, r, ctx.viewer, ctx.now))
      .map((r) => ({ id: r.id, name: r.name })),
    version: box.version,
    by: (box.by_member && ctx.names.get(box.by_member)) || null,
    mine: Boolean(box.by_member) && box.by_member === ctx.viewer, // so a page can say "You" and not the person's own name
    at: box.updated_at,
  };
}

function context(db, homeId, viewer, now) {
  return { viewer: needViewer(viewer), now, members: lazyMembers(db, homeId), names: memberNames(db, homeId) };
}

const viewOf = (db, homeId, boxId, viewer, now) => {
  const box = boxRows(db, homeId).find((b) => b.id === boxId);
  return box ? view(box, liveRows(db, homeId), context(db, homeId, viewer, now)) : null;
};

/**
 * The move of a home: its boxes in natural order, and the boxes already saved in the home that are not part of the move
 * (`found`: {name, place, things}, things is a number), so the page can offer to take them along.
 */
export function listMove(db, { home, viewer, now = Date.now() }) {
  const homeId = idOf(home);
  const ctx = context(db, homeId, viewer, now);
  const rows = liveRows(db, homeId);
  const boxes = boxRows(db, homeId);
  const taken = new Set(boxes.map((b) => foldName(b.name)));
  const shown = rows.filter((r) => canSee(ctx.members, r, ctx.viewer, now));
  const found = boxesFromItems(shown)
    .filter((b) => !taken.has(foldName(b.name)))
    .map((b) => ({ name: b.name, place: b.place, things: b.contents.length }));
  return { boxes: boxes.map((b) => view(b, rows, ctx)).sort((a, b) => order.compare(a.name, b.name) || a.at - b.at), found };
}

/** The boxes of a move without their things, in natural order: what chat needs to tell which boxes are here (it never shows contents). */
export function listBoxes(db, home) {
  return boxRows(db, idOf(home))
    .map((b) => ({ id: b.id, name: b.name, room: b.room, state: b.state }))
    .sort((a, b) => order.compare(a.name, b.name));
}

/** What a home already calls things in it, folded: the names of the boxes of the move, of saved things, and the ends of places. */
function usedNames(boxes, rows) {
  const used = new Set(boxes.map((b) => foldName(b.name)));
  for (const r of rows) {
    used.add(foldName(r.name));
    used.add(foldName(splitPlace(String(r.place ?? '')).last));
  }
  return used;
}

/** The names of a home that a new box must not take (a box named like a place would take that place's things along), for the sample move. */
export const namesInUse = (db, home) => usedNames(boxRows(db, idOf(home)), liveRows(db, idOf(home)));

/** The smallest "Box N" that is free: not a box of the move and not saved in the home as a thing or the end of a place. */
function freeName(boxes, rows) {
  const used = usedNames(boxes, rows);
  for (let n = 1; ; n++) if (!used.has(foldName(`Box ${n}`))) return `Box ${n}`;
}

// ---- moving the things of a box ----

/** Put things at places; the moves that really happened ({id, from, to}, from is where it was). A thing already there stays. */
function relocate(db, homeId, targets, memberId, now) {
  const moves = [];
  for (const [row, to] of targets) {
    if (normPlace(row.place) === normPlace(to)) continue;
    const before = setPlace(db, homeId, row.id, to, memberId, now);
    if (before) moves.push({ id: row.id, from: before.place ?? '', to });
  }
  return moves;
}

/** The moves of arriving (the things go to "<room>, <box>", the box itself to the room) or unpacking (everything to the room). */
function stepMoves(db, homeId, box, step, memberId, now) {
  const rows = liveRows(db, homeId);
  const here = step === 'arrived' ? `${box.room}, ${box.name}` : box.room;
  return relocate(db, homeId, [...contentsOf(rows, box).map((r) => [r, here]), ...boxItemsOf(rows, box).map((r) => [r, box.room])], memberId, now);
}

/**
 * Go forward to `target` (one step, or several for a jump from chat). Every state passed gets its own entry in `back`, so
 * stepping back later goes one state at a time. Returns the new back and the first place of every thing that moved (for undo).
 */
function goForward(db, homeId, box, target, memberId, now) {
  const back = [...box.back];
  const was = new Map(); // item id -> where it was before the first move of this change
  for (let i = rank(box.state) + 1; i <= rank(target); i++) {
    const step = STATES[i];
    const moves = step === 'packed' ? [] : stepMoves(db, homeId, box, step, memberId, now);
    for (const m of moves) if (!was.has(m.id)) was.set(m.id, m.from);
    back.push({ to: step, moves });
  }
  return { back: back.slice(-(STATES.length - 1)), was };
}

/** One step back: the things still where the step put them go back to where they were; the others are left alone. */
function goBack(db, homeId, box, memberId, now) {
  const back = [...box.back];
  const top = back.at(-1)?.to === box.state ? back.pop() : null;
  const rows = new Map(liveRows(db, homeId).map((r) => [r.id, r]));
  const was = new Map();
  for (const m of top?.moves ?? []) {
    const row = rows.get(m.id);
    if (!row || normPlace(row.place) !== normPlace(m.to)) continue;
    const before = setPlace(db, homeId, m.id, m.from, memberId, now);
    if (before) was.set(m.id, before.place ?? '');
  }
  return { back, was };
}

/** The room of a box changes: the things of an arrived box move to the new room (the box itself too), and `back` follows. */
function goRoom(db, homeId, box, room, memberId, now) {
  const swap = (place, keepTo = false) => {
    if (keepTo) return place;
    if (normPlace(place) === normPlace(box.room)) return room;
    return normPlace(place) === normPlace(`${box.room}, ${box.name}`) ? `${room}, ${box.name}` : place;
  };
  if (box.state === 'arrived') stepMoves(db, homeId, { ...box, room }, 'arrived', memberId, now);
  return box.back.map((e, i) => ({
    to: e.to,
    // an unpacked box leaves its things in the old room: the step back must still find them there
    moves: e.moves.map((m) => ({ id: m.id, from: swap(m.from), to: swap(m.to, box.state === 'unpacked' && i === box.back.length - 1) })),
  }));
}

// ---- changing the boxes ----

function save(db, box, fields, memberId, now) {
  const next = { ...box, ...fields };
  db.prepare('UPDATE move_boxes SET name = ?, room = ?, state = ?, fragile = ?, back = ?, version = version + 1, by_member = ?, updated_at = ? WHERE id = ? AND home_id = ?').run(
    seal(db, 'move_boxes.name', next.name),
    seal(db, 'move_boxes.room', next.room),
    next.state,
    next.fragile ? 1 : 0,
    seal(db, 'move_boxes.back', backText(next.back)),
    memberId,
    now,
    box.id,
    box.home_id,
  );
}

/**
 * Add a box. `name` is optional (the next free "Box N"), `things` are saved at the box (at most 40 of them). Naming a box that
 * is already saved in the home takes it along with everything in it.
 * @returns {{ok: true, box: object} | {ok: false, reason: 'invalid_name' | 'invalid_room' | 'invalid_things' | 'invalid_body' | 'name_taken' | 'too_many'}}
 */
export function addBox(db, { home, member, viewer = idOf(member), name, room, fragile = false, things, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  const place = cleanRoom(room);
  if (!place) return { ok: false, reason: 'invalid_room' };
  const named = name === undefined || name === null ? null : cleanName(name);
  if (named === '') return { ok: false, reason: 'invalid_name' };
  if (typeof fragile !== 'boolean' && fragile !== 0 && fragile !== 1) return { ok: false, reason: 'invalid_body' };
  const given = things === undefined || things === null ? [] : things;
  if (!Array.isArray(given) || given.length > MAX_ITEMS_PER_ADD || given.some((t) => typeof t !== 'string')) return { ok: false, reason: 'invalid_things' };
  return transaction(db, () => {
    const boxes = boxRows(db, homeId);
    if (boxes.length >= MAX_BOXES) return { ok: false, reason: 'too_many' };
    if (named && boxes.some((b) => foldName(b.name) === foldName(named))) return { ok: false, reason: 'name_taken' };
    const label = named ?? freeName(boxes, liveRows(db, homeId));
    const id = crypto.randomUUID();
    db.prepare(
      'INSERT INTO move_boxes (id, home_id, name, room, state, fragile, version, by_member, created_at, updated_at, back) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, NULL)',
    ).run(id, homeId, seal(db, 'move_boxes.name', label), seal(db, 'move_boxes.room', place), 'planned', fragile ? 1 : 0, memberId, now, now);
    const list = given.map((t) => oneLine(t, MAX_THING_CHARS)).filter(Boolean).map((t) => ({ name: t }));
    // the page never overwrites what the member can take back by chat: its changes use a group that is never committed
    if (list.length > 0) addItems(db, { home: homeId, member: memberId, place: label, items: list, undo: undoGroup(), now });
    return { ok: true, box: viewOf(db, homeId, id, viewer, now) };
  });
}

/**
 * Change one box from the page. `patch`: {room?, fragile?, state?, add?: string[], remove?: thingId}. `version` is the one the
 * page saw. State moves one step forward or one step back. All or nothing: when it says no, nothing was changed.
 * @returns {{ok: true, box: object} | {ok: false, reason: 'not_found'} | {ok: false, reason: 'changed' | 'not_allowed', box: object} | {ok: false, reason: 'invalid_body' | 'invalid_room' | 'invalid_things'}}
 */
export function changeBox(db, { home, member, viewer = idOf(member), boxId, version, patch = {}, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  if (!Number.isInteger(version) || !patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, reason: 'invalid_body' };
  const wantState = patch.state;
  if (wantState !== undefined && !STATES.includes(wantState)) return { ok: false, reason: 'invalid_body' };
  const room = patch.room === undefined ? undefined : cleanRoom(patch.room);
  if (room === '') return { ok: false, reason: 'invalid_room' };
  if (patch.fragile !== undefined && typeof patch.fragile !== 'boolean' && patch.fragile !== 0 && patch.fragile !== 1) return { ok: false, reason: 'invalid_body' };
  if (patch.remove !== undefined && typeof patch.remove !== 'string') return { ok: false, reason: 'invalid_body' };
  const add = patch.add === undefined ? [] : patch.add;
  if (!Array.isArray(add) || add.length > MAX_ITEMS_PER_ADD || add.some((t) => typeof t !== 'string')) return { ok: false, reason: 'invalid_things' };
  return transaction(db, () => {
    const box = boxRows(db, homeId).find((b) => b.id === boxId);
    if (!box) return { ok: false, reason: 'not_found' };
    const fresh = () => viewOf(db, homeId, boxId, viewer, now);
    if (box.version !== version) return { ok: false, reason: 'changed', box: fresh() };
    const target = wantState === undefined ? box.state : wantState;
    const things = add.map((t) => oneLine(t, MAX_THING_CHARS)).filter(Boolean);
    const rows = liveRows(db, homeId);
    const ctx = context(db, homeId, viewer, now);
    const removing = patch.remove === undefined ? null : contentsOf(rows, box).find((r) => r.id === patch.remove && canSee(ctx.members, r, ctx.viewer, now));
    const stepOk = Math.abs(rank(target) - rank(box.state)) <= 1;
    if (!stepOk || (patch.remove !== undefined && !removing) || (things.length > 0 && target === 'unpacked')) return { ok: false, reason: 'not_allowed', box: fresh() };

    let current = { ...box };
    let changed = false;
    if (room !== undefined && room !== box.room) {
      current = { ...current, back: goRoom(db, homeId, box, room, memberId, now), room };
      changed = true;
    }
    const fragile = patch.fragile === undefined ? box.fragile : patch.fragile === true || patch.fragile === 1;
    if (fragile !== box.fragile) {
      current.fragile = fragile;
      changed = true;
    }
    const group = undoGroup(); // the page does not replace what the member can take back by chat
    if (removing) {
      deleteItem(db, { home: homeId, member: memberId, viewer: memberId, itemId: removing.id, undo: group, now });
      changed = true;
    }
    if (things.length > 0) {
      const place = current.state === 'arrived' ? `${current.room}, ${box.name}` : contentsOf(rows, box)[0]?.place || box.name;
      const saved = addItems(db, { home: homeId, member: memberId, place, items: things.map((name) => ({ name })), undo: group, now });
      // a thing added to an arrived box goes back to the box's own place when the box steps back
      const top = current.back.at(-1);
      if (current.state === 'arrived' && top?.to === 'arrived') for (const it of saved.items) top.moves.push({ id: it.id, from: box.name, to: place });
      if (saved.items.length > 0) changed = true;
    }
    if (target !== box.state) {
      const stepped = rank(target) > rank(box.state) ? goForward(db, homeId, current, target, memberId, now) : goBack(db, homeId, current, memberId, now);
      current = { ...current, back: stepped.back, state: target };
      changed = true;
    }
    if (changed) save(db, box, { room: current.room, fragile: current.fragile, state: current.state, back: current.back }, memberId, now);
    return { ok: true, box: fresh() };
  });
}

/**
 * Take a box out of the move. Only while it is planned or packed: after that its things are in the new home and the box has
 * done its work. Its things stay where they are.
 * @returns {{ok: true} | {ok: false, reason: 'not_found'} | {ok: false, reason: 'changed' | 'not_allowed', box: object}}
 */
export function removeBox(db, { home, member, viewer = idOf(member), boxId, version, now = Date.now() }) {
  const homeId = idOf(home);
  if (!Number.isInteger(version)) return { ok: false, reason: 'invalid_body' };
  return transaction(db, () => {
    const box = boxRows(db, homeId).find((b) => b.id === boxId);
    if (!box) return { ok: false, reason: 'not_found' };
    if (box.version !== version) return { ok: false, reason: 'changed', box: viewOf(db, homeId, boxId, viewer, now) };
    if (rank(box.state) > 1) return { ok: false, reason: 'not_allowed', box: viewOf(db, homeId, boxId, viewer, now) };
    db.prepare('DELETE FROM move_boxes WHERE id = ? AND home_id = ?').run(boxId, homeId);
    return { ok: true };
  });
}

/** The move is over: the boxes are gone, the things keep the places they have. Returns how many boxes there were. */
export function finishMove(db, { home }) {
  return db.prepare('DELETE FROM move_boxes WHERE home_id = ?').run(idOf(home)).changes;
}

// ---- chat ----

/**
 * Chat says where a box is now ("box 3 arrived", "boxes 3 and 5 are here"): forward only, and it may skip a step. A box that
 * is already there or further stays as it is. All of it is ONE step for "undo": the boxes go back with the things they moved.
 * @param {{id: string, state: string}[]} targets
 * @returns {{id: string, name: string, room: string, from: string, to: string, outcome: 'moved' | 'same' | 'further'}[]}
 */
export function setStates(db, { home, member, targets, now = Date.now() }) {
  const homeId = idOf(home);
  const memberId = idOf(member);
  return transaction(db, () => {
    const boxes = new Map(boxRows(db, homeId).map((b) => [b.id, b]));
    const group = undoGroup();
    const results = [];
    for (const { id, state } of targets) {
      const box = boxes.get(id);
      if (!box || !STATES.includes(state)) continue;
      const result = { id, name: box.name, room: box.room, from: box.state, to: state, outcome: 'moved' };
      if (rank(state) === rank(box.state)) result.outcome = 'same';
      else if (rank(state) < rank(box.state)) result.outcome = 'further';
      else {
        const { back, was } = goForward(db, homeId, box, state, memberId, now);
        // the undo op carries the plain back string as it was, so that taking the step back restores exactly that
        group.ops.push({
          op: 'set_box',
          box_id: box.id,
          name: box.name,
          state: box.state,
          room: box.room,
          back: backText(box.back),
          moves: [...was].map(([item_id, place]) => ({ item_id, place })),
        });
        group.summaries.push(`Marked ${box.name} as ${state}`);
        save(db, box, { state, back }, memberId, now);
      }
      results.push(result);
    }
    commitUndo(db, { home: homeId, member: memberId, group, now });
    return results;
  });
}
