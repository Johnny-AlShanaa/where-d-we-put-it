// Item tracking: who has a thing right now (held_by, held_since), how many there are (count), and "I can't find it"
// (trace_item). The brain is a fake, so these tests check what the app does with the decisions the prompt asks for,
// not what the model decides (scripts/brain-eval.mjs checks that against the real model). Covered: the core
// functions, undo as one step, old rows and old files without the new columns, the encrypted column, two homes that
// must not see each other, the fixed "can't find it" answer in several languages, the dashboard snapshot and the
// PDF list. No network, no real data: every name here is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { COPY, handleInbound } from '../src/agent.js';
import { createBrain, validateDecision } from '../src/brain.js';
import { adminStats } from '../src/core/admin.js';
import { homeSnapshot } from '../src/core/dashboard.js';
import { createHomeFor, joinHome, memberName, setMemberName } from '../src/core/homes.js';
import {
  addItems,
  catalog,
  cleanCount,
  cleanHolder,
  countItems,
  forgetAll,
  getItem,
  getPending,
  historyFor,
  itemTrail,
  listForExport,
  moveItem,
  movePlace,
  MAX_COUNT,
  MAX_HOLDER_CHARS,
  setCount,
  setHolder,
  undoLast,
} from '../src/core/items.js';
import { buildListHtml, collectHomeList } from '../src/home-list.js';
import { shortDate, SUPPORTED_LANGS } from '../src/lang.js';
import { openDb } from '../src/store.js';
import { chatIdFor, decision, fakeMedia, joinWithApproval, makeWorld, memberRowByChat } from './helpers.mjs';
import { findInFiles, KEY_A, tempDir } from './protect-helpers.mjs';

import { SYSTEM } from '../src/core/secret.js';
const A = '+10000000001';
const B = '+10000000002';
const D = '+10000000004';
const DAY = 86_400_000;
const T0 = Date.UTC(2026, 10, 20, 10); // 20 Nov 2026
const T1 = Date.UTC(2026, 11, 3, 10); // 3 Dec 2026
const T2 = Date.UTC(2026, 11, 10, 10); // 10 Dec 2026

const NEEDLE = 'Zorbaluna Quimby'; // a holder nobody could guess, so a raw scan of the files can look for it

// ---- core world: two homes in one database, no agent ----

function coreWorld() {
  const db = openDb(':memory:');
  const a = createHomeFor(db, { senderHash: 'hash-a', chatId: 'chat-a', now: T0 });
  const b = createHomeFor(db, { senderHash: 'hash-b', chatId: 'chat-b', now: T0 });
  setMemberName(db, a.member.id, 'Sara');
  const ctx = { home: a.home.id, member: a.member.id };
  const add = (place, items, extra = {}) =>
    addItems(db, { ...ctx, place, items: items.map((i) => (typeof i === 'string' ? { name: i } : i)), now: T0, ...extra }).items;
  return { db, a, b, ctx, add };
}

const rawRow = (db, id) => db.prepare('SELECT * FROM items WHERE id = ?').get(id);
const catalogLine = (db, homeId, id) => catalog(db, homeId, SYSTEM).find((c) => c.id === id);

test('cleanCount and cleanHolder: a count is a whole number 0 to the limit, a holder is one short line', () => {
  for (const ok of [0, 1, 7, MAX_COUNT]) assert.equal(cleanCount(ok), ok);
  for (const bad of [-1, 1.5, '3', null, undefined, NaN, Infinity, MAX_COUNT + 1, {}, [2]]) assert.equal(cleanCount(bad), null, String(bad));
  assert.equal(cleanHolder('  Maria   Lopez '), 'Maria Lopez');
  assert.equal(cleanHolder(''), null);
  assert.equal(cleanHolder(null), null);
  assert.equal(cleanHolder('x'.repeat(200)).length, MAX_HOLDER_CHARS);
});

// ---- who has it ----

test('setHolder marks a thing as with someone since now, keeps its place, never deletes it, and writes no history row', () => {
  const w = coreWorld();
  const [drill] = w.add('basement shelf', ['Cordless drill']);
  const [other] = w.add('basement shelf', ['Spirit level']);
  const historyBefore = historyFor(w.db, drill.id, SYSTEM).length;

  const out = setHolder(w.db, { ...w.ctx, itemId: drill.id, holder: 'Maria', now: T1 });
  assert.equal(out.held_by, 'Maria');
  assert.equal(out.held_since, T1);
  assert.equal(out.place, 'basement shelf', 'the place is where it belongs, it stays');
  assert.equal(countItems(w.db, w.ctx.home, SYSTEM), 2, 'nothing is deleted');
  assert.equal(historyFor(w.db, drill.id, SYSTEM).length, historyBefore, 'the history only knows places (its action list is closed)');

  const line = catalogLine(w.db, w.ctx.home, drill.id);
  assert.equal(line.held_by, 'Maria');
  assert.equal(line.held_since, new Date(T1).toISOString());
  const untouched = catalogLine(w.db, w.ctx.home, other.id);
  assert.deepEqual(Object.keys(untouched), ['id', 'name', 'description', 'place', 'tags', 'seasonal', 'added_by_name', 'updated_at'], 'a thing nobody has and nobody counts keeps exactly the old shape');
});

test('setHolder: the same person again (any letter case) changes nothing and keeps the date, and makes no undo step', () => {
  const w = coreWorld();
  const [tent] = w.add('attic', ['Camping tent']);
  setHolder(w.db, { ...w.ctx, itemId: tent.id, holder: 'Tom', now: T1 });
  const undoRows = () => w.db.prepare('SELECT COUNT(*) AS n FROM undo_log').get().n;
  const before = undoRows();
  const again = setHolder(w.db, { ...w.ctx, itemId: tent.id, holder: '  tom ', now: T2 });
  assert.equal(again.held_by, 'Tom', 'the first spelling stays');
  assert.equal(again.held_since, T1, 'the date of the first time stays');
  assert.equal(undoRows(), before);

  const other = setHolder(w.db, { ...w.ctx, itemId: tent.id, holder: 'Omar', now: T2 });
  assert.equal(other.held_by, 'Omar');
  assert.equal(other.held_since, T2, 'a new person is a new date');
});

test('setHolder with no holder says it is back: the mark goes, the place stays, and undo puts the person and the first date back', () => {
  const w = coreWorld();
  const [tent] = w.add('attic', ['Camping tent']);
  setHolder(w.db, { ...w.ctx, itemId: tent.id, holder: 'Tom', now: T1 });
  const back = setHolder(w.db, { ...w.ctx, itemId: tent.id, holder: null, now: T2 });
  assert.equal(back.held_by ?? null, null);
  assert.equal(back.held_since ?? null, null);
  assert.equal(back.place, 'attic');
  assert.deepEqual(Object.keys(catalogLine(w.db, w.ctx.home, tent.id)).includes('held_by'), false);

  const undone = undoLast(w.db, { ...w.ctx, now: T2 });
  assert.deepEqual(undone, { ok: true, summary: 'Marked Camping tent as back at attic', names: 'Camping tent' });
  const row = getItem(w.db, w.ctx.home, tent.id, SYSTEM);
  assert.equal(row.held_by, 'Tom');
  assert.equal(row.held_since, T1, 'it is with Tom since the day he took it, not since the undo');
});

