// Moving day, the rules (src/core/move.js), the chat commands (src/move.js through the agent), the group chat and the web
// try-out of the sample home. In-memory database, fake brain, no network. Run under npm run test:encrypted too: nothing here
// filters on an encrypted column in SQL.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import { COPY } from '../src/agent.js';
import { createDemoSandbox } from '../src/demo.js';
import { handleGroup } from '../src/group.js';
import { createHomeFor, deleteHome, getMember, joinHome, removeMember, setMemberName } from '../src/core/homes.js';
import { addItems, forgetAll, lastAction, moveItem, setHolder, undoLast } from '../src/core/items.js';
import { MAX_BOXES, addBox, changeBox, finishMove, hasMove, listBoxes, listMove, removeBox, setStates } from '../src/core/move.js';
import { SYSTEM } from '../src/core/secret.js';
import { openDb } from '../src/store.js';
import { chatIdFor, decision, fakeBrain, joinWithApproval, makeWorld, memberRowByChat } from './helpers.mjs';

const T0 = Date.parse('2026-12-16T12:00:00Z');
const SECRET = (from) => ({ from: [from.id], names: [from.display_name], until: '2026-12-25' });

/** A home with Anna (owner), Tom and Mia, and a clock on T0. */
function family() {
  const db = openDb(':memory:');
  const first = createHomeFor(db, { senderHash: 'h-anna', chatId: 'chat_a', now: T0 });
  setMemberName(db, first.member.id, 'Anna');
  const join = (hash, name) => {
    const m = createHomeFor(db, { senderHash: hash, chatId: `chat_${name}`, now: T0 });
    joinHome(db, m.member, first.home.invite_code, { now: T0 + 1 });
    setMemberName(db, m.member.id, name);
    return getMember(db, m.member.id);
  };
  return { db, home: first.home.id, anna: getMember(db, first.member.id), tom: join('h-tom', 'Tom'), mia: join('h-mia', 'Mia') };
}

const live = (f) => f.db.prepare('SELECT * FROM items WHERE home_id = ? AND deleted_at IS NULL ORDER BY rowid').all(f.home);
const placeOf = (f, name) => live(f).find((r) => r.name === name)?.place;
const placesOf = (f, ...names) => names.map((n) => placeOf(f, n));
const boxRowsOf = (f) => f.db.prepare('SELECT * FROM move_boxes WHERE home_id = ?').all(f.home);
const firstBox = (f) => listMove(f.db, { home: f.home, viewer: f.anna.id }).boxes[0];

function made(f, extra = {}) {
  const r = addBox(f.db, { home: f.home, member: f.anna.id, room: 'Kitchen', now: T0, ...extra });
  assert.ok(r.ok, JSON.stringify(r));
  return r.box;
}
function patch(f, b, p, { member = f.anna, now = T0 + 1000 } = {}) {
  return changeBox(f.db, { home: f.home, member: member.id, boxId: b.id, version: b.version, patch: p, now });
}
function stepTo(f, b, state, who) {
  const r = patch(f, b, { state }, who);
  assert.ok(r.ok, `${state}: ${JSON.stringify(r)}`);
  return r.box;
}
const save = (f, place, names, extra = {}) => addItems(f.db, { home: f.home, member: f.anna.id, place, items: names.map((name) => ({ name })), now: T0, ...extra });

// ---- boxes: names, limits, contents ----

test('a new box gets the next free "Box N": not a name of a thing or the end of a place in the home, and never twice', () => {
  const f = family();
  save(f, 'garage', ['Box 2']);
  save(f, 'attic, box 3', ['wreath']);
  assert.equal(made(f).name, 'Box 1');
  assert.equal(made(f).name, 'Box 4', 'Box 2 is a saved thing and Box 3 is the end of a place');
  assert.equal(made(f, { name: '  kitchen   stuff,  fragile ' }).name, 'kitchen stuff fragile', 'one line, no comma: the last comma of a place starts the box name');
  assert.equal(made(f).name, 'Box 5');
  for (const name of ['box 1', ' BOX   1 ', 'Box 4']) assert.deepEqual(addBox(f.db, { home: f.home, member: f.anna.id, room: 'Kitchen', name, now: T0 }), { ok: false, reason: 'name_taken' }, name);
  assert.equal(made(f, { name: 'Box 3' }).name, 'Box 3', 'a box that is already saved in the home can be named: it is taken along');
  f.db.close();
});

test('a box needs a room; what is wrong is refused with a reason and nothing is written', () => {
  const f = family();
  const bad = (extra, reason) => assert.deepEqual(addBox(f.db, { home: f.home, member: f.anna.id, now: T0, ...extra }), { ok: false, reason }, JSON.stringify(extra));
  bad({}, 'invalid_room');
  bad({ room: '   ' }, 'invalid_room');
  bad({ room: 5 }, 'invalid_room');
  bad({ room: 'Kitchen', name: '' }, 'invalid_name');
  bad({ room: 'Kitchen', name: ' , ' }, 'invalid_name');
  bad({ room: 'Kitchen', name: 7 }, 'invalid_name');
  bad({ room: 'Kitchen', things: 'plates' }, 'invalid_things');
  bad({ room: 'Kitchen', things: [1] }, 'invalid_things');
  bad({ room: 'Kitchen', things: Array.from({ length: 41 }, (_, i) => `thing ${i}`) }, 'invalid_things');
  bad({ room: 'Kitchen', fragile: 'yes' }, 'invalid_body');
  assert.equal(boxRowsOf(f).length, 0);
  assert.equal(live(f).length, 0, 'no thing was saved either');
  assert.equal(made(f, { room: 'x'.repeat(100) }).room.length, 60, 'a long room is cut');
  assert.equal(made(f, { things: Array.from({ length: 40 }, (_, i) => `thing ${i}`) }).things.length, 40);
  f.db.close();
});

