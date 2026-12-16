// Named boxes through core: the brain is a fake, so these tests check what the app does with the decisions the
// prompt asks for (a box is the last part of the place, "garage, Christmas box"): contents saved or moved into a
// box, a whole box or any place moved with one move_place, one undo for all of it (and the "undo" word run in
// code), the photo flows, and the cap on actions. What the model decides is checked against the real model by
// scripts/brain-eval.mjs, not here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { catalog, getItem, places, countItems, historyFor, movePlace } from '../src/core/items.js';
import { undoCommandLang } from '../src/agent.js';
import { makeWorld, decision, chatIdFor, memberRowByChat, itemRowsNamed } from './helpers.mjs';

import { SYSTEM } from '../src/core/secret.js';
const A = '+10000000001';

const memberOf = (w) => memberRowByChat(w.db, chatIdFor(A));
const addAction = (place, names, extra = {}) => ({
  type: 'add_items',
  place,
  use_photo: false,
  items: names.map((name) => ({ name })),
  ...extra,
});
const idOf = (w, name) => catalog(w.db, memberOf(w).home_id, SYSTEM).find((c) => c.name === name).id;
const placeOf = (w, name) => getItem(w.db, memberOf(w).home_id, idOf(w, name), SYSTEM).place;

/** A home with `names` saved at `place`, one message each so nothing depends on the order of the ids. */
async function saveAt(w, place, names) {
  w.brain.next = decision({ actions: [addAction(place, names)] });
  await w.send(A, `${names.join(', ')} in ${place}`);
}

// ---- contents given with the box ----

test('contents with the box and its place: new things go into "garage, Christmas box", a thing saved elsewhere is moved there, one undo reverts both', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  const home = memberOf(w).home_id;
  await saveAt(w, 'garage, top shelf', ['Christmas lights']);
  const lights = idOf(w, 'Christmas lights');

  w.brain.next = decision({
    reply: 'Saved: the tree stand and the stockings are in the garage, Christmas box. I moved the lights there too.',
    actions: [
      addAction('garage, Christmas box', ['tree stand', 'stockings']),
      { type: 'move_item', item_id: lights, new_place: 'garage, Christmas box' },
    ],
  });
  const r = await w.send(A, 'The Christmas box is in the garage, inside are the lights, the tree stand and 4 stockings');
  assert.match(r.parts[0].value, /tree stand/);
  assert.equal(placeOf(w, 'tree stand'), 'garage, Christmas box');
  assert.equal(placeOf(w, 'stockings'), 'garage, Christmas box');
  assert.equal(placeOf(w, 'Christmas lights'), 'garage, Christmas box');
  assert.equal(countItems(w.db, home, SYSTEM), 3, 'the lights moved, they were not saved a second time');
  assert.ok(places(w.db, home, SYSTEM).includes('garage, Christmas box'), 'the box place is now a known place for the next message');

  const calls = w.brain.calls.length;
  const undone = await w.send(A, 'undo');
  assert.equal(w.brain.calls.length, calls, 'the bare word is run in code, the brain is not asked');
  assert.match(undone.parts[0].value, /^Undone: Saved tree stand, stockings in garage, Christmas box; Moved Christmas lights from garage, top shelf to garage, Christmas box\.$/);
  assert.equal(countItems(w.db, home, SYSTEM), 1, 'the added things are gone again');
  assert.equal(placeOf(w, 'Christmas lights'), 'garage, top shelf', 'the moved thing is back where it was');
  await w.cleanup();
});