test('setHolder: an unknown id, an id of another home and a thing that is not saved any more all return null and change nothing', () => {
  const w = coreWorld();
  const [mine] = w.add('attic', ['Camping tent']);
  const [theirs] = addItems(w.db, { home: w.b.home.id, member: w.b.member.id, place: 'hall', items: [{ name: 'Umbrella' }], now: T0 }).items;
  assert.equal(setHolder(w.db, { ...w.ctx, itemId: 'nope', holder: 'Tom', now: T1 }), null);
  assert.equal(setHolder(w.db, { ...w.ctx, itemId: theirs.id, holder: 'Tom', now: T1 }), null, 'the other home is out of reach');
  assert.equal(rawRow(w.db, theirs.id).held_by, null);
  assert.equal(setCount(w.db, { ...w.ctx, itemId: theirs.id, count: 3, now: T1 }), null);
  assert.equal(rawRow(w.db, theirs.id).count, null);
  assert.equal(itemTrail(w.db, w.ctx.home, theirs.id, SYSTEM), null);
  assert.equal(itemTrail(w.db, w.b.home.id, mine.id, SYSTEM), null);
  assert.equal(catalog(w.db, w.b.home.id, SYSTEM).some((c) => 'held_by' in c), false);
});

test('the mark follows a member who gives a name later: "Member 2" becomes the name, others and other homes stay', () => {
  const { db, a, b, ctx, add } = coreWorld();
  const tom = createHomeFor(db, { senderHash: 'hash-t', chatId: 'chat-t', now: T0 }).member;
  assert.equal(joinHome(db, tom.id, a.home.invite_code, { now: T0 }).ok, true);
  const label = memberName(db, tom.id);
  assert.equal(label, 'Member 2');
  const [drill, tent] = add('garage', ['drill', 'tent']);
  setHolder(db, { ...ctx, itemId: drill.id, holder: label, now: T1 });
  setHolder(db, { ...ctx, itemId: tent.id, holder: 'Grandma', now: T1 });
  const [saw] = addItems(db, { home: b.home.id, member: b.member.id, place: 'shed', items: [{ name: 'saw' }], now: T0 }).items;
  setHolder(db, { home: b.home.id, member: b.member.id, itemId: saw.id, holder: 'Member 2', now: T1 });
  assert.equal(setMemberName(db, tom.id, 'Tom').ok, true);
  assert.equal(getItem(db, a.home.id, drill.id, SYSTEM).held_by, 'Tom');
  assert.equal(getItem(db, a.home.id, drill.id, SYSTEM).held_since, T1, 'the date stays');
  assert.equal(getItem(db, a.home.id, tent.id, SYSTEM).held_by, 'Grandma');
  assert.equal(getItem(db, b.home.id, saw.id, SYSTEM).held_by, 'Member 2', 'the other home is not touched');
  assert.equal(setMemberName(db, 'nobody', 'Tom').reason, 'unknown_member');
});

test('a held thing that is moved to a place is back: the mark goes with the move, in one undo step that restores both', () => {
  const w = coreWorld();
  const [tent] = w.add('garage', ['Camping tent']);
  setHolder(w.db, { ...w.ctx, itemId: tent.id, holder: 'Tom', now: T1 });

  const moved = moveItem(w.db, { ...w.ctx, itemId: tent.id, newPlace: 'attic', now: T2 });
  assert.equal(moved.place, 'attic');
  assert.equal(moved.held_by ?? null, null, 'putting it somewhere is how it comes back');
  assert.equal(moved.held_since ?? null, null);

  assert.equal(undoLast(w.db, { ...w.ctx, now: T2 }).ok, true);
  const row = getItem(w.db, w.ctx.home, tent.id, SYSTEM);
  assert.equal(row.place, 'garage');
  assert.equal(row.held_by, 'Tom');
  assert.equal(row.held_since, T1);
  assert.equal(undoLast(w.db, { ...w.ctx, now: T2 }).ok, false, 'the move and the mark were one step, nothing is left to undo');
});

test('moving a thing that nobody has does not add anything to the undo step', () => {
  const w = coreWorld();
  const [lamp] = w.add('garage', ['Lamp']);
  moveItem(w.db, { ...w.ctx, itemId: lamp.id, newPlace: 'attic', now: T1 });
  const ops = JSON.parse(w.db.prepare('SELECT inverse FROM undo_log').get().inverse);
  assert.deepEqual(ops.map((o) => o.op), ['set_place']);
});

test('movePlace moves a whole box and leaves the marks alone: a thing in the box that is held is still with its holder, and undo changes only the places', () => {
  const w = coreWorld();
  const [lights, stand] = w.add('garage, Christmas box', ['Christmas lights', 'Tree stand']);
  setHolder(w.db, { ...w.ctx, itemId: lights.id, holder: 'Tom', now: T1 });

  const result = movePlace(w.db, { ...w.ctx, place: 'garage, Christmas box', newPlace: 'attic, Christmas box', now: T2 });
  assert.equal(result.moved, 2);
  for (const id of [lights.id, stand.id]) assert.equal(getItem(w.db, w.ctx.home, id, SYSTEM).place, 'attic, Christmas box');
  const held = getItem(w.db, w.ctx.home, lights.id, SYSTEM);
  assert.equal(held.held_by, 'Tom', 'the box moved, nobody picked the lights up from it');
  assert.equal(held.held_since, T1);
  assert.equal(getItem(w.db, w.ctx.home, stand.id, SYSTEM).held_by ?? null, null);

  assert.equal(undoLast(w.db, { ...w.ctx, now: T2 }).ok, true);
  assert.equal(getItem(w.db, w.ctx.home, lights.id, SYSTEM).place, 'garage, Christmas box');
  assert.equal(getItem(w.db, w.ctx.home, lights.id, SYSTEM).held_by, 'Tom');
});

// ---- how many ----

test('setCount: a number from 0, zero keeps the thing with its place, a wrong number changes nothing, undo goes back to "not counted"', () => {
  const w = coreWorld();
  const [bat] = w.add('kitchen drawer', ['AA batteries']);
  assert.equal(rawRow(w.db, bat.id).count, null, 'a thing starts without a count, which is not the same as zero');

  assert.equal(setCount(w.db, { ...w.ctx, itemId: bat.id, count: 6, now: T1 }).count, 6);
  assert.equal(catalogLine(w.db, w.ctx.home, bat.id).count, 6);

  const none = setCount(w.db, { ...w.ctx, itemId: bat.id, count: 0, now: T2 });
  assert.equal(none.count, 0);
  assert.equal(none.place, 'kitchen drawer');
  assert.equal(countItems(w.db, w.ctx.home, SYSTEM), 1, 'none left is not deleted');
  assert.equal(catalogLine(w.db, w.ctx.home, bat.id).count, 0, 'zero is shown, not hidden');

  for (const bad of [-1, 2.5, '4', null, undefined, MAX_COUNT + 1]) {
    assert.equal(setCount(w.db, { ...w.ctx, itemId: bat.id, count: bad, now: T2 }), null, String(bad));
  }
  assert.equal(rawRow(w.db, bat.id).count, 0);

  assert.equal(undoLast(w.db, { ...w.ctx, now: T2 }).summary, 'Set AA batteries to 0');
  assert.equal(getItem(w.db, w.ctx.home, bat.id, SYSTEM).count, 6);
  assert.equal(undoLast(w.db, { ...w.ctx, now: T2 }).ok, false, 'one step at a time: undo keeps only the last action');

  // from "not counted": undo returns to not counted, not to zero
  const [tape] = w.add('office', ['Tape']);
  setCount(w.db, { ...w.ctx, itemId: tape.id, count: 2, now: T2 });
  undoLast(w.db, { ...w.ctx, now: T2 });
  assert.equal(rawRow(w.db, tape.id).count, null);
  assert.equal('count' in catalogLine(w.db, w.ctx.home, tape.id), false);
});