test('at most 100 boxes in a home; taking one out makes room for another', () => {
  const f = family();
  for (let i = 0; i < MAX_BOXES; i++) made(f);
  assert.deepEqual(addBox(f.db, { home: f.home, member: f.anna.id, room: 'Kitchen', now: T0 }), { ok: false, reason: 'too_many' });
  const first = firstBox(f);
  assert.deepEqual(removeBox(f.db, { home: f.home, member: f.anna.id, boxId: first.id, version: first.version }), { ok: true });
  assert.equal(made(f).name, first.name, 'the smallest free number again');
  f.db.close();
});

test('the things of a box are the live things whose place ends in its name, and nothing else: no second list', () => {
  const f = family();
  save(f, 'garage, Box 1', ['tent']);
  save(f, 'Box 10', ['ten']);
  save(f, 'attic', ['Box 1']);
  const b = made(f, { name: 'Box 1', things: ['plates'] });
  assert.deepEqual(b.things.map((t) => t.name).sort(), ['plates', 'tent']);
  // a thing saved later by chat is in the box without anybody telling the move
  save(f, 'Box 1', ['glasses']);
  assert.deepEqual(firstBox(f).things.map((t) => t.name).sort(), ['glasses', 'plates', 'tent']);
  // and a thing that is moved away is out of it
  moveItem(f.db, { home: f.home, member: f.tom.id, itemId: live(f).find((r) => r.name === 'tent').id, newPlace: 'shed', now: T0 });
  assert.deepEqual(firstBox(f).things.map((t) => t.name).sort(), ['glasses', 'plates']);
  f.db.close();
});

test('the boxes come in natural order, with who changed them last and when', () => {
  const f = family();
  for (const name of ['Box 10', 'Box 2', 'Box 1']) made(f, { name });
  const b2 = listMove(f.db, { home: f.home, viewer: f.anna.id }).boxes.find((b) => b.name === 'Box 2');
  const changed = stepTo(f, b2, 'packed', { member: f.tom, now: T0 + 5000 });
  const { boxes } = listMove(f.db, { home: f.home, viewer: f.anna.id });
  assert.deepEqual(boxes.map((b) => b.name), ['Box 1', 'Box 2', 'Box 10']);
  assert.deepEqual([changed.by, changed.at], ['Tom', T0 + 5000]);
  assert.deepEqual([boxes[0].by, boxes[0].at], ['Anna', T0]);
  // `mine`: the reader made the last change of it
  assert.deepEqual(boxes.map((b) => b.mine), [true, false, true]);
  assert.deepEqual(listMove(f.db, { home: f.home, viewer: f.tom.id }).boxes.map((b) => b.mine), [false, true, false]);
  assert.deepEqual(listMove(f.db, { home: f.home, viewer: null }).boxes.map((b) => b.mine), [false, false, false]);
  removeMember(f.db, f.home, f.tom.id);
  assert.equal(listMove(f.db, { home: f.home, viewer: f.anna.id }).boxes[1].by, null, 'a member who left is not named');
  f.db.close();
});

test('boxes already saved in the home and not part of the move are found, and naming one takes it along', () => {
  const f = family();
  save(f, 'attic, box 7', ['wreath', 'nativity set']);
  save(f, 'garage', ['Box 9']);
  made(f, { name: 'Box 1' });
  assert.deepEqual(listMove(f.db, { home: f.home, viewer: f.anna.id }).found, [
    { name: 'Box 7', place: 'attic', things: 2 },
    { name: 'Box 9', place: 'garage', things: 0 },
  ]);
  const taken = made(f, { name: 'box 7' });
  assert.deepEqual(taken.things.map((t) => t.name).sort(), ['nativity set', 'wreath']);
  assert.deepEqual(listMove(f.db, { home: f.home, viewer: f.anna.id }).found, [{ name: 'Box 9', place: 'garage', things: 0 }]);
  const arrived = stepTo(f, stepTo(f, taken, 'packed'), 'arrived');
  assert.equal(arrived.things.length, 2);
  assert.deepEqual(placesOf(f, 'wreath', 'nativity set'), ['Kitchen, box 7', 'Kitchen, box 7']);
  f.db.close();
});

// ---- the steps ----

test('forward: arriving puts the things at "<room>, <box>" and the box itself in the room, unpacking puts everything in the room', () => {
  const f = family();
  let b = made(f, { name: 'Box 1', room: 'Kitchen', things: ['plates', 'glasses'] });
  save(f, 'garage', ['Box 1']); // the box itself, saved as a thing
  assert.deepEqual([b.state, b.version], ['planned', 1]);
  b = stepTo(f, b, 'packed');
  assert.deepEqual([b.state, b.version], ['packed', 2]);
  assert.deepEqual(placesOf(f, 'plates', 'glasses', 'Box 1'), ['Box 1', 'Box 1', 'garage'], 'packing moves nothing');
  b = stepTo(f, b, 'arrived');
  assert.deepEqual(placesOf(f, 'plates', 'glasses', 'Box 1'), ['Kitchen, Box 1', 'Kitchen, Box 1', 'Kitchen']);
  assert.deepEqual(b.things.map((t) => t.name).sort(), ['glasses', 'plates']);
  b = stepTo(f, b, 'unpacked');
  assert.deepEqual(placesOf(f, 'plates', 'glasses', 'Box 1'), ['Kitchen', 'Kitchen', 'Kitchen']);
  assert.deepEqual([b.state, b.version, b.things], ['unpacked', 4, []], 'an unpacked box holds nothing: the things are in the room');
  // the history of a thing says where it went
  const trail = f.db.prepare('SELECT action, from_place, to_place FROM item_history WHERE item_id = ? ORDER BY id').all(live(f).find((r) => r.name === 'plates').id);
  assert.deepEqual(trail.map((h) => [h.action, h.from_place, h.to_place]), [['add', null, 'Box 1'], ['move', 'Box 1', 'Kitchen, Box 1'], ['move', 'Kitchen, Box 1', 'Kitchen']]);
  f.db.close();
});

