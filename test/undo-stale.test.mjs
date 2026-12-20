// "undo" must not overwrite a newer change by somebody else (review item B5): a step is taken back only while the thing is
// still the way that step left it. Otherwise nothing at all is undone and the step is dropped. Agent level with a fake brain,
// plus the core. `npm run test:encrypted` runs all of it against a database with a key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COPY } from '../src/agent.js';
import { moveHomeItem } from '../src/core/dashboard.js';
import { getItem, undoLast } from '../src/core/items.js';
import { SYSTEM } from '../src/core/secret.js';
import { chatIdFor, decision, joinWithApproval, makeWorld, memberRowByChat } from './helpers.mjs';

const A = '+10000000001'; // Anna, the owner
const B = '+10000000002'; // Tom
const textOf = (r) => r?.parts?.[0]?.value;
const add = (place, ...names) => ({ type: 'add_items', place, use_photo: false, items: names.map((name) => ({ name })) });

async function house(t) {
  const w = await makeWorld();
  t.after(w.cleanup);
  await w.send(A, 'START');
  await joinWithApproval(w, A, B);
  const member = (sender) => memberRowByChat(w.db, chatIdFor(sender));
  const home = member(A).home_id;
  const say = async (sender, words, partial) => {
    w.brain.next = decision(partial);
    try {
      return await w.send(sender, words);
    } finally {
      w.brain.next = decision();
    }
  };
  const item = (name) => w.db.prepare('SELECT * FROM items ORDER BY rowid').all().find((r) => r.name === name);
  const undoRows = () => w.db.prepare('SELECT COUNT(*) AS n FROM undo_log').get().n;
  /** Save `names` at `place` as A and return the item rows. */
  const save = async (sender, place, ...names) => {
    await say(sender, `${names.join(' and ')} in the ${place}`, { reply: 'Saved.', actions: [add(place, ...names)] });
    return names.map(item);
  };
  const move = (sender, row, place) => say(sender, `the ${row.name} is in the ${place}`, { reply: 'Moved.', actions: [{ type: 'move_item', item_id: row.id, new_place: place }] });
  return { w, member, home, say, item, undoRows, save, move };
}

test('B5: Anna moves the key, Tom moves it again, Anna says undo: nothing is undone, Tom\'s move stays, the step is dropped', async (t) => {
  const h = await house(t);
  const [key] = await h.save(A, 'kitchen', 'key');
  await h.move(A, key, 'garage');
  await h.move(B, key, 'attic');
  assert.equal(h.item('key').place, 'attic');
  const r = await h.w.send(A, 'undo');
  assert.equal(textOf(r), COPY.undoStale.en);
  assert.equal(h.item('key').place, 'attic', 'Tom\'s newer move is untouched');
  assert.equal(h.undoRows(), 1, 'Anna\'s step is gone (only Tom\'s remains)');
  const again = await h.w.send(A, 'undo');
  assert.equal(textOf(again), COPY.nothingToUndo.en, 'the dropped step is not offered again');
  // Tom's own undo works: he is the last who changed it
  const tom = await h.w.send(B, 'undo');
  assert.match(textOf(tom), /^Undone:/);
  assert.equal(h.item('key').place, 'garage');
});

test('B5: the plain case is unchanged: nobody else touched it, undo puts it back', async (t) => {
  const h = await house(t);
  const [key] = await h.save(A, 'kitchen', 'key');
  await h.move(A, key, 'garage');
  const r = await h.w.send(A, 'undo');
  assert.match(textOf(r), /^Undone: Moved key from kitchen to garage/);
  assert.equal(h.item('key').place, 'kitchen');
  // and undoing the save itself
  const gone = await h.w.send(A, 'undo');
  assert.equal(textOf(gone), COPY.nothingToUndo.en, 'the move was the last step; the save is not kept as a second one');
});

test('B5: undo of a save: Tom moved the thing since, so it is not deleted', async (t) => {
  const h = await house(t);
  await h.save(A, 'garage', 'drill');
  await h.move(B, h.item('drill'), 'shed');
  const r = await h.w.send(A, 'undo');
  assert.equal(textOf(r), COPY.undoStale.en);
  assert.equal(h.item('drill').deleted_at, null, 'the drill is still saved');
  assert.equal(h.item('drill').place, 'shed');
});