test('a later message sees the box: its things are in the catalog with the box as the last part of the place', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  await saveAt(w, 'garage, Christmas box', ['tree stand', 'stockings']);
  await saveAt(w, 'attic, box 2', ['Advent wreath']);

  w.brain.next = decision({ reply: 'The tree stand and the stockings.' });
  await w.send(A, "What's in the Christmas box?");
  const seen = w.brain.calls.at(-1);
  const inBox = seen.catalog.filter((c) => c.place.endsWith(', Christmas box')).map((c) => c.name).sort();
  assert.deepEqual(inBox, ['stockings', 'tree stand'], 'what the prompt tells the model to list');
  assert.ok(seen.places.includes('garage, Christmas box'), 'KNOWN PLACES holds the exact place to reuse');

  // another thing into the same box: the same exact place is saved, no second spelling appears
  w.brain.next = decision({ actions: [addAction('garage, Christmas box', ['star'])] });
  await w.send(A, 'I put the star in the Christmas box too');
  assert.equal(placeOf(w, 'star'), 'garage, Christmas box');
  assert.equal(places(w.db, memberOf(w).home_id, SYSTEM).filter((p) => /christmas box/i.test(p)).length, 1);
  await w.cleanup();
});

// ---- moving a whole box, or any place, with one move_place ----

test('a whole box moves with ONE move_place: every thing in it and the box item, one history row each, one undo puts all of it back', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  const home = memberOf(w).home_id;
  const things = ['lights', 'tree stand', 'stockings', 'star', 'baubles', 'candles'];
  await saveAt(w, 'garage', ['Christmas box']);
  await saveAt(w, 'garage, Christmas box', things);
  await saveAt(w, 'garage, left side', ['Winter tires']);
  await saveAt(w, 'attic', ['Advent wreath']);

  w.brain.next = decision({
    reply: 'Done: the Christmas box and everything in it is in the attic.',
    actions: [{ type: 'move_place', place: 'garage, Christmas box', new_place: 'attic, Christmas box' }],
  });
  const r = await w.send(A, 'The Christmas box is in the attic now');
  assert.match(r.parts[0].value, /^Done/);
  assert.equal(placeOf(w, 'Christmas box'), 'attic', 'the box item moves along, without the box name');
  for (const n of things) assert.equal(placeOf(w, n), 'attic, Christmas box', n);
  assert.equal(placeOf(w, 'Winter tires'), 'garage, left side', 'nothing else is touched');
  assert.equal(placeOf(w, 'Advent wreath'), 'attic');
  for (const n of [...things, 'Christmas box']) {
    const moves = historyFor(w.db, idOf(w, n), SYSTEM).filter((h) => h.action === 'move');
    assert.equal(moves.length, 1, `${n} is moved once`);
  }
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM undo_log').get().n, 1, 'one undo step');

  // "undo" alone is run in code and says what it reverted
  const calls = w.brain.calls.length;
  const undone = await w.send(A, 'undo');
  assert.equal(w.brain.calls.length, calls);
  assert.equal(undone.parts[0].value, 'Undone: Moved Christmas box (6 things) from garage to attic.');
  assert.equal(placeOf(w, 'Christmas box'), 'garage');
  for (const n of things) assert.equal(placeOf(w, n), 'garage, Christmas box', `${n} is back in the box in the garage`);
  assert.equal(countItems(w.db, home, SYSTEM), 9);

  // the undo step is used up: a second one has nothing to revert
  const again = await w.send(A, 'undo');
  assert.match(again.parts[0].value, /nothing to undo/i);
  await w.cleanup();
});