test('setCount with the number it already has changes nothing and makes no undo step', () => {
  const w = coreWorld();
  const [bat] = w.add('drawer', [{ name: 'Batteries', count: 4 }]);
  const before = w.db.prepare('SELECT COUNT(*) AS n FROM undo_log').get().n;
  assert.equal(setCount(w.db, { ...w.ctx, itemId: bat.id, count: 4, now: T1 }).count, 4);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM undo_log').get().n, before);
});

test('addItems keeps a count given with the thing (zero too) and drops one that is not a whole number', () => {
  const w = coreWorld();
  const items = w.add('shelf', [
    { name: 'Light bulbs', count: 4 },
    { name: 'Empty jar', count: 0 },
    { name: 'Half', count: 1.5 },
    { name: 'Negative', count: -2 },
    { name: 'Text', count: '3' },
    { name: 'Plain' },
  ]);
  assert.deepEqual(items.map((i) => i.count ?? null), [4, 0, null, null, null, null]);
  const lines = Object.fromEntries(catalog(w.db, w.ctx.home, SYSTEM).map((c) => [c.name, c]));
  assert.equal(lines['Light bulbs'].count, 4);
  assert.equal(lines['Empty jar'].count, 0);
  assert.equal('count' in lines.Plain, false);
});

// ---- what the history knows ----

test('itemTrail: who put it where it is and when, where it was before, who has it; nothing the rows do not show', () => {
  const w = coreWorld();
  const [drill] = w.add('basement shelf', ['Cordless drill']);
  let trail = itemTrail(w.db, w.ctx.home, drill.id, SYSTEM);
  assert.deepEqual(trail.last, { action: 'add', by: 'Sara', by_member: w.a.member.id, at: T0, from: null });

  moveItem(w.db, { ...w.ctx, itemId: drill.id, newPlace: 'garage', now: T1 });
  trail = itemTrail(w.db, w.ctx.home, drill.id, SYSTEM);
  assert.deepEqual(trail.last, { action: 'move', by: 'Sara', by_member: w.a.member.id, at: T1, from: 'basement shelf' });

  setHolder(w.db, { ...w.ctx, itemId: drill.id, holder: 'Maria', now: T2 });
  trail = itemTrail(w.db, w.ctx.home, drill.id, SYSTEM);
  assert.equal(trail.item.held_by, 'Maria');
  assert.equal(trail.last.at, T1, 'a mark is not a move: the last time the place was set is still the move');

  // a last row that does not end at the current place is not used (the file was edited by hand): no half story
  w.db.prepare("UPDATE item_history SET to_place = 'somewhere else' WHERE item_id = ? AND action = 'move'").run(drill.id);
  assert.equal(itemTrail(w.db, w.ctx.home, drill.id, SYSTEM).last, null);
  w.db.prepare('DELETE FROM item_history WHERE item_id = ?').run(drill.id);
  assert.equal(itemTrail(w.db, w.ctx.home, drill.id, SYSTEM).last, null, 'an old item with no history rows: no invented story');
});

// ---- two homes ----

test('two homes never see each other: catalog, snapshot, export, trail and the marks stay in their own home', () => {
  const w = coreWorld();
  const [mine] = w.add('garage', ['Cordless drill']);
  const [theirs] = addItems(w.db, { home: w.b.home.id, member: w.b.member.id, place: 'cellar', items: [{ name: 'Cordless drill', count: 9 }], now: T0 }).items;
  setHolder(w.db, { ...w.ctx, itemId: mine.id, holder: 'Maria', now: T1 });
  setHolder(w.db, { home: w.b.home.id, member: w.b.member.id, itemId: theirs.id, holder: NEEDLE, now: T1 });

  const mineCatalog = JSON.stringify(catalog(w.db, w.a.home.id, SYSTEM));
  const theirCatalog = JSON.stringify(catalog(w.db, w.b.home.id, SYSTEM));
  assert.ok(!mineCatalog.includes(NEEDLE) && !mineCatalog.includes('"count"'));
  assert.ok(!theirCatalog.includes('Maria'));
  const snap = (home, member) => JSON.stringify(homeSnapshot(w.db, { homeId: home.home.id, memberId: home.member.id, now: T2 }).items);
  assert.ok(!snap(w.a).includes(NEEDLE));
  assert.ok(!snap(w.b).includes('Maria'));
  assert.ok(!JSON.stringify(listForExport(w.db, w.a.home.id)).includes(NEEDLE));
  assert.equal(itemTrail(w.db, w.a.home.id, theirs.id, SYSTEM), null);
});

// ---- the agent: who has it, back, how many ----

/** An agent world with the owner A named Sara, the way the other tests start. */
async function agentWorld(t) {
  const w = await makeWorld();
  t.after(() => w.cleanup());
  await w.send(A, 'START');
  const me = () => memberRowByChat(w.db, chatIdFor(A));
  setMemberName(w.db, me().id, 'Sara');
  const home = () => me().home_id;
  const idOf = (name, home_ = home()) => catalog(w.db, home_, SYSTEM).find((c) => c.name === name).id;
  const row = (name) => getItem(w.db, home(), idOf(name), SYSTEM);
  /** Save `items` (names or objects) at `place` with one message. */
  const save = async (place, items) => {
    w.brain.next = decision({ actions: [{ type: 'add_items', place, use_photo: false, items: items.map((i) => (typeof i === 'string' ? { name: i } : i)) }] });
    return w.send(A, `${place}: saved`);
  };
  const act = async (actions, text = 'message', sender = A, extra = {}) => {
    w.brain.next = decision({ actions, ...extra });
    return w.send(sender, text);
  };
  const undoRows = () => w.db.prepare('SELECT COUNT(*) AS n FROM undo_log').get().n;
  return { w, me, home, idOf, row, save, act, undoRows };
}

const replyText = (r) => r.parts[0].value;

test('"Maria has the drill": the thing keeps its place and is with Maria since now, nothing is deleted, one "undo" takes it back', async (t) => {
  const { w, home, idOf, row, save, act } = await agentWorld(t);
  await save('basement shelf', ['Cordless drill']);
  w.clock.t = T1;
  const r = await act([{ type: 'set_holder', item_id: idOf('Cordless drill'), holder: 'Maria', by_me: false }], 'Maria has the drill', A, { reply: 'Noted: Maria has the drill.' });
  // the brain's reply is used for a change, and a lend adds the one sentence about the reminder (test/reminders.test.mjs)
  assert.equal(replyText(r), "Noted: Maria has the drill.\n\nI'll ask you about it in 2 weeks.");
  const drill = row('Cordless drill');
  assert.equal(drill.held_by, 'Maria');
  assert.equal(drill.held_since, T1);
  assert.equal(drill.place, 'basement shelf');
  assert.equal(countItems(w.db, home(), SYSTEM), 1);

  const calls = w.brain.calls.length;
  const undone = await w.send(A, 'undo');
  assert.equal(w.brain.calls.length, calls, 'the bare word is run in code');
  assert.match(replyText(undone), /^Undone: Marked Cordless drill as with Maria\.$/);
  assert.equal(row('Cordless drill').held_by ?? null, null);
});