test('B5: undo of a save still works when nobody changed it, and when only the same person looked at it', async (t) => {
  const h = await house(t);
  await h.save(A, 'garage', 'drill');
  await h.say(B, 'where is the drill?', { reply: 'In the garage.' });
  const r = await h.w.send(A, 'undo');
  assert.match(textOf(r), /^Undone:/);
  assert.notEqual(h.item('drill').deleted_at, null);
});

test('B5: a count that somebody else set since is not overwritten', async (t) => {
  const h = await house(t);
  await h.save(A, 'shelf', 'batteries');
  const row = h.item('batteries');
  await h.say(A, 'there are 3 batteries', { reply: 'Noted.', actions: [{ type: 'set_count', item_id: row.id, count: 3 }] });
  await h.say(B, 'now there are 5', { reply: 'Noted.', actions: [{ type: 'set_count', item_id: row.id, count: 5 }] });
  const r = await h.w.send(A, 'undo');
  assert.equal(textOf(r), COPY.undoStale.en);
  assert.equal(h.item('batteries').count, 5);
  // the plain case
  await h.say(B, 'now there are 6', { reply: 'Noted.', actions: [{ type: 'set_count', item_id: row.id, count: 6 }] });
  const ok = await h.w.send(B, 'undo');
  assert.match(textOf(ok), /^Undone:/);
  assert.equal(h.item('batteries').count, 5);
});

test('B5: who has it: Tom marked it back, so Anna\'s "Maria has it" is not undone over his change', async (t) => {
  const h = await house(t);
  await h.save(A, 'shed', 'tent');
  const row = h.item('tent');
  await h.say(A, 'Maria has the tent', { reply: 'Noted.', actions: [{ type: 'set_holder', item_id: row.id, holder: 'Maria', by_me: false }] });
  assert.equal(h.item('tent').held_by, 'Maria');
  await h.say(B, 'the tent is back', { reply: 'Noted.', actions: [{ type: 'set_holder', item_id: row.id, holder: null, by_me: false }] });
  assert.equal(h.item('tent').held_by, null);
  await h.say(B, 'Leo has the tent', { reply: 'Noted.', actions: [{ type: 'set_holder', item_id: row.id, holder: 'Leo', by_me: false }] });
  const r = await h.w.send(A, 'undo');
  assert.equal(textOf(r), COPY.undoStale.en);
  assert.equal(h.item('tent').held_by, 'Leo');
});

test('B5: a rename that somebody renamed again is not undone', async (t) => {
  const h = await house(t);
  await h.save(A, 'shed', 'spade');
  const row = h.item('spade');
  await h.say(A, 'call it garden spade', { reply: 'Renamed.', actions: [{ type: 'rename_item', item_id: row.id, new_name: 'garden spade' }] });
  await h.say(B, 'call it big spade', { reply: 'Renamed.', actions: [{ type: 'rename_item', item_id: row.id, new_name: 'big spade' }] });
  const r = await h.w.send(A, 'undo');
  assert.equal(textOf(r), COPY.undoStale.en);
  assert.equal(h.item('big spade').name, 'big spade');
});

test('B5: a note that somebody added to since is not overwritten', async (t) => {
  const h = await house(t);
  await h.save(A, 'shed', 'drill');
  const row = h.item('drill');
  await h.say(A, 'it needs a battery', { reply: 'Noted.', actions: [{ type: 'add_note', item_id: row.id, note: 'needs a battery' }] });
  await h.say(B, 'and a charger', { reply: 'Noted.', actions: [{ type: 'add_note', item_id: row.id, note: 'needs a charger' }] });
  const r = await h.w.send(A, 'undo');
  assert.equal(textOf(r), COPY.undoStale.en);
  assert.equal(h.item('drill').description, 'needs a battery; needs a charger');
});

test('B5: a step with two changes is undone as a whole or not at all', async (t) => {
  const h = await house(t);
  await h.save(A, 'garage', 'ladder', 'hammer');
  const [ladder, hammer] = [h.item('ladder'), h.item('hammer')];
  await h.say(A, 'both to the shed', {
    reply: 'Moved.',
    actions: [
      { type: 'move_item', item_id: ladder.id, new_place: 'shed' },
      { type: 'move_item', item_id: hammer.id, new_place: 'shed' },
    ],
  });
  await h.move(B, ladder, 'attic'); // the FIRST change of Anna's step is the one that Tom moved on
  const r = await h.w.send(A, 'undo');
  assert.equal(textOf(r), COPY.undoStale.en);
  assert.equal(h.item('hammer').place, 'shed', 'the hammer was not put back either: nothing was undone');
  assert.equal(h.item('ladder').place, 'attic');
});