test('move_place has no limit of its own: 450 things in one place (more than the 400 lines the model sees) all move, and one undo brings them all back', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  const home = memberOf(w).home_id;
  const names = Array.from({ length: 450 }, (_, n) => `part ${String(n).padStart(3, '0')}`);
  for (let i = 0; i < names.length; i += 40) await saveAt(w, 'garage, box 7', names.slice(i, i + 40));
  await saveAt(w, 'garage', ['box 7']);
  await saveAt(w, 'garage, box 17', ['hat']);
  assert.equal(countItems(w.db, home, SYSTEM), 452);
  assert.ok(catalog(w.db, home, SYSTEM, 400).length === 400, 'the model sees at most 400 lines, the app does not');

  w.brain.next = decision({ reply: 'Done.', actions: [{ type: 'move_place', place: 'garage, box 7', new_place: 'attic, box 7' }] });
  await w.send(A, 'box 7 is in the attic now');
  const rows = w.db.prepare('SELECT name, place FROM items').all();
  assert.equal(rows.filter((r) => r.place === 'attic, box 7').length, 450);
  assert.equal(rows.find((r) => r.name === 'box 7').place, 'attic', 'the box item');
  assert.equal(rows.find((r) => r.name === 'hat').place, 'garage, box 17', 'box 17 is not box 7');

  const undone = await w.send(A, 'undo');
  assert.equal(undone.parts[0].value, 'Undone: Moved box 7 (450 things) from garage to attic.');
  const after = w.db.prepare('SELECT name, place FROM items').all();
  assert.equal(after.filter((r) => r.place === 'garage, box 7').length, 450);
  assert.equal(after.find((r) => r.name === 'box 7').place, 'garage');
  await w.cleanup();
});

test('move_place works for any place, merges into a place that has items, and moves a box item only for a box', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  const home = memberOf(w).home_id;
  await saveAt(w, 'garage, top shelf', ['paint', 'brushes']);
  await saveAt(w, 'attic', ['trunk']);
  w.brain.next = decision({ reply: 'Done.', actions: [{ type: 'move_place', place: 'garage, top shelf', new_place: 'attic' }] });
  await w.send(A, 'everything on the garage top shelf is in the attic now');
  assert.equal(placeOf(w, 'paint'), 'attic');
  assert.equal(placeOf(w, 'brushes'), 'attic');
  assert.equal(placeOf(w, 'trunk'), 'attic', 'what was already there stays');
  assert.equal(places(w.db, home, SYSTEM).filter((p) => p.toLowerCase().includes('top shelf')).length, 0);
  const undone = await w.send(A, 'undo');
  assert.equal(undone.parts[0].value, 'Undone: Moved 2 things from garage, top shelf to attic.');
  assert.equal(placeOf(w, 'paint'), 'garage, top shelf');

  // an item named like the last part is moved along only when the new place ends in the same name
  await saveAt(w, 'garage', ['top shelf']);
  w.brain.next = decision({ reply: 'Done.', actions: [{ type: 'move_place', place: 'garage, top shelf', new_place: 'cellar' }] });
  await w.send(A, 'the top shelf stuff is in the cellar');
  assert.equal(placeOf(w, 'top shelf'), 'garage', 'no box name in the new place: the item stays');
  w.brain.next = decision({ reply: 'Done.', actions: [{ type: 'move_place', place: 'cellar', new_place: 'garage, top shelf' }] });
  await w.send(A, 'back on the top shelf');
  w.brain.next = decision({ reply: 'Done.', actions: [{ type: 'move_place', place: 'garage, top shelf', new_place: 'attic, top shelf' }] });
  await w.send(A, 'the top shelf is in the attic now');
  assert.equal(placeOf(w, 'top shelf'), 'attic', 'same last part: the item moves along');
  assert.equal(placeOf(w, 'paint'), 'attic, top shelf');
  await w.cleanup();
});