test('"I took the passports with me": by_me writes the name of the member, "Member 2" when he has none yet, and a member who joined later gets his own name', async (t) => {
  const { w, idOf, row, save, act } = await agentWorld(t);
  await save('desk', ['Passports']);
  await act([{ type: 'set_holder', item_id: idOf('Passports'), holder: null, by_me: true }], 'I took the passports with me');
  assert.equal(row('Passports').held_by, 'Sara');

  await joinWithApproval(w, A, B);
  const tom = memberRowByChat(w.db, chatIdFor(B));
  assert.equal(memberName(w.db, tom), 'Member 2', 'no name given yet: the same name the catalog shows as "added by"');
  await act([{ type: 'set_holder', item_id: idOf('Passports'), holder: null, by_me: true }], 'I have the passports now', B);
  assert.equal(row('Passports').held_by, 'Member 2');

  setMemberName(w.db, tom.id, 'Tom');
  await act([{ type: 'set_holder', item_id: idOf('Passports'), holder: 'ignored', by_me: true }], 'I have them again', B);
  assert.equal(row('Passports').held_by, 'Tom', 'by_me wins over any holder text');
});

test('"the drill is back": the mark goes and the place is as before; undo makes it held again with the first date', async (t) => {
  const { w, row, idOf, save, act } = await agentWorld(t);
  await save('basement shelf', ['Cordless drill']);
  w.clock.t = T1;
  await act([{ type: 'set_holder', item_id: idOf('Cordless drill'), holder: 'Maria', by_me: false }]);
  w.clock.t = T2;
  await act([{ type: 'set_holder', item_id: idOf('Cordless drill'), holder: null, by_me: false }], 'the drill is back');
  assert.equal(row('Cordless drill').held_by ?? null, null);
  assert.equal(row('Cordless drill').place, 'basement shelf');

  await w.send(A, 'undo');
  assert.equal(row('Cordless drill').held_by, 'Maria');
  assert.equal(row('Cordless drill').held_since, T1);
});

test('"back, I put it in the cellar": the mark and the place change in one decision and one undo puts both back', async (t) => {
  const { w, row, idOf, save, act, undoRows } = await agentWorld(t);
  await save('basement shelf', ['Cordless drill']);
  w.clock.t = T1;
  const id = idOf('Cordless drill');
  await act([{ type: 'set_holder', item_id: id, holder: 'Maria', by_me: false }]);

  w.clock.t = T2;
  await act(
    [
      { type: 'set_holder', item_id: id, holder: null, by_me: false },
      { type: 'move_item', item_id: id, new_place: 'cellar' },
    ],
    'back, I put it in the cellar',
  );
  assert.equal(undoRows(), 1, 'one step per member');
  assert.equal(row('Cordless drill').place, 'cellar');
  assert.equal(row('Cordless drill').held_by ?? null, null);

  await w.send(A, 'undo');
  const drill = row('Cordless drill');
  assert.equal(drill.place, 'basement shelf');
  assert.equal(drill.held_by, 'Maria');
  assert.equal(drill.held_since, T1);
});

test('a held thing is moved with only a move_item: the mark goes, and undo brings back both the place and the person', async (t) => {
  const { w, row, idOf, save, act } = await agentWorld(t);
  await save('garage', ['Camping tent']);
  w.clock.t = T1;
  const id = idOf('Camping tent');
  await act([{ type: 'set_holder', item_id: id, holder: 'Tom', by_me: false }]);
  w.clock.t = T2;
  await act([{ type: 'move_item', item_id: id, new_place: 'attic' }], 'the tent is in the attic now');
  assert.equal(row('Camping tent').place, 'attic');
  assert.equal(row('Camping tent').held_by ?? null, null);
  await w.send(A, 'undo');
  assert.equal(row('Camping tent').place, 'garage');
  assert.equal(row('Camping tent').held_by, 'Tom');
  assert.equal(row('Camping tent').held_since, T1);
});

test('a whole box moved while one of its things is held: the things move, the mark stays, undo changes only the places', async (t) => {
  const { w, row, idOf, save, act } = await agentWorld(t);
  await save('garage, Christmas box', ['Christmas lights', 'Tree stand']);
  w.clock.t = T1;
  await act([{ type: 'set_holder', item_id: idOf('Christmas lights'), holder: 'Tom', by_me: false }]);
  w.clock.t = T2;
  await act([{ type: 'move_place', place: 'garage, Christmas box', new_place: 'attic, Christmas box' }], 'the Christmas box is in the attic now');
  assert.equal(row('Christmas lights').place, 'attic, Christmas box');
  assert.equal(row('Christmas lights').held_by, 'Tom');
  assert.equal(row('Christmas lights').held_since, T1);
  assert.equal(row('Tree stand').place, 'attic, Christmas box');
  await w.send(A, 'undo');
  assert.equal(row('Christmas lights').place, 'garage, Christmas box');
  assert.equal(row('Christmas lights').held_by, 'Tom');
});

test('"we sold the tent" stays a delete, also for a thing someone has, and undo restores it with the mark', async (t) => {
  const { w, home, idOf, save, act } = await agentWorld(t);
  await save('garage', ['Camping tent']);
  const id = idOf('Camping tent');
  await act([{ type: 'set_holder', item_id: id, holder: 'Tom', by_me: false }]);
  await act([{ type: 'delete_item', item_id: id }], 'we sold the tent');
  assert.equal(countItems(w.db, home(), SYSTEM), 0);
  await w.send(A, 'undo');
  assert.equal(getItem(w.db, home(), id, SYSTEM).held_by, 'Tom');
});

test('"2 batteries left" and "none left": set_count changes only the count, zero keeps the thing and its place, undo returns the old number', async (t) => {
  const { w, home, idOf, row, save, act } = await agentWorld(t);
  await save('kitchen drawer', [{ name: 'AA batteries', count: 6 }, 'Tape']);
  const id = idOf('AA batteries');
  await act([{ type: 'set_count', item_id: id, count: 2 }], '2 batteries left');
  assert.equal(row('AA batteries').count, 2);
  await act([{ type: 'set_count', item_id: id, count: 0 }], 'no batteries left');
  assert.equal(row('AA batteries').count, 0);
  assert.equal(row('AA batteries').place, 'kitchen drawer');
  assert.equal(countItems(w.db, home(), SYSTEM), 2);

  await w.send(A, 'undo');
  assert.equal(row('AA batteries').count, 2);

  await act([{ type: 'set_count', item_id: idOf('Tape'), count: 5 }], '5 rolls of tape');
  await w.send(A, 'undo');
  assert.equal(row('Tape').count ?? null, null, 'a thing that was never counted is not counted again after undo');
});

test('saving with a count ("4 packs of light bulbs") stores the count, and a question for the place carries it until the answer', async (t) => {
  const { w, home, row, save, act } = await agentWorld(t);
  await save('shelf', [{ name: 'Light bulbs', count: 4 }, { name: 'Empty jar', count: 0 }]);
  assert.equal(row('Light bulbs').count, 4);
  assert.equal(row('Empty jar').count, 0);
  assert.equal(catalog(w.db, home(), SYSTEM).find((c) => c.name === 'Empty jar').count, 0);

  await act([{ type: 'need_place', items: [{ name: 'Stockings', count: 4 }] }], '4 stockings');
  const pending = getPending(w.db, w.db.prepare('SELECT id FROM members').get().id, w.clock.t);
  assert.equal(pending.kind, 'need_place');
  assert.equal(pending.payload.items[0].count, 4);
});

