// Who may hide a thing, and who still sees a hidden thing (review items B3 and B4). Core level on an in-memory database,
// then the chat with a fake brain. `npm run test:encrypted` runs all of it against a database with a key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COPY } from '../src/agent.js';
import { createHomeFor, getHome, getMember, joinHome, moveMemberToHome, removeMember, setMemberName, setMemberRights } from '../src/core/homes.js';
import { addInvite, claimInvite } from '../src/core/invites.js';
import { addItems, catalog, getItem, setSecret, undoLast } from '../src/core/items.js';
import { SYSTEM } from '../src/core/secret.js';
import { openDb } from '../src/store.js';
import { chatIdFor, decision, homeCodeOfChat, joinWithApproval, makeWorld, memberRowByChat } from './helpers.mjs';

const T0 = Date.UTC(2026, 11, 16, 10);
const DRILL = { name: 'Drill' };
const BOARD = { name: 'Skateboard' };

/** A home with Anna (owner), Tom and Mia. */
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
  return { db, home: first.home.id, code: first.home.invite_code, anna: getMember(db, first.member.id), tom: join('h-tom', 'Tom'), mia: join('h-mia', 'Mia') };
}
const keep = (...from) => ({ from: from.map((m) => m.id), names: from.map((m) => m.display_name), until: '2026-12-25' });
const undoRows = (db) => db.prepare('SELECT COUNT(*) AS n FROM undo_log').get().n;
const historyRows = (db) => db.prepare('SELECT COUNT(*) AS n FROM item_history').get().n;

// ---- B3: a member hides only what they saved themselves ----

test('B3: a member cannot hide a thing somebody else saved, and nothing changes', () => {
  const f = family();
  const spade = addItems(f.db, { home: f.home, member: f.anna.id, place: 'shed', items: [DRILL], now: T0 }).items[0];
  const undo = undoRows(f.db);
  const history = historyRows(f.db);
  const r = setSecret(f.db, { home: f.home, member: f.tom.id, itemId: spade.id, secret: keep(f.anna), now: T0 + 1000 });
  assert.deepEqual(r, { ok: false, reason: 'not_saved_by_you', item: 'Drill' });
  assert.equal(getItem(f.db, f.home, spade.id, f.anna.id, T0 + 1000)?.name, 'Drill', 'Anna still sees her own drill');
  assert.equal(getItem(f.db, f.home, spade.id, f.mia.id, T0 + 1000)?.name, 'Drill');
  assert.equal(getItem(f.db, f.home, spade.id, SYSTEM, T0 + 1000).secret, null);
  assert.equal(undoRows(f.db), undo, 'no undo step');
  assert.equal(historyRows(f.db), history, 'no history row');
  f.db.close();
});

test('B3: hiding together with a move changes nothing when the hiding is refused', () => {
  const f = family();
  const item = addItems(f.db, { home: f.home, member: f.anna.id, place: 'shed', items: [DRILL], now: T0 }).items[0];
  const r = setSecret(f.db, { home: f.home, member: f.tom.id, itemId: item.id, secret: keep(f.anna), newPlace: 'attic', now: T0 + 1000 });
  assert.equal(r.ok, false);
  assert.equal(getItem(f.db, f.home, item.id, SYSTEM, T0 + 1000).place, 'shed', 'it was not moved either');
  f.db.close();
});