test('nobody who has a thing loses it by a box moving: held_by stays', () => {
  const f = family();
  const b = made(f, { things: ['drill'] });
  setHolder(f.db, { home: f.home, member: f.anna.id, itemId: live(f)[0].id, holder: 'Sam', now: T0 });
  stepTo(f, stepTo(f, b, 'packed'), 'arrived');
  assert.deepEqual([placeOf(f, 'drill'), live(f)[0].held_by], ['Kitchen, Box 1', 'Sam']);
  f.db.close();
});

test('one step back puts back exactly the things that are still where the step put them', () => {
  const f = family();
  let b = made(f, { name: 'Box 1', things: ['plates', 'glasses', 'bowls'] });
  save(f, 'garage', ['Box 1']);
  b = stepTo(f, stepTo(f, b, 'packed'), 'arrived');
  moveItem(f.db, { home: f.home, member: f.anna.id, itemId: live(f).find((r) => r.name === 'glasses').id, newPlace: 'sofa', now: T0 });
  const back = stepTo(f, b, 'packed');
  assert.deepEqual(placesOf(f, 'plates', 'bowls', 'glasses', 'Box 1'), ['Box 1', 'Box 1', 'sofa', 'garage'], 'a thing somebody moved since is left alone');
  assert.equal(back.state, 'packed');
  const planned = stepTo(f, back, 'planned');
  assert.equal(planned.state, 'planned');
  const again = patch(f, planned, { state: 'planned' });
  assert.deepEqual([again.ok, again.box.version], [true, planned.version], 'the same state again is no step and no new version');
  f.db.close();
});

test('from the page only one step forward or one step back; anything else says not_allowed and changes nothing', () => {
  const f = family();
  const b = made(f, { things: ['plates'] });
  const before = JSON.stringify([boxRowsOf(f), live(f)]);
  for (const state of ['arrived', 'unpacked']) {
    const r = patch(f, b, { state });
    assert.deepEqual([r.ok, r.reason, r.box.state, r.box.version], [false, 'not_allowed', 'planned', 1], state);
  }
  assert.equal(JSON.stringify([boxRowsOf(f), live(f)]), before, 'nothing changed');
  const arrived = stepTo(f, stepTo(f, b, 'packed'), 'arrived');
  const two = patch(f, arrived, { state: 'planned', room: 'Office' });
  assert.deepEqual([two.ok, two.reason], [false, 'not_allowed'], 'two steps back, and nothing of the same change either');
  assert.equal(firstBox(f).room, 'Kitchen');
  assert.equal(patch(f, arrived, { state: 'packed', room: 'Office' }).ok, true, 'one step back with something else is fine');
  for (const state of ['done', 5, null]) assert.deepEqual(patch(f, b, { state }), { ok: false, reason: 'invalid_body' }, String(state));
  f.db.close();
});

test('versions: a change carries the version the page saw; another version changes nothing and returns the box as it is', () => {
  const f = family();
  const b = made(f, { things: ['plates'] });
  const tom = stepTo(f, b, 'packed', { member: f.tom }); // version 2, by Tom
  const stale = patch(f, b, { state: 'packed' }, { member: f.anna }); // Anna still saw version 1
  assert.deepEqual([stale.ok, stale.reason, stale.box.version, stale.box.state, stale.box.by], [false, 'changed', 2, 'packed', 'Tom']);
  const stale2 = patch(f, b, { room: 'Office', fragile: true, add: ['lamp'] });
  assert.equal(stale2.reason, 'changed');
  assert.deepEqual([placeOf(f, 'lamp'), boxRowsOf(f)[0].room, boxRowsOf(f)[0].fragile, boxRowsOf(f)[0].version], [undefined, 'Kitchen', 0, 2], 'not even a part of it');
  assert.equal(patch(f, { ...tom, version: 2.5 }, { state: 'arrived' }).reason, 'invalid_body');
  assert.equal(patch(f, { id: 'nope', version: 1 }, {}).reason, 'not_found');
  assert.equal(changeBox(f.db, { home: f.home, member: f.anna.id, boxId: tom.id, version: undefined, patch: {} }).reason, 'invalid_body');
  const fine = patch(f, tom, { state: 'arrived' }, { member: f.anna });
  assert.deepEqual([fine.ok, fine.box.version, fine.box.by], [true, 3, 'Anna']);
  f.db.close();
});

test('one change from the page is one version, however many things it does; a change that does nothing keeps the version', () => {
  const f = family();
  const b = made(f, { things: ['plates'] });
  const r = patch(f, b, { room: 'Office', fragile: true, add: ['lamp', 'desk'], state: 'packed' });
  assert.deepEqual([r.ok, r.box.version, r.box.room, r.box.fragile, r.box.state, r.box.things.length], [true, 2, 'Office', true, 'packed', 3]);
  const same = patch(f, r.box, { room: 'Office', fragile: true });
  assert.deepEqual([same.ok, same.box.version], [true, 2], 'nothing to change: no new version');
  const empty = patch(f, same.box, {});
  assert.deepEqual([empty.ok, empty.box.version], [true, 2]);
  assert.equal(patch(f, same.box, { room: '  ' }).reason, 'invalid_room');
  assert.equal(patch(f, same.box, { fragile: 'no' }).reason, 'invalid_body');
  assert.equal(patch(f, same.box, { add: 'lamp' }).reason, 'invalid_things');
  assert.equal(patch(f, same.box, { add: Array.from({ length: 41 }, (_, i) => `t${i}`) }).reason, 'invalid_things');
  f.db.close();
});