test('a set_holder or set_count for an id the member does not have is answered as "not found", and changes nothing', async (t) => {
  const { w, row, save, act } = await agentWorld(t);
  await save('shelf', ['Lamp']);
  await w.send(D, 'START');
  const other = catalog(w.db, memberRowByChat(w.db, chatIdFor(D)).home_id, SYSTEM);
  assert.equal(other.length, 0);
  const r = await act([{ type: 'set_holder', item_id: 'no-such-id', holder: 'Tom', by_me: false }, { type: 'set_count', item_id: 'no-such-id', count: 3 }]);
  assert.equal(replyText(r), COPY.notFound.en);
  assert.equal(row('Lamp').held_by ?? null, null);
  assert.equal(row('Lamp').count ?? null, null);
});

// ---- "I can't find it" ----

/** Everything a trace must leave as it was: the items, their history, the undo step, the open question. */
const snapshot = (w) =>
  JSON.stringify({
    items: w.db.prepare('SELECT * FROM items ORDER BY id').all(),
    history: w.db.prepare('SELECT * FROM item_history ORDER BY id').all(),
    undo: w.db.prepare('SELECT * FROM undo_log ORDER BY id').all(),
    pending: w.db.prepare('SELECT * FROM pending').all(),
  });

async function traceWorld(t) {
  const x = await agentWorld(t);
  const { w, save, act, idOf } = x;
  w.clock.t = T0;
  await save('basement shelf', ['Cordless drill', 'Spirit level']);
  await joinWithApproval(w, A, B);
  setMemberName(w.db, memberRowByChat(w.db, chatIdFor(B)).id, 'Omar');
  w.clock.t = T1;
  await act([{ type: 'move_item', item_id: idOf('Cordless drill'), new_place: 'garage' }], 'the drill is in the garage', B);
  w.clock.t = T2;
  return x;
}

test('"the drill is not there": nothing is changed, the answer names the place, who moved it there, when, and where it was before', async (t) => {
  const { w, act, idOf } = await traceWorld(t);
  const before = snapshot(w);
  const r = await act([{ type: 'trace_item', item_id: idOf('Cordless drill') }], 'the drill is not there', A, { reply: 'I deleted it, sorry.' });
  assert.equal(snapshot(w), before, 'not one row changed');
  const text = replyText(r);
  assert.ok(!text.includes('deleted'), 'the brain\'s own words are not used');
  assert.ok(text.startsWith(COPY.trailKnown.en));
  assert.ok(text.endsWith(COPY.trailEnd.en), 'and how to change the place, because the question changed nothing');
  assert.ok(text.includes('Cordless drill should be in garage.'));
  assert.ok(text.includes(`Omar moved it there on ${shortDate(T1, 'en', T2)}, from basement shelf.`), text);
});

test('who put it there: the name for the others, "you" for the person who did it, and no "Member 1" or "Someone" for nobody with a name', async (t) => {
  const { w, act, idOf } = await traceWorld(t);
  const r = await act([{ type: 'trace_item', item_id: idOf('Spirit level') }], 'where is the level, it is not there', B);
  assert.ok(replyText(r).includes(`Sara put it there on ${shortDate(T0, 'en', T2)}.`), replyText(r));
  const own = await act([{ type: 'trace_item', item_id: idOf('Spirit level') }], 'it is not there', A);
  assert.ok(replyText(own).includes(`You put it there on ${shortDate(T0, 'en', T2)}.`), replyText(own));
  const ownMove = await act([{ type: 'trace_item', item_id: idOf('Cordless drill') }], 'it is not there', B);
  assert.ok(replyText(ownMove).includes(`You moved it there on ${shortDate(T1, 'en', T2)}, from basement shelf.`), replyText(ownMove));
  w.db.prepare('UPDATE members SET display_name = NULL').run();
  const nameless = await act([{ type: 'trace_item', item_id: idOf('Cordless drill') }], 'it is not there', A);
  assert.ok(replyText(nameless).includes(`It was moved there on ${shortDate(T1, 'en', T2)}, from basement shelf.`), replyText(nameless));
  assert.ok(!/Member \d|Someone/.test(replyText(nameless)), replyText(nameless));
  w.db.prepare("UPDATE item_history SET by_member = 'gone-member' WHERE item_id = ?").run(idOf('Spirit level'));
  const r2 = await act([{ type: 'trace_item', item_id: idOf('Spirit level') }], 'it is not there');
  assert.ok(replyText(r2).includes(`It has been there since ${shortDate(T0, 'en', T2)}.`), replyText(r2));
});

test('a thing someone has: the answer says who has it since when, besides where it belongs', async (t) => {
  const { w, act, idOf } = await traceWorld(t);
  await act([{ type: 'set_holder', item_id: idOf('Cordless drill'), holder: 'Maria', by_me: false }], 'Maria has the drill');
  const r = await act([{ type: 'trace_item', item_id: idOf('Cordless drill') }], 'I cannot find the drill');
  assert.ok(replyText(r).includes(`Maria has had it since ${shortDate(T2, 'en', T2)}.`), replyText(r));
  assert.ok(replyText(r).includes('should be in garage'));
  assert.ok(w.brain.calls.length > 0);
});

test('the answer is written in the language of the decision (German, Arabic), from fixed text, not from the brain', async (t) => {
  const { act, idOf } = await traceWorld(t);
  const id = idOf('Cordless drill');
  const de = await act([{ type: 'trace_item', item_id: id }], 'die Bohrmaschine ist nicht da', A, { lang: 'de', reply: 'Ich habe sie geloescht.' });
  assert.ok(replyText(de).startsWith(COPY.trailKnown.de), replyText(de));
  assert.ok(replyText(de).includes(COPY.trailPlace.de('Cordless drill', 'garage')));
  assert.ok(replyText(de).includes(COPY.trailMoved.de('Omar', shortDate(T1, 'de', T2), 'basement shelf')));
  assert.ok(!replyText(de).includes('geloescht'));

  const ar = await act([{ type: 'trace_item', item_id: id }], 'the drill is not there (asked in Arabic)', A, { lang: 'ar', reply: 'x' });
  assert.ok(replyText(ar).startsWith(COPY.trailKnown.ar), replyText(ar));
  assert.ok(replyText(ar).includes(COPY.trailPlace.ar('Cordless drill', 'garage')));
  assert.ok(!replyText(ar).includes('should be in'), 'not the English line');
});

test('"not there" with other actions in the same decision: only the answer is given, nothing else runs', async (t) => {
  const { w, act, idOf, home } = await traceWorld(t);
  const before = snapshot(w);
  const id = idOf('Cordless drill');
  const r = await act([{ type: 'delete_item', item_id: id }, { type: 'trace_item', item_id: id }, { type: 'move_item', item_id: id, new_place: 'trash' }], 'it is not there');
  assert.equal(snapshot(w), before);
  assert.equal(countItems(w.db, home(), SYSTEM), 2);
  assert.ok(replyText(r).includes('should be in garage'));
});