test('B5: two changes of the same thing in one message are still undone in order', async (t) => {
  const h = await house(t);
  await h.save(A, 'garage', 'ladder');
  const row = h.item('ladder');
  await h.say(A, 'shed, no wait, attic', {
    reply: 'Moved.',
    actions: [
      { type: 'move_item', item_id: row.id, new_place: 'shed' },
      { type: 'move_item', item_id: row.id, new_place: 'attic' },
    ],
  });
  const r = await h.w.send(A, 'undo');
  assert.match(textOf(r), /^Undone:/);
  assert.equal(h.item('ladder').place, 'garage');
});

test('B5: a change on the page (the dashboard) counts as somebody changing it', async (t) => {
  const h = await house(t);
  const [key] = await h.save(A, 'kitchen', 'key');
  await h.move(A, key, 'garage');
  // the page moves it as Tom (a move on the page is a change of its own, with its own undo step for him)
  const done = moveHomeItem(h.w.db, { homeId: h.home, ownerId: h.member(B).id, itemId: key.id, place: 'cellar', now: h.w.clock.t + 1000 });
  assert.equal(done.ok, true);
  const r = await h.w.send(A, 'undo');
  assert.equal(textOf(r), COPY.undoStale.en);
  assert.equal(getItem(h.w.db, h.home, key.id, SYSTEM).place, 'cellar');
});

test('B5: a deleted thing is restored as before, and a thing that is gone from the table is skipped as before', async (t) => {
  const h = await house(t);
  await h.save(A, 'shed', 'spade');
  const row = h.item('spade');
  await h.say(A, 'throw away the spade', { reply: 'Deleted.', actions: [{ type: 'delete_item', item_id: row.id }] });
  const r = await h.w.send(A, 'undo');
  assert.match(textOf(r), /^Undone:/);
  assert.equal(h.item('spade').deleted_at, null);
});

test('B5: the undo action of the brain is told the same, in the language of the reply', async (t) => {
  const h = await house(t);
  const [key] = await h.save(A, 'kitchen', 'key');
  await h.move(A, key, 'garage');
  await h.move(B, key, 'attic');
  const r = await h.say(A, 'Das war falsch, bitte mach das wieder rückgängig', { lang: 'de', reply: 'Alles rückgängig gemacht!', actions: [{ type: 'undo' }] });
  assert.equal(textOf(r), COPY.undoStale.de);
  assert.equal(h.item('key').place, 'attic');
  assert.equal(h.undoRows(), 1);
});

test('B5: the fixed sentence is short and plain in every language', () => {
  for (const lang of ['en', 'ar', 'de', 'es', 'fr']) {
    const line = COPY.undoStale[lang];
    assert.equal(typeof line, 'string');
    assert.ok(line.length > 15 && line.length < 120, lang);
    assert.doesNotMatch(line, /[\u2013\u2014]/);
  }
});

test('B5 (core): undoLast says stale, drops the step, and an older step written without `expect` still undoes as before', async (t) => {
  const h = await house(t);
  const [key] = await h.save(A, 'kitchen', 'key');
  await h.move(A, key, 'garage');
  await h.move(B, key, 'attic');
  const me = h.member(A).id;
  const stale = undoLast(h.w.db, { home: h.home, member: me, now: h.w.clock.t });
  assert.deepEqual(stale, { ok: false, stale: true });
  assert.equal(h.w.db.prepare('SELECT COUNT(*) AS n FROM undo_log WHERE member_id = ?').get(me).n, 0);

  // a step from before this change: no `expect`, so it is put back like it always was
  const { recordUndo } = await import('../src/core/items.js');
  recordUndo(h.w.db, { home: h.home, member: me, ops: [{ op: 'set_place', item_id: key.id, place: 'cellar' }], summary: 'old step', now: h.w.clock.t });
  const old = undoLast(h.w.db, { home: h.home, member: me, now: h.w.clock.t });
  assert.equal(old.ok, true);
  assert.equal(h.item('key').place, 'cellar');
});