test('B3: the owner has no special right: Anna cannot hide what Tom saved', () => {
  const f = family();
  const item = addItems(f.db, { home: f.home, member: f.tom.id, place: 'garage', items: [BOARD], now: T0 }).items[0];
  const r = setSecret(f.db, { home: f.home, member: f.anna.id, itemId: item.id, secret: keep(f.mia), now: T0 + 1000 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'not_saved_by_you');
  assert.equal(getItem(f.db, f.home, item.id, f.mia.id, T0 + 1000)?.name, 'Skateboard');
  f.db.close();
});

test('B3: a member still hides, changes and opens a thing they saved themselves', () => {
  const f = family();
  const item = addItems(f.db, { home: f.home, member: f.tom.id, place: 'garage', items: [BOARD], now: T0 }).items[0];
  const hidden = setSecret(f.db, { home: f.home, member: f.tom.id, itemId: item.id, secret: keep(f.mia), now: T0 + 1000 });
  assert.equal(hidden.ok, true);
  assert.equal(getItem(f.db, f.home, item.id, f.mia.id, T0 + 1000), null);
  const changed = setSecret(f.db, { home: f.home, member: f.tom.id, itemId: item.id, secret: keep(f.anna), newPlace: 'attic', now: T0 + 2000 });
  assert.equal(changed.ok, true);
  assert.equal(getItem(f.db, f.home, item.id, f.mia.id, T0 + 2000)?.name, 'Skateboard', 'now it is kept from Anna instead');
  const opened = setSecret(f.db, { home: f.home, member: f.tom.id, itemId: item.id, secret: null, now: T0 + 3000 });
  assert.equal(opened.ok, true);
  assert.equal(opened.opened, true);
  f.db.close();
});

test('B3: an active secret is still only changeable by the one who keeps it', () => {
  const f = family();
  const item = addItems(f.db, { home: f.home, member: f.tom.id, place: 'garage', items: [BOARD], secret: keep(f.mia), now: T0 }).items[0];
  const r = setSecret(f.db, { home: f.home, member: f.anna.id, itemId: item.id, secret: null, now: T0 + 1000 });
  assert.deepEqual(r, { ok: false, reason: 'not_yours', by: f.tom.id, item: 'Skateboard' });
  f.db.close();
});

test('B3: a secret that is over can be set again only by the member who saved the thing', () => {
  const f = family();
  const item = addItems(f.db, { home: f.home, member: f.tom.id, place: 'garage', items: [BOARD], secret: keep(f.mia), now: T0 }).items[0];
  const after = Date.UTC(2026, 11, 27);
  assert.equal(getItem(f.db, f.home, item.id, f.mia.id, after)?.name, 'Skateboard', 'the date has passed');
  const other = setSecret(f.db, { home: f.home, member: f.anna.id, itemId: item.id, secret: keep(f.mia), now: after });
  assert.equal(other.ok, false);
  assert.equal(other.reason, 'not_saved_by_you');
  const own = setSecret(f.db, { home: f.home, member: f.tom.id, itemId: item.id, secret: keep(f.mia), now: after });
  assert.equal(own.ok, true);
  f.db.close();
});

// ---- B3 in the chat ----

const A = '+10000000001'; // Anna, the owner
const B = '+10000000002'; // Tom
const C = '+10000000003'; // Mia
const textOf = (r) => r?.parts?.[0]?.value;
const addDrill = (place, name = 'drill') => ({ type: 'add_items', place, use_photo: false, items: [{ name }] });

async function house(t) {
  const w = await makeWorld();
  t.after(w.cleanup);
  w.clock.t = T0;
  await w.send(A, 'START');
  await joinWithApproval(w, A, B);
  await joinWithApproval(w, A, C);
  const member = (sender) => memberRowByChat(w.db, chatIdFor(sender));
  setMemberName(w.db, member(A).id, 'Anna');
  setMemberName(w.db, member(B).id, 'Tom');
  setMemberName(w.db, member(C).id, 'Mia');
  const say = async (sender, words, partial) => {
    w.brain.next = decision(partial);
    try {
      return await w.send(sender, words);
    } finally {
      w.brain.next = decision();
    }
  };
  const rows = () => w.db.prepare('SELECT * FROM items ORDER BY rowid').all();
  return { w, member, say, rows };
}

test('B3 in the chat: Tom, who may not delete, cannot hide Anna\'s drill either; it stays in the list and the reply is the fixed line', async (t) => {
  const h = await house(t);
  await h.say(A, 'drill in the garage', { reply: 'Saved.', actions: [addDrill('garage')] });
  const id = h.rows()[0].id;
  setMemberRights(h.w.db, h.member(B).id, { canDelete: false });
  const r = await h.say(B, 'hide the drill from Anna', { reply: 'Done, hidden from Anna!', actions: [{ type: 'set_secret', item_id: id, from: ['Anna'], until: null, new_place: null }] });
  assert.equal(textOf(r), COPY.hideNotYours.en);
  assert.equal(r.secret, true, 'this turn was about hiding: it stays off the public mirror');
  assert.equal(h.rows()[0].secret, null, 'nothing was hidden');
  await h.say(A, 'where is the drill?', { reply: 'In the garage.' });
  assert.equal(h.w.brain.calls.at(-1).catalog.length, 1, 'Anna still sees it');
  // and deleting stays refused, as the dashboard switch says
  const del = await h.say(B, 'delete the drill', { reply: 'Deleted.', actions: [{ type: 'delete_item', item_id: id }] });
  assert.equal(textOf(del), COPY.deleteNotAllowed.en('Anna'));
  assert.equal(h.rows()[0].deleted_at, null);
});

test('B3 in the chat: the owner cannot hide Tom\'s thing from Mia, and the other actions of the same message still run', async (t) => {
  const h = await house(t);
  await h.say(B, 'skateboard in the garage', { reply: 'Saved.', actions: [addDrill('garage', 'skateboard')] });
  const id = h.rows()[0].id;
  const r = await h.say(A, 'the ladder is in the shed, and please lock away the skateboard', {
    reply: 'Saved the ladder in the shed.',
    actions: [{ type: 'set_secret', item_id: id, from: ['Mia'], until: null, new_place: null }, addDrill('shed', 'ladder')],
  });
  assert.equal(textOf(r), `Saved the ladder in the shed.\n\n${COPY.hideNotYours.en}`);
  assert.equal(h.rows().find((i) => i.name === 'skateboard').secret, null);
  assert.ok(h.rows().find((i) => i.name === 'ladder'));
});

test('B3 in the chat: a member hides their own thing as before', async (t) => {
  const h = await house(t);
  await h.say(B, 'skateboard in the garage', { reply: 'Saved.', actions: [addDrill('garage', 'skateboard')] });
  const id = h.rows()[0].id;
  const r = await h.say(B, 'hide the skateboard from Mia', { reply: 'Okay.', actions: [{ type: 'set_secret', item_id: id, from: ['Mia'], until: null, new_place: null }] });
  assert.match(textOf(r), /Mia won't see it here/);
  await h.say(C, 'where is the skateboard?', { reply: 'No idea.' });
  assert.deepEqual(h.w.brain.calls.at(-1).catalog, []);
});

test('B3 in the chat: the refusal is in the language of the message', async (t) => {
  const h = await house(t);
  await h.say(A, 'drill in the garage', { reply: 'Saved.', actions: [addDrill('garage')] });
  const id = h.rows()[0].id;
  const said = { de: 'Verstecke bitte den Bohrer vor Anna', es: 'Esconde el taladro de Anna, por favor', fr: 'Cache la perceuse à Anna, s\'il te plaît', ar: 'أخفِ المثقاب عن آنا من فضلك' };
  for (const [lang, words] of Object.entries(said)) {
    const r = await h.say(B, words, { lang, reply: 'ok', actions: [{ type: 'set_secret', item_id: id, from: ['Anna'], until: null, new_place: null }] });
    assert.equal(textOf(r), COPY.hideNotYours[lang], lang);
  }
  assert.equal(h.rows()[0].secret, null);
});

test('B3: the catalog of the owner still lists the drill after the refused hiding', () => {
  const f = family();
  const item = addItems(f.db, { home: f.home, member: f.anna.id, place: 'shed', items: [DRILL], now: T0 }).items[0];
  setSecret(f.db, { home: f.home, member: f.tom.id, itemId: item.id, secret: keep(f.anna), now: T0 + 1000 });
  assert.deepEqual(catalog(f.db, f.home, f.anna.id, undefined, T0 + 1000).map((r) => r.name), ['Drill']);
  f.db.close();
});

// ---- B4: somebody who was removed and comes back stays kept out of what was kept from them ----
// Member ids are random and a returning person gets a NEW one, so a secret that names the old id would no longer name them.

/** Anna keeps the skateboard from Tom (and a second thing from nobody in particular), then Tom is removed. */
function removedTom() {
  const f = family();
  const board = addItems(f.db, { home: f.home, member: f.anna.id, place: 'attic', items: [BOARD], secret: keep(f.tom), now: T0 }).items[0];
  const open = addItems(f.db, { home: f.home, member: f.anna.id, place: 'shed', items: [DRILL], now: T0 }).items[0];
  const removed = removeMember(f.db, f.home, f.tom.id);
  assert.equal(removed.ok, true);
  return { f, board, open, tomHash: 'h-tom' };
}

/** Tom is invited again by the owner and writes: a new member row. */
function tomComesBackByInvite(f, now) {
  const invited = addInvite(f.db, { homeId: f.home, contact: '+10000000077', lang: 'en', now, hash: () => 'h-tom' });
  assert.equal(invited.ok, true);
  const claimed = claimInvite(f.db, 'h-tom', { chatId: 'chat_Tom2', now });
  assert.ok(claimed);
  return claimed.member;
}

/** Tom writes with no invite, gets a home of his own, and is let into the home with JOIN. */
function tomComesBackByJoin(f, now) {
  const own = createHomeFor(f.db, { senderHash: 'h-tom', chatId: 'chat_Tom3', now });
  const moved = joinHome(f.db, own.member, f.code, { now });
  assert.equal(moved.ok, true);
  return moved.member;
}

test('B4: removed and invited again: the new member id is not the old one, and the secret still holds', () => {
  const { f, board, open } = removedTom();
  const tom2 = tomComesBackByInvite(f, T0 + 5000);
  assert.notEqual(tom2.id, f.tom.id, 'a returning person gets a new member id');
  const now = T0 + 6000;
  assert.equal(getItem(f.db, f.home, board.id, tom2.id, now), null, 'the skateboard is still kept from Tom');
  assert.deepEqual(catalog(f.db, f.home, tom2.id, undefined, now).map((r) => r.name), ['Drill'], 'he sees the rest');
  assert.equal(getItem(f.db, f.home, open.id, tom2.id, now)?.name, 'Drill');
  assert.equal(getItem(f.db, f.home, board.id, f.anna.id, now)?.name, 'Skateboard', 'the keeper still sees it');
  assert.equal(getItem(f.db, f.home, board.id, f.mia.id, now)?.name, 'Skateboard', 'Mia, who was never kept out, sees it');
  f.db.close();
});

test('B4: removed, then back through JOIN with his own contact: still kept out', () => {
  const { f, board } = removedTom();
  const tom2 = tomComesBackByJoin(f, T0 + 5000);
  assert.notEqual(tom2.id, f.tom.id);
  assert.equal(getItem(f.db, f.home, board.id, tom2.id, T0 + 6000), null);
  assert.equal(getItem(f.db, f.home, board.id, f.mia.id, T0 + 6000)?.name, 'Skateboard');
  f.db.close();
});

test('B4: somebody else who joins later is not kept out, and the secret is not turned into one for everybody', () => {
  const { f, board } = removedTom();
  const other = createHomeFor(f.db, { senderHash: 'h-zoe', chatId: 'chat_zoe', now: T0 });
  const moved = joinHome(f.db, other.member, f.code, { now: T0 + 5000 });
  assert.equal(getItem(f.db, f.home, board.id, moved.member.id, T0 + 6000)?.name, 'Skateboard', 'Zoe was never in the list');
  f.db.close();
});

test('B4: a thing that was not kept from Tom is still open to him when he comes back', () => {
  const f = family();
  const board = addItems(f.db, { home: f.home, member: f.anna.id, place: 'attic', items: [BOARD], secret: keep(f.mia), now: T0 }).items[0];
  removeMember(f.db, f.home, f.tom.id);
  const tom2 = tomComesBackByInvite(f, T0 + 5000);
  assert.equal(getItem(f.db, f.home, board.id, tom2.id, T0 + 6000)?.name, 'Skateboard');
  assert.equal(getItem(f.db, f.home, board.id, f.mia.id, T0 + 6000), null, 'and still kept from Mia');
  f.db.close();
});

test('B4: removing a member who is in no secret writes nothing to any secret', () => {
  const f = family();
  addItems(f.db, { home: f.home, member: f.anna.id, place: 'attic', items: [BOARD], secret: keep(f.mia), now: T0 });
  const before = f.db.prepare('SELECT secret, updated_at FROM items').get();
  removeMember(f.db, f.home, f.tom.id);
  assert.deepEqual({ ...f.db.prepare('SELECT secret, updated_at FROM items').get() }, { ...before });
  f.db.close();
});

test('B4: a secret from a name that is no member (from: null) is kept from a returning member too', () => {
  const f = family();
  const board = addItems(f.db, { home: f.home, member: f.anna.id, place: 'attic', items: [BOARD], secret: { from: null, names: ['Grandma'], until: '2026-12-25' }, now: T0 }).items[0];
  removeMember(f.db, f.home, f.tom.id);
  const tom2 = tomComesBackByInvite(f, T0 + 5000);
  assert.equal(getItem(f.db, f.home, board.id, tom2.id, T0 + 6000), null, 'from: null means everybody but the keeper');
  assert.equal(getItem(f.db, f.home, board.id, f.anna.id, T0 + 6000)?.name, 'Skateboard');
  f.db.close();
});

test('B4: undoing the opening of a secret does not lose the protection of a removed member', () => {
  const { f, board } = removedTom();
  const opened = setSecret(f.db, { home: f.home, member: f.anna.id, itemId: board.id, secret: null, now: T0 + 1000 });
  assert.equal(opened.ok, true);
  const undone = undoLast(f.db, { home: f.home, member: f.anna.id, viewer: f.anna.id, now: T0 + 2000 });
  assert.equal(undone.ok, true);
  const tom2 = tomComesBackByInvite(f, T0 + 5000);
  assert.equal(getItem(f.db, f.home, board.id, tom2.id, T0 + 6000), null, 'back to a secret from Tom, and he is still Tom');
  f.db.close();
});

test('B4: a member who is moved to another home and back keeps his id, and the secret keeps holding', () => {
  const f = family();
  const board = addItems(f.db, { home: f.home, member: f.anna.id, place: 'attic', items: [BOARD], secret: keep(f.tom), now: T0 }).items[0];
  const away = createHomeFor(f.db, { senderHash: 'h-away', chatId: 'chat_away', now: T0 });
  moveMemberToHome(f.db, getMember(f.db, f.tom.id), getHome(f.db, away.home.id), { now: T0 + 1000 });
  moveMemberToHome(f.db, getMember(f.db, f.tom.id), getHome(f.db, f.home), { now: T0 + 2000 });
  assert.equal(getItem(f.db, f.home, board.id, f.tom.id, T0 + 3000), null);
  f.db.close();
});

test('B4 in the chat: the owner removes Tom, Tom asks to join again with the same number and still finds no trace of the present', async (t) => {
  const h = await house(t);
  await h.say(A, 'a present for Tom, a skateboard in the attic', { reply: 'Saved.', actions: [{ type: 'add_items', place: 'attic', use_photo: false, secret: { from: ['Tom'], until: null }, items: [{ name: 'skateboard' }] }] });
  assert.ok(h.rows()[0].secret, 'kept from Tom');
  const home = h.member(A).home_id;
  const tomOld = h.member(B).id;
  assert.equal(removeMember(h.w.db, home, tomOld).ok, true);
  const code = homeCodeOfChat(h.w.db, chatIdFor(A));
  h.w.brain.next = decision({ reply: 'Hi.' });
  await h.w.send(B, 'hello again');
  const asked = await h.w.send(B, `JOIN ${code}`);
  assert.match(textOf(asked), /asked the owner/);
  const pin = /\b(\d{4})\b/.exec(asked.notify[0].parts[0].value)[1];
  const done = await h.w.send(B, pin);
  assert.match(textOf(done), /You're in!/);
  assert.notEqual(h.member(B).id, tomOld, 'a new member id');
  await h.say(B, 'what is in the attic?', { reply: 'Nothing saved there.' });
  assert.deepEqual(h.w.brain.calls.at(-1).catalog, [], 'Tom finds no trace');
  await h.say(C, 'what is in the attic?', { reply: 'A skateboard.' });
  assert.equal(h.w.brain.calls.at(-1).catalog.length, 1, 'Mia sees it');
});