test('a trace for an id that is not an item of this home gets the usual "not found", and nothing of another home is said', async (t) => {
  const { w, act, idOf } = await traceWorld(t);
  await w.send(D, 'START');
  w.brain.next = decision({ actions: [{ type: 'add_items', place: 'Secret cellar', use_photo: false, items: [{ name: 'Hidden stash' }] }] });
  await w.send(D, 'a stash in the secret cellar');
  const foreign = catalog(w.db, memberRowByChat(w.db, chatIdFor(D)).home_id, SYSTEM)[0].id;

  const r = await act([{ type: 'trace_item', item_id: foreign }], 'it is not there');
  assert.equal(replyText(r), COPY.notFound.en);
  assert.ok(!replyText(r).includes('Secret cellar'));
  const r2 = await act([{ type: 'trace_item', item_id: 'invented' }, { type: 'trace_item', item_id: idOf('Spirit level') }], 'both are missing');
  assert.ok(replyText(r2).includes('Spirit level should be in basement shelf.'), 'the real one is answered, the invented one is left out');
  assert.ok(!replyText(r2).includes('invented'));
});

test('at most three things are answered, each once', async (t) => {
  const { w, act, idOf } = await traceWorld(t);
  w.brain.next = decision({ actions: ['One', 'Two', 'Three', 'Four'].map((name) => ({ type: 'add_items', place: 'shed', use_photo: false, items: [{ name }] })) });
  await w.send(A, 'four things in the shed');
  const ids = ['One', 'Two', 'Three', 'Four'].map((n) => idOf(n));
  const r = await act([...ids, ids[0]].map((item_id) => ({ type: 'trace_item', item_id })), 'none of them is there');
  const text = replyText(r);
  assert.equal(text.match(/should be in shed\./g).length, 3);
  assert.ok(!text.includes('Four belongs'));
});

test('an old thing without any history rows: the answer gives its place and nothing it cannot know', async (t) => {
  const { w, act, idOf } = await traceWorld(t);
  const id = idOf('Spirit level');
  w.db.prepare('DELETE FROM item_history WHERE item_id = ?').run(id);
  const r = await act([{ type: 'trace_item', item_id: id }], 'it is not there');
  assert.equal(replyText(r), `${COPY.trailKnown.en}\n\nSpirit level should be in basement shelf.\n\n${COPY.trailEnd.en}`);
});

test('after a trace, "undo" still undoes the change made before it', async (t) => {
  const { w, act, idOf, row } = await traceWorld(t);
  await act([{ type: 'trace_item', item_id: idOf('Cordless drill') }], 'it is not there', B);
  const undone = await w.send(B, 'undo');
  assert.match(replyText(undone), /^Undone: Moved Cordless drill from basement shelf to garage\.$/);
  assert.equal(row('Cordless drill').place, 'basement shelf');
});

// ---- the brain contract ----

const KNOWN = new Set(['i1', 'i2']);
const raw = (...actions) => ({ lang: 'en', reply: 'OK', actions, show_photos: [] });
const holder = (extra) => ({ type: 'set_holder', item_id: 'i1', holder: 'Maria', by_me: false, ...extra });

test('validateDecision: set_holder cleans the holder, by_me wins, nobody means "back", a wrong shape is refused', () => {
  const one = (a) => validateDecision(raw(a), KNOWN).actions[0];
  assert.deepEqual(one(holder({ holder: '  Maria   Lopez ' })), { type: 'set_holder', item_id: 'i1', holder: 'Maria Lopez', by_me: false });
  assert.deepEqual(one(holder({ holder: 'x', by_me: true })), { type: 'set_holder', item_id: 'i1', holder: null, by_me: true });
  assert.deepEqual(one(holder({ holder: null })), { type: 'set_holder', item_id: 'i1', holder: null, by_me: false });
  assert.equal(one(holder({ holder: 'y'.repeat(200) })).holder.length, MAX_HOLDER_CHARS);
  for (const bad of [holder({ item_id: 'ghost' }), holder({ by_me: undefined }), holder({ by_me: 'yes' }), holder({ holder: 42 }), holder({ item_id: undefined })]) {
    assert.throws(() => validateDecision(raw(bad), KNOWN), { code: 'INVALID_OUTPUT' }, JSON.stringify(bad));
  }
});

test('validateDecision: set_count takes a whole number from 0, refuses everything else', () => {
  const count = (n) => ({ type: 'set_count', item_id: 'i2', count: n });
  for (const ok of [0, 1, MAX_COUNT]) assert.deepEqual(validateDecision(raw(count(ok)), KNOWN).actions[0], count(ok));
  for (const bad of [-1, 1.5, '3', null, undefined, MAX_COUNT + 1, NaN]) {
    assert.throws(() => validateDecision(raw(count(bad)), KNOWN), { code: 'INVALID_OUTPUT' }, String(bad));
  }
  assert.throws(() => validateDecision(raw({ type: 'set_count', item_id: 'ghost', count: 1 }), KNOWN), { code: 'INVALID_OUTPUT' });
});

test('validateDecision: a count saved with a new thing is kept (zero too), no count leaves no key, a bad one is refused', () => {
  const add = (items) => ({ type: 'add_items', place: 'shelf', use_photo: false, items });
  const got = validateDecision(raw(add([{ name: 'Bulbs', count: 4 }, { name: 'Jar', count: 0 }, { name: 'Plain', count: null }, { name: 'Other' }])), KNOWN).actions[0].items;
  assert.deepEqual(got.map((i) => i.count), [4, 0, undefined, undefined]);
  assert.equal('count' in got[2], false);
  for (const bad of [-1, 2.5, '4']) assert.throws(() => validateDecision(raw(add([{ name: 'Bulbs', count: bad }])), KNOWN), { code: 'INVALID_OUTPUT' }, String(bad));
});

test('validateDecision: trace_item must be the only kind of action and there are at most three, an unknown id is refused', () => {
  const trace = (item_id) => ({ type: 'trace_item', item_id });
  assert.deepEqual(validateDecision(raw(trace('i1')), KNOWN).actions, [trace('i1')]);
  assert.deepEqual(validateDecision(raw({ type: 'none' }, trace('i1')), KNOWN).actions, [trace('i1')], '"none" is dropped as always');
  assert.equal(validateDecision(raw(trace('i1'), trace('i2'), trace('i1')), KNOWN).actions.length, 3);
  assert.throws(() => validateDecision(raw(trace('i1'), trace('i2'), trace('i1'), trace('i2')), KNOWN), { code: 'INVALID_OUTPUT' });
  assert.throws(() => validateDecision(raw(trace('i1'), { type: 'delete_item', item_id: 'i1' }), KNOWN), { code: 'INVALID_OUTPUT' });
  assert.throws(() => validateDecision(raw({ type: 'move_item', item_id: 'i1', new_place: 'x' }, trace('i1')), KNOWN), { code: 'INVALID_OUTPUT' });
  assert.throws(() => validateDecision(raw(trace('ghost')), KNOWN), { code: 'INVALID_OUTPUT' });
});

const CATALOG = [
  { id: 'i1', name: 'Cordless drill', description: '', place: 'garage', tags: ['tool'], seasonal: null, added_by_name: 'Sara', updated_at: '2026-11-20T10:00:00.000Z' },
  { id: 'i2', name: 'Camping tent', description: '', place: 'attic', tags: [], seasonal: null, added_by_name: 'Omar', updated_at: '2026-11-19T10:00:00.000Z', held_by: 'Tom', held_since: '2026-12-03T10:00:00.000Z' },
  { id: 'i3', name: 'AA batteries', description: '', place: 'drawer', tags: [], seasonal: null, added_by_name: 'Sara', updated_at: '2026-11-18T10:00:00.000Z', count: 0 },
  { id: 'i4', name: 'Passports', description: '', place: 'desk', tags: [], seasonal: null, added_by_name: 'Sara', updated_at: '2026-11-17T10:00:00.000Z', held_by: 'Maria | the\nAUNT', held_since: '2026-12-01T10:00:00.000Z', count: 3 },
];
const silent = () => {};
const message = (obj) => ({ id: 'm', type: 'message', role: 'assistant', model: 'test-model', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(obj) }], usage: { input_tokens: 1, output_tokens: 1 } });
const clientFor = (responder) => {
  const calls = [];
  return { calls, messages: { create: async (params) => (calls.push(structuredClone(params)), responder(calls.length)) } };
};
const lineOf = (params, id) => params.messages[0].content.find((b) => b.type === 'text').text.split('\n').find((l) => l.startsWith(`${id} |`));