test('a room change moves the things of an arrived box, and the step back still finds them', () => {
  const f = family();
  let b = made(f, { name: 'Box 1', room: 'Kitchen', things: ['plates'] });
  save(f, 'garage', ['Box 1']);
  b = stepTo(f, stepTo(f, b, 'packed'), 'arrived');
  b = patch(f, b, { room: 'Office' }).box;
  assert.deepEqual(placesOf(f, 'plates', 'Box 1'), ['Office, Box 1', 'Office']);
  b = stepTo(f, b, 'packed');
  assert.deepEqual(placesOf(f, 'plates', 'Box 1'), ['Box 1', 'garage']);

  // a packed box only has a room it is going to: nothing moves
  b = patch(f, b, { room: 'Bedroom' }).box;
  assert.deepEqual(placesOf(f, 'plates', 'Box 1'), ['Box 1', 'garage']);
  b = stepTo(f, b, 'arrived');
  assert.deepEqual(placesOf(f, 'plates', 'Box 1'), ['Bedroom, Box 1', 'Bedroom']);

  // an unpacked box leaves the things where they are, and a step back brings them into the box of the new room
  b = stepTo(f, b, 'unpacked');
  b = patch(f, b, { room: 'Hall' }).box;
  assert.deepEqual(placesOf(f, 'plates'), ['Bedroom']);
  b = stepTo(f, b, 'arrived');
  assert.deepEqual(placesOf(f, 'plates', 'Box 1'), ['Hall, Box 1', 'Bedroom'], 'the things are in the box of the room it has now');
  f.db.close();
});

test('things can be added and taken out; not once the box is unpacked; a thing added while it is here goes back with the box', () => {
  const f = family();
  let b = made(f, { name: 'Box 1', things: ['plates'] });
  b = patch(f, b, { add: ['lamp'] }).box;
  assert.equal(placeOf(f, 'lamp'), 'Box 1');
  b = stepTo(f, stepTo(f, b, 'packed'), 'arrived');
  b = patch(f, b, { add: ['clock'] }).box;
  assert.equal(placeOf(f, 'clock'), 'Kitchen, Box 1');
  b = stepTo(f, b, 'packed');
  assert.deepEqual(placesOf(f, 'plates', 'lamp', 'clock'), ['Box 1', 'Box 1', 'Box 1']);
  const out = patch(f, b, { remove: b.things.find((t) => t.name === 'lamp').id });
  assert.equal(out.ok, true);
  assert.deepEqual(out.box.things.map((t) => t.name).sort(), ['clock', 'plates']);
  assert.equal(placeOf(f, 'lamp'), undefined, 'the thing is deleted');
  assert.equal(patch(f, out.box, { remove: crypto.randomUUID() }).reason, 'not_allowed', 'not a thing of this box');
  save(f, 'garage', ['tent']);
  assert.equal(patch(f, out.box, { remove: live(f).find((r) => r.name === 'tent').id }).reason, 'not_allowed', 'a thing of another place is not removed through a box');
  assert.equal(patch(f, out.box, { remove: 7 }).reason, 'invalid_body');
  const unpacked = stepTo(f, stepTo(f, out.box, 'arrived'), 'unpacked');
  const noAdd = patch(f, unpacked, { add: ['towel'] });
  assert.deepEqual([noAdd.ok, noAdd.reason, placeOf(f, 'towel')], [false, 'not_allowed', undefined]);
  assert.equal(patch(f, stepTo(f, unpacked, 'arrived'), { add: ['towel'], state: 'unpacked' }).reason, 'not_allowed', 'the box would be unpacked');
  f.db.close();
});

test('the page never replaces what a member can take back by chat', () => {
  const f = family();
  const b = made(f, { name: 'Box 1', things: ['plates'] });
  setStates(f.db, { home: f.home, member: f.anna, targets: [{ id: b.id, state: 'arrived' }], now: T0 });
  patch(f, firstBox(f), { add: ['lamp'], fragile: true });
  addBox(f.db, { home: f.home, member: f.anna.id, room: 'Office', things: ['x'], now: T0 + 2 });
  assert.equal(lastAction(f.db, f.anna.id, f.home, f.anna.id).summary, 'Marked Box 1 as arrived');
  f.db.close();
});

test('a box is taken out of the move only while it is planned or packed; its things stay', () => {
  const f = family();
  const a = made(f, { things: ['plates'] });
  const packed = stepTo(f, a, 'packed');
  assert.equal(removeBox(f.db, { home: f.home, member: f.anna.id, boxId: a.id, version: 1 }).reason, 'changed', 'the version is checked');
  assert.deepEqual(removeBox(f.db, { home: f.home, member: f.anna.id, boxId: a.id, version: packed.version }), { ok: true });
  assert.deepEqual([boxRowsOf(f).length, placeOf(f, 'plates')], [0, 'Box 1']);
  const b = made(f, { things: ['pans'] });
  assert.equal(b.name, 'Box 2', 'Box 1 is still the end of a place');
  const arrived = stepTo(f, stepTo(f, b, 'packed'), 'arrived');
  const no = removeBox(f.db, { home: f.home, member: f.anna.id, boxId: b.id, version: arrived.version });
  assert.deepEqual([no.ok, no.reason, no.box.state], [false, 'not_allowed', 'arrived']);
  assert.equal(removeBox(f.db, { home: f.home, member: f.anna.id, boxId: 'x', version: 1 }).reason, 'not_found');
  assert.equal(removeBox(f.db, { home: f.home, member: f.anna.id, boxId: b.id, version: 'one' }).reason, 'invalid_body');
  assert.equal(finishMove(f.db, { home: f.home }), 1);
  assert.deepEqual([hasMove(f.db, f.home), placeOf(f, 'pans')], [false, 'Kitchen, Box 2'], 'the things keep the places they have');
  f.db.close();
});

test('one home never reads or changes the box of another', () => {
  const f = family();
  const other = createHomeFor(f.db, { senderHash: 'h-other', chatId: 'chat_o', now: T0 });
  const b = made(f, { things: ['plates'] });
  assert.equal(changeBox(f.db, { home: other.home.id, member: other.member.id, boxId: b.id, version: 1, patch: { state: 'packed' } }).reason, 'not_found');
  assert.equal(removeBox(f.db, { home: other.home.id, member: other.member.id, boxId: b.id, version: 1 }).reason, 'not_found');
  assert.deepEqual(listMove(f.db, { home: other.home.id, viewer: other.member.id }), { boxes: [], found: [] });
  assert.equal(finishMove(f.db, { home: other.home.id }), 0);
  assert.equal(hasMove(f.db, other.home.id), false);
  assert.equal(boxRowsOf(f).length, 1);
  f.db.close();
});