test('move_place: place spelling is compared loosely, other homes are never touched, an empty place is "not found" and changes nothing', async () => {
  const B = '+10000000002';
  const w = await makeWorld();
  await w.send(A, 'START');
  await w.send(B, 'START');
  await saveAt(w, '  Garage,   Christmas BOX ', ['lights']);
  w.brain.next = decision({ actions: [addAction('garage, Christmas box', ['their lights'])] });
  await w.send(B, 'their lights in the garage box');

  w.brain.next = decision({ reply: 'Done.', actions: [{ type: 'move_place', place: 'garage, christmas box', new_place: 'attic, Christmas box' }] });
  await w.send(A, 'the Christmas box is in the attic now');
  assert.equal(placeOf(w, 'lights'), 'attic, Christmas box');
  const theirHome = memberRowByChat(w.db, chatIdFor(B)).home_id;
  assert.equal(catalog(w.db, theirHome, SYSTEM)[0].place, 'garage, Christmas box', 'another home keeps its things');

  w.brain.next = decision({ reply: 'Moved everything.', actions: [{ type: 'move_place', place: 'cellar', new_place: 'attic' }] });
  const none = await w.send(A, 'the cellar is in the attic now');
  assert.match(none.parts[0].value, /couldn't find/i, 'the brain reply "Moved everything." is not sent');
  assert.equal(placeOf(w, 'lights'), 'attic, Christmas box');
  // the item itself, straight from core: nothing moved, nothing recorded for undo
  const direct = movePlace(w.db, { home: memberOf(w).home_id, member: memberOf(w).id, place: 'cellar', newPlace: 'attic' });
  assert.deepEqual(direct, { moved: 0, contents: 0, boxItems: 0, summary: '' });
  await w.cleanup();
});

test('taking one thing out of a box is an ordinary move and an ordinary undo', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  await saveAt(w, 'garage, Christmas box', ['star', 'stockings']);
  w.brain.next = decision({ actions: [{ type: 'move_item', item_id: idOf(w, 'star'), new_place: 'desk' }] });
  await w.send(A, "I took the star out of the box, it's on the desk");
  assert.equal(placeOf(w, 'star'), 'desk');
  assert.equal(placeOf(w, 'stockings'), 'garage, Christmas box');
  await w.send(A, 'undo');
  assert.equal(placeOf(w, 'star'), 'garage, Christmas box');
  await w.cleanup();
});

// ---- the cap on actions: a decision is never cut short ----

test('20 actions in one decision all run, 21 are refused whole: nothing moves and the brain reply is never sent', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  const names = Array.from({ length: 21 }, (_, n) => `thing ${String(n).padStart(2, '0')}`);
  await saveAt(w, 'garage, Christmas box', names);
  const ids = names.map((n) => idOf(w, n));
  const moveAll = (list) => list.map((id) => ({ type: 'move_item', item_id: id, new_place: 'attic, Christmas box' }));

  w.brain.next = decision({ reply: 'Moved all 21 things.', actions: moveAll(ids) });
  const refused = await w.send(A, 'The Christmas box is in the attic now');
  assert.doesNotMatch(refused.parts[0].value, /Moved all 21/, 'the reply must not claim what was not done');
  assert.match(refused.parts[0].value, /nothing was saved/i);
  for (const n of names) assert.equal(placeOf(w, n), 'garage, Christmas box', `${n} did not move`);

  w.brain.next = decision({ reply: 'Moved 20 things, 1 is left. Say it again to move the rest.', actions: moveAll(ids.slice(0, 20)) });
  const partial = await w.send(A, 'The Christmas box is in the attic now');
  assert.match(partial.parts[0].value, /1 is left/);
  assert.equal(names.filter((n) => placeOf(w, n) === 'attic, Christmas box').length, 20);
  assert.equal(placeOf(w, names[20]), 'garage, Christmas box');

  // saying it again: the brain sees which things are still in the garage box and moves the one that is left
  w.brain.next = decision({ reply: 'The last one is moved.', actions: moveAll(ids.slice(20)) });
  await w.send(A, 'The Christmas box is in the attic now');
  assert.equal(names.filter((n) => placeOf(w, n) === 'attic, Christmas box').length, 21);
  const seen = w.brain.calls.at(-1).catalog.filter((c) => c.place === 'garage, Christmas box');
  assert.equal(seen.length, 1, 'only the thing that is left still has the old place');
  await w.cleanup();
});

// ---- photos ----