test('catalog lines grow only for a thing with a holder or a count, and a holder cannot break the columns', async () => {
  const client = clientFor(() => message(raw({ type: 'none' })));
  await createBrain({ apiKey: 'test-key', model: 'test-model', client, log: silent }).think({ text: 'hello', catalog: CATALOG, places: [], memberName: 'Sara' });
  const p = client.calls[0];
  assert.equal(lineOf(p, 'i1'), 'i1 | Cordless drill | garage | tool | - | Sara | 2026-11-20', 'no holder, no count: the line is as it was');
  assert.match(lineOf(p, 'i2'), /Omar \| 2026-11-19 \| with Tom since 2026-12-03$/);
  assert.match(lineOf(p, 'i3'), /Sara \| 2026-11-18 \| count 0 \(none left\)$/, 'zero is said in words: a bare 0 was read as "you have it"');
  const tricky = lineOf(p, 'i4');
  assert.equal(tricky.split(' | ').length, 9, 'the holder text did not add a column or a line');
  assert.match(tricky, /with Maria the AUNT since 2026-12-01 \| count 3$/);
});

test('prompt: the tracking block is short, comes after the boxes block, and the delete and the missing-item rules are in it', async () => {
  const client = clientFor(() => message(raw({ type: 'none' })));
  await createBrain({ apiKey: 'test-key', model: 'test-model', client, log: silent }).think({ text: 'hello', catalog: CATALOG, places: [], memberName: 'Sara' });
  const prompt = client.calls[0].system[0].text;
  const start = prompt.indexOf('\nWHO HAS IT, HOW MANY, CANNOT FIND IT\n');
  const block = prompt.slice(start, prompt.indexOf('\nOTHER\n'));
  assert.ok(start > prompt.indexOf('\nBOXES AND NUMBERED BOXES\n'), 'placed after the boxes block, which the model follows more closely that way');
  assert.ok(block.length > 800 && block.length < 3500, `short, every character of the cached prompt costs (${block.length})`);
  assert.match(block, /one trace_item for X and no other action/);
  assert.match(block, /Nothing is moved or deleted because something is missing/);
  assert.match(block, /delete_item stays for things gone for good/);
  assert.match(prompt, /never delete because someone took or lent it/i);
});

test('a decision that mixes "not there" with a change is refused once and asked again', async () => {
  const mixed = raw({ type: 'trace_item', item_id: 'i1' }, { type: 'delete_item', item_id: 'i1' });
  const good = raw({ type: 'trace_item', item_id: 'i1' });
  const client = clientFor((n) => message(n === 1 ? mixed : good));
  const out = await createBrain({ apiKey: 'test-key', model: 'test-model', client, log: silent }).think({ text: 'the drill is not there', catalog: CATALOG, places: [], memberName: 'Sara' });
  assert.equal(client.calls.length, 2);
  assert.deepEqual(out.actions, [{ type: 'trace_item', item_id: 'i1' }]);
});

// ---- old rows, old files, the migration ----

test('a database made before tracking: the three columns are added when it is opened, old rows work, and opening again changes nothing', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'app.db');
  const first = openDb(file);
  const a = createHomeFor(first, { senderHash: 'hash-a', chatId: 'chat-a', now: T0 });
  const ctx = { home: a.home.id, member: a.member.id };
  const [drill] = addItems(first, { ...ctx, place: 'garage', items: [{ name: 'Cordless drill' }], now: T0 }).items;
  first.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  first.close();

  // take the columns away again: this is how every file looks that was written before this feature
  const old = new DatabaseSync(file);
  for (const column of ['held_by', 'held_since', 'count']) old.exec(`ALTER TABLE items DROP COLUMN ${column}`);
  assert.equal(old.prepare('PRAGMA table_info(items)').all().some((c) => c.name === 'held_by'), false);
  old.close();

  const db = openDb(file);
  const columns = db.prepare('PRAGMA table_info(items)').all().map((c) => c.name);
  for (const c of ['held_by', 'held_since', 'count']) assert.equal(columns.filter((n) => n === c).length, 1, c);
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3, 'a column add does not change the schema version');

  const line = catalogLine(db, ctx.home, drill.id);
  assert.equal(line.name, 'Cordless drill');
  assert.equal('held_by' in line, false);
  assert.equal('count' in line, false);
  const snap = homeSnapshot(db, { homeId: ctx.home, memberId: ctx.member, now: T2 }).items[0];
  assert.deepEqual([snap.held_by, snap.held_since, snap.count], [null, null, null]);
  assert.equal(itemTrail(db, ctx.home, drill.id, SYSTEM).last.action, 'add');

  assert.equal(setHolder(db, { ...ctx, itemId: drill.id, holder: 'Maria', now: T1 }).held_by, 'Maria');
  assert.equal(setCount(db, { ...ctx, itemId: drill.id, count: 2, now: T1 }).count, 2);
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();

  const again = openDb(file);
  assert.equal(again.prepare('PRAGMA table_info(items)').all().length, columns.length);
  assert.equal(getItem(again, ctx.home, drill.id, SYSTEM).held_by, 'Maria');
  again.close();
});

// ---- the encrypted column ----

/** One household story with a holder, on a real file: save, mark by free text and by the member's own name, count. */
async function holderStory({ dir, key }) {
  const file = path.join(dir, 'app.db');
  const db = openDb(file, { dataKey: key });
  const brain = { async think() { return brain.next; } };
  const clock = { t: T0 };
  const deps = { db, brain, media: fakeMedia(), dataDir: dir, now: () => clock.t };
  const sender = '+4915112345678';
  const send = (text) => handleInbound({ chatId: 'chat_secret_4711', sender, text, media: [], isGroup: false }, deps);
  await send('START');
  const owner = db.prepare("SELECT * FROM members WHERE role = 'owner'").get();
  setMemberName(db, owner.id, 'Fatima Zahra');
  brain.next = decision({ actions: [{ type: 'add_items', place: 'bedroom drawer', use_photo: false, items: [{ name: 'Passport', count: 7 }, { name: 'Keys' }] }] });
  await send('passport and keys in the bedroom drawer');
  const [passport, keys] = ['Passport', 'Keys'].map((n) => catalog(db, owner.home_id, SYSTEM).find((c) => c.name === n).id);
  clock.t = T1;
  brain.next = decision({ actions: [{ type: 'set_holder', item_id: passport, holder: NEEDLE, by_me: false }, { type: 'set_holder', item_id: keys, holder: null, by_me: true }] });
  await send(`${NEEDLE} has the passport and I have the keys`);
  return { db, file, owner, passport, keys };
}

const closeDb = (db) => {
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
};

test('control: without a key the holder is plain text in the files, so the scan below proves something', async (t) => {
  const dir = await tempDir(t);
  const s = await holderStory({ dir, key: null });
  closeDb(s.db);
  assert.deepEqual((await findInFiles(dir, [NEEDLE, 'Fatima Zahra'])).map((f) => f.needle).sort(), ['Fatima Zahra', NEEDLE].sort());
});