// ---- secrets ----

test('a thing that is a secret from the person moving the box goes along, and is never counted, named or hinted', () => {
  const f = family();
  let b = made(f, { name: 'Box 1', things: ['plates'] });
  save(f, 'Box 1', ['Scarf'], { member: f.mia.id, secret: SECRET(f.anna) }); // a present for Anna, kept by Mia
  const names = (viewer) => firstBox({ ...f, anna: { id: viewer } }).things.map((t) => t.name).sort();
  assert.deepEqual(names(f.anna.id), ['plates'], 'not for Anna');
  assert.deepEqual(names(f.mia.id), ['Scarf', 'plates']);
  assert.deepEqual(names(f.tom.id), ['Scarf', 'plates'], 'a bystander may see it');
  assert.deepEqual(listMove(f.db, { home: f.home, viewer: null }).boxes[0].things.map((t) => t.name), ['plates'], 'never in the group chat');
  assert.deepEqual(listMove(f.db, { home: f.home, viewer: SYSTEM }).boxes[0].things.map((t) => t.name).sort(), ['Scarf', 'plates']);
  b = stepTo(f, stepTo(f, b, 'packed'), 'arrived'); // Anna moves it
  assert.equal(placeOf(f, 'Scarf'), 'Kitchen, Box 1', 'it moved along');
  assert.deepEqual(b.things.map((t) => t.name), ['plates'], 'and the answer to Anna does not hold it');
  assert.equal(patch(f, b, { remove: live(f).find((r) => r.name === 'Scarf').id }).reason, 'not_allowed', 'she cannot take it out: it does not exist for her');
  assert.equal(placeOf(f, 'Scarf'), 'Kitchen, Box 1');
  const back = stepTo(f, b, 'packed');
  assert.equal(placeOf(f, 'Scarf'), 'Box 1', 'and back with the box');
  assert.deepEqual(back.things.map((t) => t.name), ['plates']);

  // the boxes already saved in the home: the count holds only what the viewer may see
  save(f, 'attic, box 7', ['wreath']);
  save(f, 'attic, box 7', ['Hat'], { member: f.mia.id, secret: SECRET(f.anna) });
  assert.equal(listMove(f.db, { home: f.home, viewer: f.anna.id }).found[0].things, 1);
  assert.equal(listMove(f.db, { home: f.home, viewer: f.mia.id }).found[0].things, 2);
  f.db.close();
});

// ---- chat steps and undo ----

test('chat: forward only, may skip a step; a box that is there already stays as it is; all of it is one undo step', () => {
  const f = family();
  const a = made(f, { name: 'Box 1', room: 'Kitchen', things: ['plates'] });
  const b = made(f, { name: 'Box 2', room: 'Bedroom', things: ['bedding'] });
  const c = made(f, { name: 'Box 3', room: 'Office', things: ['paper'] });
  stepTo(f, stepTo(f, c, 'packed'), 'arrived');
  const targets = [a, b, c, { id: 'unknown' }].map((x) => ({ id: x.id, state: 'arrived' }));
  const out = setStates(f.db, { home: f.home, member: f.anna, targets, now: T0 + 5 });
  assert.deepEqual(out.map((r) => [r.name, r.from, r.outcome]), [['Box 1', 'planned', 'moved'], ['Box 2', 'planned', 'moved'], ['Box 3', 'arrived', 'same']], 'planned to arrived skips packed');
  assert.deepEqual(placesOf(f, 'plates', 'bedding', 'paper'), ['Kitchen, Box 1', 'Bedroom, Box 2', 'Office, Box 3']);
  const further = setStates(f.db, { home: f.home, member: f.anna, targets: [{ id: a.id, state: 'packed' }], now: T0 + 6 });
  assert.deepEqual(further.map((r) => [r.from, r.to, r.outcome]), [['arrived', 'packed', 'further']], 'chat never goes back');
  assert.equal(placeOf(f, 'plates'), 'Kitchen, Box 1');
  // the undo step is still the first one: both boxes go back together
  assert.equal(lastAction(f.db, f.anna.id, f.home, f.anna.id).summary, 'Marked Box 1 as arrived; Marked Box 2 as arrived');
  const undone = undoLast(f.db, { home: f.home, member: f.anna.id, now: T0 + 7 });
  assert.deepEqual([undone.ok, undone.names], [true, 'Box 1, Box 2']);
  assert.deepEqual(placesOf(f, 'plates', 'bedding', 'paper'), ['Box 1', 'Box 2', 'Office, Box 3']);
  assert.deepEqual(Object.fromEntries(listBoxes(f.db, f.home).map((x) => [x.name, x.state])), { 'Box 1': 'planned', 'Box 2': 'planned', 'Box 3': 'arrived' });
  assert.deepEqual(boxRowsOf(f).map((r) => r.version), [3, 3, 3], 'taking back is a change too: the version goes up');
  assert.equal(undoLast(f.db, { home: f.home, member: f.anna.id, now: T0 + 8 }).ok, false, 'one step, once');
  f.db.close();
});