test('photo of an open box with the box and its place in the caption: one add_items, the photo on every item, the reply names what was recognised', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  w.brain.next = decision({
    reply: 'I can see lights, a tree stand and 4 stockings. Saved in the garage, Christmas box. Tell me if I got something wrong.',
    actions: [addAction('garage, Christmas box', ['lights', 'tree stand', 'stockings'], { use_photo: true })],
  });
  const r = await w.send(A, 'Christmas box, garage', w.photo());
  const input = w.brain.calls.at(-1);
  assert.equal(input.text, 'Christmas box, garage');
  assert.ok(input.images, 'the photo went to the brain');
  assert.match(r.parts[0].value, /lights, a tree stand and 4 stockings/);
  const photoId = w.db.prepare('SELECT id FROM photos').get().id;
  for (const n of ['lights', 'tree stand', 'stockings']) {
    assert.equal(placeOf(w, n), 'garage, Christmas box');
    assert.equal(itemRowsNamed(w.db, n)[0].photo_id, photoId, `${n} has the photo`);
  }
  await w.cleanup();
});

test('photo of an open box with no words: the items wait, and the answer "Christmas box, garage" puts them in "garage, Christmas box" with the photo', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  w.brain.next = decision({
    reply: 'I can see lights and a tree stand. Where is this box?',
    actions: [{ type: 'need_place', items: [{ name: 'lights' }, { name: 'tree stand' }] }],
  });
  await w.send(A, '', w.photo());
  assert.equal(countItems(w.db, memberOf(w).home_id, SYSTEM), 0, 'nothing is saved before the place is known');
  const photoId = w.db.prepare('SELECT id FROM photos').get().id;

  w.brain.next = decision({
    reply: 'Saved: lights and a tree stand in the garage, Christmas box.',
    actions: [addAction('garage, Christmas box', ['lights', 'tree stand'], { use_photo: true })],
  });
  await w.send(A, 'Christmas box, garage');
  const pending = w.brain.calls.at(-1).pending;
  assert.equal(pending.kind, 'need_place');
  assert.deepEqual(pending.payload.items.map((i) => i.name), ['lights', 'tree stand']);
  assert.equal(pending.payload.photoId, photoId, 'the brain is told the items came from a photo');
  for (const n of ['lights', 'tree stand']) {
    assert.equal(placeOf(w, n), 'garage, Christmas box');
    assert.equal(itemRowsNamed(w.db, n)[0].photo_id, photoId);
  }
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM pending').get().n, 0, 'the question is closed');
  await w.cleanup();
});

test('a new photo of a box that already has things: the brain sees what is in it, only the new things are added, nothing is removed', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  const home = memberOf(w).home_id;
  await saveAt(w, 'garage, Christmas box', ['lights', 'tree stand']);

  w.brain.next = decision({
    reply: 'I can see lights, a tree stand and a star. The star is new, I added it.',
    actions: [addAction('garage, Christmas box', ['star'], { use_photo: true })],
  });
  await w.send(A, 'Christmas box', w.photo());
  const seen = w.brain.calls.at(-1).catalog.filter((c) => c.place === 'garage, Christmas box').map((c) => c.name).sort();
  assert.deepEqual(seen, ['lights', 'tree stand'], 'the brain can compare the photo with what is already in the box');
  assert.ok(w.brain.calls.at(-1).places.includes('garage, Christmas box'));
  assert.equal(countItems(w.db, home, SYSTEM), 3);
  assert.equal(placeOf(w, 'star'), 'garage, Christmas box');
  assert.equal(itemRowsNamed(w.db, 'lights')[0].photo_id, null, 'the old things do not take the new photo');

  // a photo that shows nothing new: no change at all, and nothing is said to be removed
  const photoRows = w.db.prepare('SELECT COUNT(*) AS n FROM photos').get().n;
  w.brain.next = decision({ reply: 'Everything I can see is in the box already.', actions: [{ type: 'none' }] });
  await w.send(A, 'Christmas box', w.photo());
  assert.equal(countItems(w.db, home, SYSTEM), 3);
  for (const n of ['lights', 'tree stand', 'star']) {
    assert.ok(!historyFor(w.db, idOf(w, n), SYSTEM).some((h) => h.action === 'delete' || h.action === 'move'), `${n} is untouched`);
  }
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM photos').get().n, photoRows, 'a photo that shows nothing new is attached to nothing, so it is not kept');
  await w.cleanup();
});