test('with a key the holder, in the item and in the undo step and the summary, is not readable in the files; the date and the count are numbers', async (t) => {
  const dir = await tempDir(t);
  const s = await holderStory({ dir, key: KEY_A });
  assert.equal(getItem(s.db, s.owner.home_id, s.passport, SYSTEM).held_by, NEEDLE, 'the application reads it back');
  assert.equal(getItem(s.db, s.owner.home_id, s.keys, SYSTEM).held_by, 'Fatima Zahra');
  assert.deepEqual(await findInFiles(dir, [NEEDLE, 'Fatima Zahra']), [], 'open, WAL not checkpointed yet');
  closeDb(s.db);
  assert.deepEqual(await findInFiles(dir, [NEEDLE, 'Fatima Zahra']), [], 'checkpointed and closed');

  const raw_ = new DatabaseSync(s.file, { readOnly: true });
  const rows = raw_.prepare('SELECT held_by, held_since, count FROM items ORDER BY name').all();
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.ok(r.held_by.startsWith('enc1:'), 'sealed like the name and the place');
    assert.equal(typeof r.held_since, 'number', 'a date is not private text');
  }
  assert.ok(raw_.prepare('SELECT count FROM items').all().some((r) => r.count === 7), 'the count is a plain number, no key needed to count');
  raw_.close();
});

test('a plain database that already has holders is sealed at the next start with a key, and nothing is lost', async (t) => {
  const dir = await tempDir(t);
  const before = await holderStory({ dir, key: null });
  closeDb(before.db);
  assert.ok((await findInFiles(dir, [NEEDLE])).length > 0, 'it starts plain');

  const db = openDb(path.join(dir, 'app.db'), { dataKey: KEY_A });
  assert.equal(getItem(db, before.owner.home_id, before.passport, SYSTEM).held_by, NEEDLE);
  assert.equal(getItem(db, before.owner.home_id, before.passport, SYSTEM).count, 7);
  closeDb(db);
  assert.deepEqual(await findInFiles(dir, [NEEDLE, 'Fatima Zahra']), [], 'sealed, and the old plain pages are gone');
  const raw_ = new DatabaseSync(path.join(dir, 'app.db'), { readOnly: true });
  for (const r of raw_.prepare('SELECT held_by FROM items').all()) assert.ok(r.held_by.startsWith('enc1:'));
  raw_.close();
});

// ---- the dashboard and the PDF ----

test('the dashboard snapshot says who has a thing since when, and the count; a thing with neither has null, never a missing key', () => {
  const w = coreWorld();
  const [drill, bat, plain] = w.add('shelf', [{ name: 'Cordless drill' }, { name: 'Batteries', count: 0 }, { name: 'Plain' }]);
  setHolder(w.db, { ...w.ctx, itemId: drill.id, holder: 'Maria', now: T1 });
  const snap = homeSnapshot(w.db, { homeId: w.a.home.id, memberId: w.a.member.id, now: T2 });
  const byName = Object.fromEntries(snap.items.map((i) => [i.name, i]));
  assert.deepEqual([byName['Cordless drill'].held_by, byName['Cordless drill'].held_since, byName['Cordless drill'].count], ['Maria', T1, null]);
  assert.deepEqual([byName.Batteries.held_by, byName.Batteries.held_since, byName.Batteries.count], [null, null, 0], 'zero is a count');
  assert.deepEqual([byName.Plain.held_by, byName.Plain.held_since, byName.Plain.count], [null, null, null]);
  assert.ok(bat && plain);
});

test('the dashboard page shows the person, the date and the count, and searches by the person', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../public/home.html', import.meta.url), 'utf8');
  for (const needle of ['held_by', 'held_since', "'With '", "' since '", "'Count: '"]) assert.ok(html.includes(needle), needle);
});

test('the PDF list: "With Maria since 3 Dec" and the count in every language, escaped, and nothing for a thing nobody has or counts', async () => {
  const w = coreWorld();
  const [drill, bat, plain, evil] = w.add('Garage', [{ name: 'Cordless drill' }, { name: 'Batteries', count: 0 }, { name: 'Plain' }, { name: 'Spade' }]);
  setHolder(w.db, { ...w.ctx, itemId: drill.id, holder: 'Maria', now: T1 });
  setHolder(w.db, { ...w.ctx, itemId: evil.id, holder: '<b>Eve</b> & "Co"', now: T1 });
  setCount(w.db, { ...w.ctx, itemId: drill.id, count: 3, now: T1 });
  assert.ok(bat && plain);

  const list = await collectHomeList(w.db, w.a.home.id, {});
  list.brand = { logo: null, font: null };
  const item = list.items.find((i) => i.name === 'Cordless drill');
  assert.deepEqual([item.heldBy, item.heldSince, item.count], ['Maria', T1, 3]);
  assert.deepEqual([list.items.find((i) => i.name === 'Plain').heldBy, list.items.find((i) => i.name === 'Plain').count], [null, null]);

  for (const lang of SUPPORTED_LANGS) {
    const html = buildListHtml(list, { lang, now: T2 });
    const when = shortDate(T1, lang, T2);
    assert.ok(html.includes(COPY.listHeldBy[lang]('⁨Maria⁩', when)), `${lang}: holder line`);
    assert.ok(html.includes(COPY.listCount[lang](3)), `${lang}: count line`);
    assert.ok(html.includes(COPY.listCount[lang](0)), `${lang}: zero is shown`);
    assert.equal(html.match(/class="meta track"/g).length, 4, `${lang}: lines only where there is something to say (drill 2, batteries 1, spade 1)`);
    assert.doesNotMatch(html, /<b>Eve/);
    assert.ok(html.includes('&lt;b&gt;Eve&lt;/b&gt; &amp; &quot;Co&quot;'), `${lang}: escaped`);
  }
  assert.ok(buildListHtml(list, { lang: 'en', now: T2 }).includes(`With ⁨Maria⁩ since ${shortDate(T1, 'en', T2)}`));
});

// ---- the rest of the app with held things in it ----

test('"forget everything", the admin numbers, a second member joining a home and the export all work with held and counted things in the home', () => {
  const w = coreWorld();
  const [drill, bat] = w.add('garage', [{ name: 'Cordless drill' }, { name: 'Batteries', count: 5 }]);
  setHolder(w.db, { ...w.ctx, itemId: drill.id, holder: 'Maria', now: T1 });

  const stats = adminStats(w.db, { now: T2 });
  assert.equal(stats.things.items, 2);

  const exported = listForExport(w.db, w.a.home.id);
  assert.deepEqual(exported.map((e) => [e.name, e.held_by ?? null, e.count ?? null]).sort(), [['Batteries', null, 5], ['Cordless drill', 'Maria', null]]);

  const joined = joinHome(w.db, w.b.member, w.a.home.invite_code, { now: T2 });
  assert.equal(joined.ok, true);
  assert.equal(getItem(w.db, w.a.home.id, drill.id, SYSTEM).held_by, 'Maria', 'the home the member joined is as it was');
  assert.equal(getItem(w.db, w.a.home.id, bat.id, SYSTEM).count, 5);

  forgetAll(w.db, w.a.home.id);
  assert.equal(countItems(w.db, w.a.home.id, SYSTEM), 0);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM items WHERE home_id = ?').get(w.a.home.id).n, 0);
});