test('chat: a jump over several states goes back from the page one state at a time, and undo takes it back to the state it saw', () => {
  const f = family();
  const a = made(f, { name: 'Box 1', room: 'Kitchen', things: ['plates'] });
  save(f, 'garage', ['Box 1']);
  setStates(f.db, { home: f.home, member: f.anna, targets: [{ id: a.id, state: 'unpacked' }], now: T0 + 5 });
  assert.deepEqual(placesOf(f, 'plates', 'Box 1'), ['Kitchen', 'Kitchen']);
  const box = firstBox(f);
  assert.equal(box.state, 'unpacked');
  const arrived = stepTo(f, box, 'arrived');
  assert.deepEqual(placesOf(f, 'plates', 'Box 1'), ['Kitchen, Box 1', 'Kitchen']);
  const packed = stepTo(f, arrived, 'packed');
  assert.deepEqual(placesOf(f, 'plates', 'Box 1'), ['Box 1', 'garage']);
  assert.equal(packed.state, 'packed');
  assert.equal(undoLast(f.db, { home: f.home, member: f.anna.id, now: T0 + 9 }).ok, true);
  assert.equal(listBoxes(f.db, f.home)[0].state, 'planned');
  assert.deepEqual(placesOf(f, 'plates', 'Box 1'), ['Box 1', 'garage']);
  f.db.close();
});

test('undo of a step that moved a secret thing: not shown or done in the group, done in the private chat, and the box is not named to who must not know', () => {
  const f = family();
  const b = made(f, { name: 'Box 1', things: ['plates'] });
  save(f, 'Box 1', ['Scarf'], { member: f.mia.id, secret: SECRET(f.anna) });
  setStates(f.db, { home: f.home, member: f.tom, targets: [{ id: b.id, state: 'arrived' }], now: T0 + 5 });
  assert.equal(placeOf(f, 'Scarf'), 'Kitchen, Box 1');
  // in the group chat nobody is told apart, so nothing is shown or undone there: the step stays for the private chat
  assert.equal(lastAction(f.db, f.tom.id, f.home, null), null);
  assert.equal(undoLast(f.db, { home: f.home, member: f.tom.id, viewer: null, now: T0 + 6 }).ok, false);
  assert.equal(placeOf(f, 'Scarf'), 'Kitchen, Box 1', 'nothing changed');
  const own = undoLast(f.db, { home: f.home, member: f.tom.id, now: T0 + 7 });
  assert.deepEqual([own.ok, own.names, own.secret], [true, 'Box 1', true], 'Tom may see the scarf, so the box is named, but the answer stays off the public mirror');
  assert.equal(placeOf(f, 'Scarf'), 'Box 1');

  // Anna moves a box with a present for her in it: for her the step is not shown, and taking it back names nothing
  const c = made(f, { name: 'Box 2', things: ['x'] });
  save(f, 'Box 2', ['Hat'], { member: f.mia.id, secret: SECRET(f.anna) });
  setStates(f.db, { home: f.home, member: f.anna, targets: [{ id: c.id, state: 'arrived' }], now: T0 + 8 });
  assert.equal(placeOf(f, 'Hat'), 'Kitchen, Box 2');
  assert.equal(lastAction(f.db, f.anna.id, f.home, f.anna.id), null, 'a step that touched a thing she may not see is not shown');
  const undone = undoLast(f.db, { home: f.home, member: f.anna.id, now: T0 + 9 });
  assert.deepEqual([undone.ok, undone.secret, undone.names], [true, true, '']);
  assert.equal(placeOf(f, 'Hat'), 'Box 2');
  f.db.close();
});

test('a home that is deleted or that forgets everything loses its boxes too', () => {
  const f = family();
  made(f, { things: ['plates'] });
  const other = createHomeFor(f.db, { senderHash: 'h-o', chatId: 'chat_o', now: T0 });
  addBox(f.db, { home: other.home.id, member: other.member.id, room: 'Hall', now: T0 });
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM move_boxes').get().n, 2);
  forgetAll(f.db, { id: f.home });
  assert.deepEqual([boxRowsOf(f).length, f.db.prepare('SELECT COUNT(*) AS n FROM move_boxes').get().n], [0, 1], 'forget everything: only this home');
  deleteHome(f.db, other.home.id);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM move_boxes').get().n, 0);
  f.db.close();
});

// ---- the chat through the agent ----

const A = '+10000000001';
const B = '+10000000002';
const D = '+10000000004';
const textOf = (r) => r?.parts?.[0]?.value;
const STATES = ['planned', 'packed', 'arrived', 'unpacked'];

/** A home with a move: Box 1 here (Kitchen), Box 3 and Box 5 packed (Bedroom, Living room), Box 7 not packed yet (Kids' room). */
async function house(t) {
  const w = await makeWorld();
  t.after(w.cleanup);
  await w.send(A, 'START');
  const owner = memberRowByChat(w.db, chatIdFor(A));
  const home = owner.home_id;
  const make = (name, room, things, state) => {
    let box = addBox(w.db, { home, member: owner.id, room, name, things, now: w.clock.t }).box;
    for (const next of STATES.slice(1, STATES.indexOf(state) + 1)) box = changeBox(w.db, { home, member: owner.id, boxId: box.id, version: box.version, patch: { state: next }, now: w.clock.t }).box;
    return box;
  };
  make('Box 1', 'Kitchen', ['plates', 'wine glasses'], 'arrived');
  make('Box 3', 'Bedroom', ['bedding', 'alarm clock'], 'packed');
  make('Box 5', 'Living room', ['books'], 'packed');
  make('Box 7', "Kids' room", ['lego'], 'planned');
  const state = (name) => listBoxes(w.db, home).find((b) => b.name === name).state;
  const place = (name) => w.db.prepare('SELECT * FROM items WHERE home_id = ? AND deleted_at IS NULL').all(home).find((r) => r.name === name)?.place;
  return { ...w, owner, home, state, place };
}

test('"box 3 arrived": answered in code, no model, the things follow, and it says how many are here and what is missing', async (t) => {
  const h = await house(t);
  const r = await h.send(A, 'box 3 arrived');
  assert.equal(textOf(r), 'Box 3 is here. Room: Bedroom. Arrived so far: 2 of 4 boxes. Missing: Box 5. Not packed yet: Box 7.');
  assert.equal(h.brain.calls.length, 0, 'the model was not asked');
  assert.equal(h.state('Box 3'), 'arrived');
  assert.deepEqual([h.place('bedding'), h.place('alarm clock')], ['Bedroom, Box 3', 'Bedroom, Box 3']);
  assert.deepEqual([h.state('Box 5'), h.place('books')], ['packed', 'Box 5']);
  assert.equal(textOf(await h.send(A, 'Box 5 is here')), 'Box 5 is here. Room: Living room. Arrived so far: 3 of 4 boxes. Not packed yet: Box 7.');
  assert.equal(textOf(await h.send(A, 'box 7 is packed')), 'Box 7 is packed. Arrived so far: 3 of 4 boxes. Missing: Box 7.');
  assert.equal(textOf(await h.send(A, 'box 7 arrived')), "Box 7 is here. Room: Kids' room. All 4 boxes are here.");
  assert.equal(h.brain.calls.length, 0);
});