test('photo of a closed box with its name and place: the box itself is saved with the photo and nothing is guessed to be inside', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  const home = memberOf(w).home_id;
  w.brain.next = decision({
    reply: 'Saved: the Christmas box is in the garage. Send a photo with the lid open and I will list what is inside.',
    actions: [addAction('garage', ['Christmas box'], { use_photo: true })],
  });
  const r = await w.send(A, 'Christmas box, garage', w.photo());
  assert.equal(countItems(w.db, home, SYSTEM), 1);
  const photoId = w.db.prepare('SELECT id FROM photos').get().id;
  assert.equal(placeOf(w, 'Christmas box'), 'garage');
  assert.equal(itemRowsNamed(w.db, 'Christmas box')[0].photo_id, photoId);
  assert.match(r.parts[0].value, /lid open/);

  // the box is saved as an item: a later "put the star in the Christmas box" can build "garage, Christmas box" from it
  w.brain.next = decision({ actions: [addAction('garage, Christmas box', ['star'])] });
  await w.send(A, 'I put the star in the Christmas box');
  const names = w.brain.calls.at(-1).catalog.map((c) => `${c.name} @ ${c.place}`);
  assert.deepEqual(names, ['Christmas box @ garage']);
  assert.equal(placeOf(w, 'star'), 'garage, Christmas box');
  await w.cleanup();
});

test('photo of an open box with a printed label and no words: saved at "Box 7" alone, then "in the garage" moves the whole box to "garage, Box 7" in one undo step', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  const home = memberOf(w).home_id;
  w.brain.next = decision({
    reply: 'I can see a red ball, a yellow ball and a green ball in Box 7. Where is Box 7?',
    actions: [addAction('Box 7', ['red ball', 'yellow ball', 'green ball'], { use_photo: true })],
  });
  await w.send(A, '', w.photo());
  assert.equal(countItems(w.db, home, SYSTEM), 3, 'the label is the box name, so nothing waits for a place');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM pending').get().n, 0, 'no need_place question is open');
  const photoId = w.db.prepare('SELECT id FROM photos').get().id;
  for (const n of ['red ball', 'yellow ball', 'green ball']) {
    assert.equal(placeOf(w, n), 'Box 7');
    assert.equal(itemRowsNamed(w.db, n)[0].photo_id, photoId);
  }
  assert.deepEqual(places(w.db, home, SYSTEM), ['Box 7']);

  // the next message gives only a location: the brain sees "Box 7" as a known place and what was saved last
  w.brain.next = decision({
    reply: 'Done: Box 7 and everything in it is in the garage.',
    actions: [{ type: 'move_place', place: 'Box 7', new_place: 'garage, Box 7' }],
  });
  const r = await w.send(A, 'in the garage');
  const seen = w.brain.calls.at(-1);
  assert.ok(seen.places.includes('Box 7'));
  assert.match(seen.lastAction.summary, /^Saved red ball, yellow ball, green ball in Box 7$/);
  assert.match(r.parts[0].value, /garage/);
  for (const n of ['red ball', 'yellow ball', 'green ball']) assert.equal(placeOf(w, n), 'garage, Box 7');
  assert.deepEqual(places(w.db, home, SYSTEM), ['garage, Box 7']);

  const undone = await w.send(A, 'undo');
  assert.match(undone.parts[0].value, /^Undone: Moved 3 things from Box 7 to garage, Box 7\.$/);
  for (const n of ['red ball', 'yellow ball', 'green ball']) assert.equal(placeOf(w, n), 'Box 7');
  await w.cleanup();
});