test('several boxes in one sentence, and boxes that are there already or further along', async (t) => {
  const h = await house(t);
  assert.equal(textOf(await h.send(A, 'boxes 3 and 5 arrived')), 'Here now: Box 3 (Bedroom), Box 5 (Living room). Arrived so far: 3 of 4 boxes. Not packed yet: Box 7.');
  assert.equal(textOf(await h.send(A, 'box 3, 5 and 1 are here')), 'Already marked as here: Box 3, Box 5, Box 1. Arrived so far: 3 of 4 boxes. Not packed yet: Box 7.');
  assert.equal(textOf(await h.send(A, 'box 1 is unpacked')), 'Box 1 is unpacked. Arrived so far: 3 of 4 boxes. Not packed yet: Box 7.');
  assert.equal(textOf(await h.send(A, 'boxes 1 and 3 packed')), 'Already past that step, nothing changed: Box 1 (unpacked), Box 3 (here). Arrived so far: 3 of 4 boxes. Not packed yet: Box 7.');
  assert.deepEqual([h.state('Box 1'), h.state('Box 3')], ['unpacked', 'arrived'], 'chat does not go backwards');
  assert.equal(h.place('plates'), 'Kitchen');
});

test('the questions: which boxes are missing, are all here; a question or a negation about one box changes nothing', async (t) => {
  const h = await house(t);
  const missing = "Arrived so far: 1 of 4 boxes. Missing: Box 3 (Bedroom), Box 5 (Living room). Not packed yet: Box 7 (Kids' room).";
  assert.equal(textOf(await h.send(A, 'which boxes are missing?')), missing);
  assert.equal(textOf(await h.send(A, 'are all the boxes here?')), missing);
  assert.equal(textOf(await h.send(A, 'did box 3 arrive?')), 'Box 3 is packed, not here yet. Room: Bedroom.');
  assert.equal(textOf(await h.send(A, 'box 3 has not arrived')), 'Box 3 is packed, not here yet. Room: Bedroom.');
  assert.equal(textOf(await h.send(A, 'is box 1 here?')), 'Box 1 is here. Room: Kitchen.');
  assert.equal(textOf(await h.send(A, 'box 7 is not packed')), "Box 7 is not packed yet. Room: Kids' room.");
  assert.deepEqual([h.state('Box 3'), h.state('Box 5'), h.state('Box 7')], ['packed', 'packed', 'planned']);
  assert.equal(h.brain.calls.length, 0);
  await h.send(A, 'boxes 3 and 5 arrived');
  await h.send(A, 'box 7 arrived');
  assert.equal(textOf(await h.send(A, 'are all the boxes here?')), 'All 4 boxes are here.');
  assert.equal(textOf(await h.send(A, 'how many boxes are left?')), 'All 4 boxes are here.');
  assert.equal(h.brain.calls.length, 0);
});

test('the same in Arabic, German, Spanish and French, answered in that language; the number is the same in every language', async (t) => {
  const h = await house(t);
  assert.equal(textOf(await h.send(A, 'Kiste 3 ist da')), 'Box 3 ist da. Raum: Bedroom. Bisher da: 2 von 4 Kisten. Es fehlen: Box 5. Noch nicht gepackt: Box 7.');
  assert.equal(textOf(await h.send(A, 'la caja 5 está empacada')), 'Ya estaba así (empacado): Box 5. Llegadas hasta ahora: 2 de 4 cajas. Faltan: Box 5. Sin empacar todavía: Box 7.');
  assert.equal(textOf(await h.send(A, 'carton 7 est emballé')), "On a emballé Box 7. Arrivés jusqu'ici : 2 cartons sur 4. Manquent : Box 5, Box 7.");
  assert.equal(textOf(await h.send(A, 'الصندوق 5 وصل')), 'وصل Box 5. الغرفة: Living room. وصل حتى الآن: 3 من 4 صناديق. الناقص: Box 7.');
  assert.equal(textOf(await h.send(A, 'welche Kisten fehlen noch?')), "Bisher da: 3 von 4 Kisten. Es fehlen: Box 7 (Kids' room).");
  assert.equal(textOf(await h.send(A, '¿llegó la caja 7?')), "Box 7 ya se empacó, todavía no llegó. Habitación: Kids' room.");
  assert.equal(textOf(await h.send(A, 'فرّغت الكرتونة 1')), 'تم تفريغ Box 1. وصل حتى الآن: 3 من 4 صناديق. الناقص: Box 7.');
  assert.equal(textOf(await h.send(A, 'Karton 7 ist ausgepackt')), 'Box 7 ist ausgepackt. Alle 4 Kisten sind da.');
  assert.equal(h.brain.calls.length, 0);
  assert.equal(h.place('lego'), "Kids' room");
});

test('what is not a sentence of this kind goes to the model: another place, an unknown box, two questions in one, a home without a move, an open question', async (t) => {
  const h = await house(t);
  for (const words of ['box 3 is in the garage now', 'box 12 arrived', 'the kitchen box arrived', 'box 3 is full of books', 'what is still missing?', 'Is box 3 here? and box 5 too?']) {
    const before = h.brain.calls.length;
    await h.send(A, words);
    assert.equal(h.brain.calls.length, before + 1, words);
  }
  assert.equal(h.state('Box 3'), 'packed');
  // an open question: "box 3 arrived" is an ordinary message then
  h.brain.next = decision({ reply: 'Where does it go?', actions: [{ type: 'need_place', items: [{ name: 'warranty card' }] }] });
  await h.send(A, 'a warranty card');
  h.brain.next = decision({ reply: 'Okay.' });
  const asked = h.brain.calls.length;
  await h.send(A, 'box 3 arrived');
  assert.equal(h.brain.calls.length, asked + 1, 'the model gets it: the question is open');
  assert.equal(h.state('Box 3'), 'packed');
  // a home without a move
  const w = await makeWorld();
  t.after(w.cleanup);
  await w.send(D, 'START');
  await w.send(D, 'box 3 arrived');
  assert.equal(w.brain.calls.length, 1, 'no move, no command');
});

test('a photo with the same words is a photo: the model reads it', async (t) => {
  const h = await house(t);
  await h.send(A, 'box 3 arrived', h.photo());
  assert.equal(h.brain.calls.length, 1);
  assert.equal(h.state('Box 3'), 'packed');
});

test('"undo" after a box step puts the box and its things back', async (t) => {
  const h = await house(t);
  await h.send(A, 'box 3 arrived');
  assert.equal(h.place('bedding'), 'Bedroom, Box 3');
  const r = await h.send(A, 'undo');
  assert.match(textOf(r), /Marked Box 3 as arrived/);
  assert.deepEqual([h.state('Box 3'), h.place('bedding')], ['packed', 'Box 3']);
  assert.equal(h.brain.calls.length, 0);
});

test('the web try-out runs the same commands once the sample move exists, and not before', async () => {
  const clock = { t: T0 };
  const brain = fakeBrain();
  const sandbox = createDemoSandbox({ brain, now: () => clock.t });
  const session = 'session-move-1';
  const first = await sandbox.reply({ text: 'box 3 arrived', session });
  assert.equal(brain.calls.length, 1, 'no move yet: the model answers');
  assert.ok(first.reply);
  const { homeId, memberId } = sandbox.homeFor(session);
  assert.equal(hasMove(sandbox.db, homeId), false, 'the move is made by opening the page, not by the chat');
  sandbox.seedMove(homeId, memberId);
  const r = await sandbox.reply({ text: 'box 3 arrived', session });
  assert.equal(brain.calls.length, 1, 'the second time it is code');
  assert.equal(r.reply, 'Box 3 is here. Room: Bedroom. Arrived so far: 5 of 8 boxes. Missing: Box 5, Box 7. Not packed yet: Box 8.');
  const answer = await sandbox.reply({ text: 'which boxes are missing?', session });
  assert.equal(answer.reply, "Arrived so far: 5 of 8 boxes. Missing: Box 5 (Living room), Box 7 (Kids' room). Not packed yet: Box 8 (Garage).");
  assert.equal(brain.calls.length, 1);
});

// ---- the family's group chat ----

let counter = 0;
async function group(t) {
  const w = await makeWorld();
  t.after(w.cleanup);
  await w.send(A, 'START');
  await joinWithApproval(w, A, B);
  const owner = memberRowByChat(w.db, chatIdFor(A));
  const home = owner.home_id;
  const id = `group_move_${++counter}`;
  let n = 0;
  const say = (sender, words) => handleGroup({ eventId: `g${++n}`, messageId: `gm_${n}`, chatId: id, isGroup: true, sender, service: 'iMessage', text: words, media: [], mentionsMe: false }, w.deps);
  await say(A, 'Tag, hi');
  addBox(w.db, { home, member: owner.id, room: 'Bedroom', name: 'Box 3', things: ['secret diary'], now: w.clock.t });
  const p = addBox(w.db, { home, member: owner.id, room: 'Kitchen', name: 'Box 4', things: ['pans'], now: w.clock.t });
  changeBox(w.db, { home, member: owner.id, boxId: p.box.id, version: 1, patch: { state: 'packed' }, now: w.clock.t });
  return { ...w, say, home, state: (name) => listBoxes(w.db, home).find((b) => b.name === name).state };
}

test('in the family group: a member can change a box, everybody can ask, and the answers name boxes and rooms, never what is in them', async (t) => {
  const g = await group(t);
  const asked = await g.say(B, 'Tag, which boxes are missing?');
  assert.equal(textOf(asked), 'Arrived so far: 0 of 2 boxes. Missing: Box 4 (Kitchen). Not packed yet: Box 3 (Bedroom).');
  const done = await g.say(B, 'Tag, box 3 arrived');
  assert.equal(textOf(done), 'Box 3 is here. Room: Bedroom. Arrived so far: 1 of 2 boxes. Missing: Box 4.');
  assert.equal(g.state('Box 3'), 'arrived');
  for (const reply of [asked, done]) assert.doesNotMatch(textOf(reply), /diary|pans/);

  // somebody who is not in the home may ask, and may not change
  assert.equal(textOf(await g.say(D, 'Tag, is box 4 here?')), 'Box 4 is packed, not here yet. Room: Kitchen.');
  assert.equal(textOf(await g.say(D, 'Tag, which boxes are missing?')), 'Arrived so far: 1 of 2 boxes. Missing: Box 4 (Kitchen).');
  assert.equal(textOf(await g.say(D, 'Tag, box 4 arrived')), COPY.groupMembersOnly.en);
  assert.equal(textOf(await g.say(D, 'Tag, Kiste 4 ist da')), COPY.groupMembersOnly.de, 'in the language of the sentence');
  assert.equal(g.state('Box 4'), 'packed');
  assert.equal(g.brain.calls.length, 0);
});

test('in the group "undo" takes a box step back like in the private chat', async (t) => {
  const g = await group(t);
  await g.say(A, 'Tag, box 4 arrived');
  assert.equal(g.state('Box 4'), 'arrived');
  assert.match(textOf(await g.say(A, 'Tag, undo')), /Marked Box 4 as arrived/);
  assert.equal(g.state('Box 4'), 'packed');
});
