// A thing that is lent out before it was ever saved ("I lent my drill to Sam" when no drill is saved): it is saved at once
// with who has it since now and NO home place yet, the two-week reminder is set, and a later answer ("in the basement")
// gives it its place without ending the loan. The brain is a fake here (scripts/brain-eval.mjs, the LOAN cases, checks
// the real model); what is tested is the code around it: the place that means a person, the hint in the user message, the
// holder and the empty place in the core, the reply, the reminder, undo, the list, the dashboard and the PDF.
// `npm run test:encrypted` runs all of it against a database with a key. No network, every name is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COPY, handleInbound } from '../src/agent.js';
import { createBrain, validateDecision } from '../src/brain.js';
import { homeSnapshot, moveHomeItem } from '../src/core/dashboard.js';
import { createHomeFor, setMemberName } from '../src/core/homes.js';
import { addItems, catalog, getItem, historyFor, itemTrail, listForExport, moveItem, places, setHolder, undoLast } from '../src/core/items.js';
import { parseLoanPlace } from '../src/core/loan.js';
import { DAY_MS, stillLent } from '../src/core/reminders.js';
import { buildListHtml, collectHomeList } from '../src/home-list.js';
import { sendDueReminders } from '../src/reminders.js';
import { openDb } from '../src/store.js';
import { chatIdFor, decision, makeWorld, memberRowByChat } from './helpers.mjs';

import { SYSTEM } from '../src/core/secret.js';
const A = '+10000000001';
const T0 = Date.UTC(2026, 11, 16, 10); // 16 Dec 2026
const LEND = "I'll ask you about it in 2 weeks.";
const ME = 'Sara';

// ---- the place that means a person ----

test('parseLoanPlace: "held by: Sam", a home place after the first comma, the member themself, and nothing else', () => {
  assert.deepEqual(parseLoanPlace('held by: Sam'), { holder: 'Sam', byMe: false, place: '' });
  assert.deepEqual(parseLoanPlace('  Held By :  Maria  Lopez '), { holder: 'Maria Lopez', byMe: false, place: '' });
  assert.deepEqual(parseLoanPlace('held by: Sam, basement'), { holder: 'Sam', byMe: false, place: 'basement' });
  assert.deepEqual(parseLoanPlace('held by: Sam, basement, top shelf'), { holder: 'Sam', byMe: false, place: 'basement, top shelf' });
  assert.deepEqual(parseLoanPlace('held by: Sam، Keller'), { holder: 'Sam', byMe: false, place: 'Keller' });
  for (const me of ['me', 'Me', 'myself', 'mir', 'moi', 'conmigo', 'معي']) {
    assert.deepEqual(parseLoanPlace(`held by: ${me}`), { holder: null, byMe: true, place: '' }, me);
  }
  assert.deepEqual(parseLoanPlace('held by:'), { holder: null, byMe: false, place: '' }, 'names nobody');
  for (const plain of ['with the laptop', 'garage, top shelf', 'with', 'held by', 'bei Sam', '', null, undefined, 'a held by: Sam']) {
    assert.equal(parseLoanPlace(plain), null, String(plain));
  }
});

const DRILL = { name: 'Cordless drill', description: '', tags: ['drill'], seasonal: null };
const raw = (place, extra = {}) => ({
  lang: 'en',
  reply: 'Noted: Sam has the drill. Where does it normally live at home?',
  actions: [{ type: 'add_items', place, use_photo: false, photo: null, items: [DRILL], ...extra }],
  show_photos: [],
});

test('the brain turns "held by: Sam" into a holder and no place; a home place after the comma is kept', () => {
  const one = (place) => validateDecision(raw(place)).actions[0];
  assert.deepEqual(one('held by: Sam'), { type: 'add_items', place: '', use_photo: false, held: { holder: 'Sam', by_me: false }, items: [{ ...DRILL }] });
  assert.deepEqual([one('held by: Sam, basement').place, one('held by: Sam, basement').held], ['basement', { holder: 'Sam', by_me: false }]);
  assert.deepEqual(one('held by: me').held, { holder: null, by_me: true });
  assert.equal(one('held by: me').place, '');
  assert.equal(one('with the laptop').held, undefined, 'a thing with another thing is an ordinary place');
  assert.equal(one('with the laptop').place, 'with the laptop');
  assert.equal(one('garage').held, undefined);
  assert.equal('held' in one('garage'), false, 'no held key at all for an ordinary save');
});

test('the brain refuses a lend that names nobody or a home place that is no place', () => {
  assert.throws(() => validateDecision(raw('held by:')), { code: 'INVALID_OUTPUT', message: /names no person/ });
  assert.throws(() => validateDecision(raw('held by: Sam, unknown')), { code: 'INVALID_OUTPUT', message: /not a place/ });
});

test('a lend and an ordinary save in one decision, one lend for each person', () => {
  const d = validateDecision({
    lang: 'en',
    reply: 'Noted.',
    actions: [
      { type: 'add_items', place: 'held by: Maria', use_photo: false, photo: null, items: [{ name: 'tent', description: '', tags: [], seasonal: null }] },
      { type: 'add_items', place: 'held by: Tom', use_photo: false, photo: null, items: [{ name: 'big ladder', description: '', tags: [], seasonal: null }] },
      { type: 'add_items', place: 'garage', use_photo: false, photo: null, items: [{ name: 'rope', description: '', tags: [], seasonal: null }] },
    ],
    show_photos: [],
  });
  assert.deepEqual(d.actions.map((a) => [a.place, a.held?.holder ?? null]), [['', 'Maria'], ['', 'Tom'], ['garage', null]]);
});

// ---- what the model is told ----

function fakeClient() {
  const client = { calls: [], messages: { create: async (params) => {
    client.calls.push(params);
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ lang: 'en', reply: 'OK', actions: [{ type: 'none' }], show_photos: [] }) }] };
  } } };
  return client;
}
const userTextFor = async (text, extra = {}) => {
  const client = fakeClient();
  await createBrain({ model: 'm', client, log: () => {} }).think({ text, catalog: [], places: [], ...extra });
  return client.calls[0].messages[0].content.at(-1).text;
};
const NOTE = /LENT OR WITH A PERSON/;

test('the hint is added only to a message that is about lending, in every language, and says the same thing', async () => {
  const lends = [
    'I lent my drill to Sam',
    'I gave the tent to Maria and the big ladder to Tom',
    'Sam has the drill',
    'The charger is with Maria',
    'I took the passports on a trip',
    'Maria borrowed the drill',
    'Ich habe Jonas die Bohrmaschine geliehen',
    'Jonas hat die Bohrmaschine',
    'Die Bohrmaschine ist bei Jonas',
    'Le presté el taladro a Pedro',
    'Pedro tiene el taladro',
    "J'ai prêté la perceuse à Marie",
    'Marie a la perceuse',
    'أعرت المثقاب لسام',
    'المثقاب عند سام',
  ];
  for (const text of lends) assert.match(await userTextFor(text), NOTE, text);
  const others = [
    'I put the bike pump on the second shelf in the garage',
    'where is the drill?',
    'Die Nähmaschine steht im Keller unter der Treppe',
    'the milk is gone',
    'I borrowed a ladder from Tom',
    'Tom lent me the ladder',
    "I've borrowed the ladder",
    'Ich habe mir die Leiter von Tom geliehen',
    'Tom hat mir die Leiter geliehen',
    'Pedro me prestó la escalera',
    "J'ai emprunté une échelle à Tom",
    'استعرت سلما من توم',
    'undo',
  ];
  for (const text of others) assert.doesNotMatch(await userTextFor(text), NOTE, text);
});

test('the system prompt is the same with or without the hint: the hint is part of the message only', async () => {
  const a = fakeClient();
  const b = fakeClient();
  const brainA = createBrain({ model: 'm', client: a, log: () => {} });
  const brainB = createBrain({ model: 'm', client: b, log: () => {} });
  await brainA.think({ text: 'I lent my drill to Sam', catalog: [], places: [] });
  await brainB.think({ text: 'where is the drill?', catalog: [], places: [] });
  assert.deepEqual(a.calls[0].system, b.calls[0].system);
});

test('a thing with no home place is shown to the model as that, never as a dash or as a person', async () => {
  const text = await userTextFor('where is the drill?', {
    catalog: [{ id: 'd1', name: 'Cordless drill', place: '', tags: [], added_by_name: 'Sara', updated_at: T0, held_by: 'Sam', held_since: T0 }],
  });
  const line = text.split('\n').find((l) => l.startsWith('d1 |'));
  assert.match(line, /^d1 \| Cordless drill \| no home place yet \| .* \| with Sam since 2026-12-16$/);
  assert.match(text, /KNOWN PLACES: \(none yet\)/);
});

test('a lend of a thing that is saved already is told to be a set_holder, not an add_items with a person', async () => {
  const replies = [
    { lang: 'en', reply: 'Noted', actions: [{ type: 'add_items', place: 'held by: Sam', use_photo: false, photo: null, items: [{ name: 'Cordless drill', description: '', tags: [], seasonal: null }] }], show_photos: [] },
    { lang: 'en', reply: 'Noted: Sam has the drill.', actions: [{ type: 'set_holder', item_id: 'd1', holder: 'Sam', by_me: false }], show_photos: [] },
  ];
  let n = 0;
  const client = { calls: [], messages: { create: async (params) => {
    client.calls.push(params);
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(replies[Math.min(n++, 1)]) }] };
  } } };
  const catalogRows = [{ id: 'd1', name: 'Cordless drill', place: 'basement', tags: [], added_by_name: 'Sara', updated_at: T0 }];
  const out = await createBrain({ model: 'm', client, log: () => {} }).think({ text: 'I lent the drill to Sam', catalog: catalogRows, places: ['basement'] });
  assert.equal(client.calls.length, 2, 'asked once more');
  assert.match(client.calls[1].messages[0].content.at(-1).text, /use set_holder for it \(the place stays\)/);
  assert.deepEqual(out.actions, [{ type: 'set_holder', item_id: 'd1', holder: 'Sam', by_me: false }]);
});

// ---- the core: a thing with a holder and no place ----

function coreWorld() {
  const db = openDb(':memory:');
  const a = createHomeFor(db, { senderHash: 'hash-a', chatId: 'chat-a', now: T0 });
  const b = createHomeFor(db, { senderHash: 'hash-b', chatId: 'chat-b', now: T0 });
  setMemberName(db, a.member.id, ME);
  const ctx = { home: a.home.id, member: a.member.id };
  const lend = (items, extra = {}) => addItems(db, { ...ctx, place: '', holder: 'Sam', items, now: T0, ...extra }).items;
  return { db, a, b, ctx, lend };
}

const rawRow = (db, id) => db.prepare('SELECT * FROM items WHERE id = ?').get(id);

test('addItems with a holder and no place: saved with who has it since now, an empty place, one add row without a place', () => {
  const w = coreWorld();
  const result = addItems(w.db, { ...w.ctx, place: '', holder: ' Sam ', items: [{ name: 'Cordless drill' }, { name: 'Ladder' }], now: T0 });
  assert.equal(result.items.length, 2);
  for (const item of result.items) {
    const row = rawRow(w.db, item.id);
    assert.deepEqual([row.place, row.held_by, row.held_since, row.created_at, row.updated_at], ['', 'Sam', T0, T0, T0]);
    assert.deepEqual(historyFor(w.db, item.id, SYSTEM).map((h) => [h.action, h.from_place, h.to_place]), [['add', null, null]]);
  }
  assert.equal(result.summary, 'Saved Cordless drill, Ladder, with Sam');
  assert.equal(addItems(w.db, { ...w.ctx, place: '', items: [{ name: 'x' }], now: T0 }).items.length, 0, 'no place and nobody: still refused');
  assert.equal(addItems(w.db, { ...w.ctx, place: '   ', items: [{ name: 'x' }], now: T0 }).items.length, 0);
});

test('with a home place and a holder: the place is kept and somebody has it', () => {
  const w = coreWorld();
  const [drill] = addItems(w.db, { ...w.ctx, place: 'basement', holder: 'Sam', items: [{ name: 'Cordless drill' }], now: T0 }).items;
  assert.deepEqual([drill.place, drill.held_by, drill.held_since], ['basement', 'Sam', T0]);
  assert.deepEqual(historyFor(w.db, drill.id, SYSTEM).map((h) => h.to_place), ['basement']);
});

test('the catalog, the place list and the export: an empty place is no place, and the holder is there', () => {
  const w = coreWorld();
  const [drill] = w.lend([{ name: 'Cordless drill' }]);
  addItems(w.db, { ...w.ctx, place: 'garage, top shelf', items: [{ name: 'Tent' }], now: T0 + 1 });
  assert.deepEqual(places(w.db, w.a.home.id, SYSTEM), ['garage, top shelf']);
  const line = catalog(w.db, w.a.home.id, SYSTEM).find((c) => c.id === drill.id);
  assert.deepEqual([line.place, line.held_by, line.held_since], ['', 'Sam', new Date(T0).toISOString()]);
  const exported = listForExport(w.db, w.a.home.id).find((e) => e.id === drill.id);
  assert.deepEqual([exported.place, exported.held_by, exported.held_since], ['', 'Sam', T0]);
});

test('an answer with a place gives the thing its place and it stays with the holder, since the same day', () => {
  const w = coreWorld();
  const [drill] = w.lend([{ name: 'Cordless drill' }]);
  const moved = moveItem(w.db, { ...w.ctx, itemId: drill.id, newPlace: 'basement', now: T0 + 5 * DAY_MS });
  assert.deepEqual([moved.place, moved.held_by], ['basement', 'Sam']);
  const now = getItem(w.db, w.a.home.id, drill.id, SYSTEM);
  assert.deepEqual([now.place, now.held_by, now.held_since], ['basement', 'Sam', T0]);
  assert.deepEqual(historyFor(w.db, drill.id, SYSTEM).map((h) => [h.action, h.from_place, h.to_place]), [['add', null, null], ['move', null, 'basement']]);
  // from now on it is an ordinary thing with a place: a move ends the loan, as before
  moveItem(w.db, { ...w.ctx, itemId: drill.id, newPlace: 'garage', now: T0 + 6 * DAY_MS });
  assert.equal(getItem(w.db, w.a.home.id, drill.id, SYSTEM).held_by, null);
});

test('saving the same thing again at a place does the same (the model may answer with add_items), no second entry', () => {
  const w = coreWorld();
  const [drill] = w.lend([{ name: 'Cordless drill' }]);
  const again = addItems(w.db, { ...w.ctx, place: 'basement', items: [{ name: 'cordless drill' }], now: T0 + DAY_MS });
  assert.equal(again.items.length, 1);
  assert.equal(again.items[0].id, drill.id);
  const row = rawRow(w.db, drill.id);
  assert.deepEqual([row.place, row.held_by, row.held_since], ['basement', 'Sam', T0]);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM items').get().n, 1);
});

test('saved as lent a second time, the holder is the new one; the same holder changes nothing', () => {
  const w = coreWorld();
  const [drill] = w.lend([{ name: 'Cordless drill' }]);
  addItems(w.db, { ...w.ctx, place: '', holder: 'sam', items: [{ name: 'Cordless drill' }], now: T0 + DAY_MS });
  assert.equal(getItem(w.db, w.a.home.id, drill.id, SYSTEM).held_since, T0, 'the same holder: the first date stays');
  addItems(w.db, { ...w.ctx, place: '', holder: 'Maria', items: [{ name: 'Cordless drill' }], now: T0 + 2 * DAY_MS });
  const row = getItem(w.db, w.a.home.id, drill.id, SYSTEM);
  assert.deepEqual([row.held_by, row.held_since], ['Maria', T0 + 2 * DAY_MS]);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM items').get().n, 1);
});

test('two homes never meet: a thing with no place in one home is not found by a save in the other', () => {
  const w = coreWorld();
  const [drill] = w.lend([{ name: 'Cordless drill' }]);
  const other = addItems(w.db, { home: w.b.home.id, member: w.b.member.id, place: 'shed', items: [{ name: 'Cordless drill' }], now: T0 + DAY_MS });
  assert.notEqual(other.items[0].id, drill.id);
  assert.deepEqual([getItem(w.db, w.a.home.id, drill.id, SYSTEM).place, getItem(w.db, w.a.home.id, drill.id, SYSTEM).held_by], ['', 'Sam']);
});

test('back with no place: the mark ends and the thing has no place and nobody, the name is still there; undo puts Sam back', () => {
  const w = coreWorld();
  const [drill] = w.lend([{ name: 'Cordless drill' }]);
  const back = setHolder(w.db, { ...w.ctx, itemId: drill.id, holder: null, now: T0 + DAY_MS });
  assert.deepEqual([back.place, back.held_by], ['', null]);
  assert.equal(getItem(w.db, w.a.home.id, drill.id, SYSTEM).held_since, null);
  assert.equal(undoLast(w.db, { ...w.ctx, now: T0 + DAY_MS }).ok, true);
  assert.deepEqual([getItem(w.db, w.a.home.id, drill.id, SYSTEM).held_by, getItem(w.db, w.a.home.id, drill.id, SYSTEM).held_since], ['Sam', T0]);
});

test('undo of a lend removes the thing completely; undo of the first place puts it back to none and keeps the holder', () => {
  const w = coreWorld();
  const group = { ...w.ctx };
  const [drill] = addItems(w.db, { ...group, place: '', holder: 'Sam', items: [{ name: 'Cordless drill' }], now: T0 }).items;
  const undone = undoLast(w.db, { ...group, now: T0 + 1 });
  assert.equal(undone.ok, true);
  assert.equal(undone.names, 'Cordless drill');
  assert.equal(getItem(w.db, w.a.home.id, drill.id, SYSTEM), null);
  assert.equal(catalog(w.db, w.a.home.id, SYSTEM).length, 0);

  const [again] = addItems(w.db, { ...group, place: '', holder: 'Sam', items: [{ name: 'Ladder' }], now: T0 + 2 }).items;
  moveItem(w.db, { ...group, itemId: again.id, newPlace: 'shed', now: T0 + 3 });
  undoLast(w.db, { ...group, now: T0 + 4 });
  const row = getItem(w.db, w.a.home.id, again.id, SYSTEM);
  assert.deepEqual([row.place, row.held_by, row.held_since], ['', 'Sam', T0 + 2]);
});

test('the history of a thing with no place says nothing about where it was put', () => {
  const w = coreWorld();
  const [drill] = w.lend([{ name: 'Cordless drill' }]);
  assert.equal(itemTrail(w.db, w.a.home.id, drill.id, SYSTEM).last, null);
  moveItem(w.db, { ...w.ctx, itemId: drill.id, newPlace: 'basement', now: T0 + DAY_MS });
  const trail = itemTrail(w.db, w.a.home.id, drill.id, SYSTEM);
  assert.deepEqual([trail.last.action, trail.last.from], ['move', null]);
});

// ---- the whole app with a fake brain ----

async function loanWorld(t, { name = ME } = {}) {
  const w = await makeWorld();
  t.after(w.cleanup);
  w.clock.t = T0;
  await w.send(A, 'START');
  const member = () => memberRowByChat(w.db, chatIdFor(A));
  setMemberName(w.db, member().id, name);
  const home = () => member().home_id;
  const lentItem = (item, place = '', holder = 'Sam') => ({ type: 'add_items', place, use_photo: false, held: { holder, by_me: false }, items: [item] });
  const say = async (text, partial = {}, msg = {}) => {
    w.brain.next = decision(partial);
    try {
      return await w.send(A, text, msg);
    } finally {
      w.brain.next = decision();
    }
  };
  const textOf = (r) => r.parts[0].value;
  const things = () => w.db.prepare('SELECT * FROM items ORDER BY rowid').all();
  const rows = () => w.db.prepare('SELECT * FROM reminders ORDER BY id').all();
  return { w, member, home, lentItem, say, textOf, things, rows };
}

test('"I lent my drill to Sam" with no drill saved: saved with Sam since now, the reminder, and the one question', async (t) => {
  const s = await loanWorld(t);
  const reply = await s.say('I lent my drill to Sam', {
    reply: 'Noted: Sam has the drill. Where does it normally live at home?',
    actions: [s.lentItem({ name: 'drill' })],
  });
  assert.equal(s.textOf(reply), `Noted: Sam has the drill. Where does it normally live at home?\n\n${LEND}`);
  const [drill] = s.things();
  assert.deepEqual([drill.name, drill.place, drill.held_by, drill.held_since], ['drill', '', 'Sam', T0]);
  assert.equal(s.rows().length, 1);
  assert.deepEqual([s.rows()[0].item_id, s.rows()[0].held_since, s.rows()[0].due_at], [drill.id, T0, T0 + 14 * DAY_MS]);
  assert.equal(s.rows()[0].member_id, s.member().id);
  assert.equal(stillLent(s.w.db, s.rows()[0]).id, drill.id);
});

test('the reply of a model that forgot the question gets it from the app, once, in the language of the reply', async (t) => {
  const s = await loanWorld(t);
  const reply = await s.say('I lent my drill to Sam', { reply: 'Noted: Sam has the drill.', actions: [s.lentItem({ name: 'drill' })] });
  assert.equal(s.textOf(reply), `Noted: Sam has the drill. Where is drill usually kept at home?\n\n${LEND}`);
  const de = await s.say('Ich habe Jonas die Leiter geliehen', { lang: 'de', reply: 'Notiert: Jonas hat die Leiter.', actions: [s.lentItem({ name: 'Leiter' }, '', 'Jonas')] });
  assert.match(s.textOf(de), /^Notiert: Jonas hat die Leiter\. Wo hast du Leiter zu Hause normalerweise\?\n\n/);
});

test('a reply that asks nothing is not asked for twice, and a place said in the message means no question at all', async (t) => {
  const s = await loanWorld(t);
  const placed = await s.say('I lent the drill from the basement to Sam', { reply: 'Noted: Sam has the drill.', actions: [s.lentItem({ name: 'drill' }, 'basement')] });
  assert.equal(s.textOf(placed), `Noted: Sam has the drill.\n\n${LEND}`, 'the place is known: nothing to ask');
  assert.deepEqual([s.things()[0].place, s.things()[0].held_by], ['basement', 'Sam']);
});

test('several things and several people in one message: each saved with its own holder, one reminder each', async (t) => {
  const s = await loanWorld(t);
  const reply = await s.say('I gave the tent to Maria and the big ladder to Tom', {
    reply: 'Noted: Maria has the tent and Tom has the big ladder. Where do they normally live at home?',
    actions: [s.lentItem({ name: 'tent' }, '', 'Maria'), s.lentItem({ name: 'big ladder' }, '', 'Tom')],
  });
  assert.deepEqual(s.things().map((i) => [i.name, i.held_by, i.place]), [['tent', 'Maria', ''], ['big ladder', 'Tom', '']]);
  assert.equal(s.rows().length, 2);
  assert.match(s.textOf(reply), /Where do they normally live at home\?\n\nI'll ask you about them in 2 weeks\.$/);
});

test('"I have the drill" for a thing nobody saved: the member holds it, and there is no reminder for oneself', async (t) => {
  const s = await loanWorld(t);
  const reply = await s.say('I have the drill', {
    reply: 'Noted: you have the drill. Where does it normally live at home?',
    actions: [{ type: 'add_items', place: '', use_photo: false, held: { holder: null, by_me: true }, items: [{ name: 'drill' }] }],
  });
  assert.equal(s.things()[0].held_by, ME);
  assert.equal(s.rows().length, 0);
  assert.doesNotMatch(s.textOf(reply), /ask you about/);
});

test('"in the basement" right after the lend: the thing gets its place and stays with Sam, the reminder stands', async (t) => {
  const s = await loanWorld(t);
  await s.say('I lent my drill to Sam', { reply: 'Noted: Sam has the drill. Where does it normally live at home?', actions: [s.lentItem({ name: 'drill' })] });
  s.w.clock.t = T0 + 60_000;
  const id = s.things()[0].id;
  const reply = await s.say('in the basement', { reply: 'Got it: the drill belongs in the basement.', actions: [{ type: 'move_item', item_id: id, new_place: 'basement' }] });
  assert.equal(s.textOf(reply), 'Got it: the drill belongs in the basement.', 'no second reminder sentence');
  const row = getItem(s.w.db, s.home(), id, SYSTEM);
  assert.deepEqual([row.place, row.held_by, row.held_since], ['basement', 'Sam', T0]);
  assert.equal(s.rows().length, 1);
  assert.equal(stillLent(s.w.db, s.rows()[0]).id, id, 'the reminder still finds its loan');
  // and the model gets it as it is: a place, and Sam
  const line = s.w.brain.calls.at(-1).catalog.find((c) => c.id === id);
  assert.deepEqual([line.place, line.held_by], ['', 'Sam']);
});

test('the same answer as an add_items at the place: no second drill', async (t) => {
  const s = await loanWorld(t);
  await s.say('I lent my drill to Sam', { actions: [s.lentItem({ name: 'drill' })] });
  s.w.clock.t = T0 + 60_000;
  await s.say('in the basement', { reply: 'Saved: the drill is in the basement.', actions: [{ type: 'add_items', place: 'basement', use_photo: false, items: [{ name: 'Drill' }] }] });
  assert.equal(s.things().length, 1);
  assert.deepEqual([s.things()[0].place, s.things()[0].held_by], ['basement', 'Sam']);
});

test('"where is the drill?" and "who has our things?": the model gets the item with Sam and no place', async (t) => {
  const s = await loanWorld(t);
  await s.say('I lent my drill to Sam', { actions: [s.lentItem({ name: 'drill' })] });
  s.w.clock.t = T0 + 3 * DAY_MS;
  await s.say('where is the drill?', { reply: 'Sam has the drill since 16 Dec.' });
  const line = s.w.brain.calls.at(-1).catalog[0];
  assert.deepEqual([line.name, line.place, line.held_by, line.held_since], ['drill', '', 'Sam', new Date(T0).toISOString()]);
  assert.deepEqual(s.w.brain.calls.at(-1).places, [], 'no place of its own in KNOWN PLACES');
});

test('"the drill is back" with no place known: the mark ends and the app asks where it is; with a place in the same message it does not', async (t) => {
  const s = await loanWorld(t);
  await s.say('I lent my drill to Sam', { actions: [s.lentItem({ name: 'drill' })] });
  s.w.clock.t = T0 + DAY_MS;
  const id = s.things()[0].id;
  const back = await s.say('the drill is back', { reply: 'Good, the drill is back.', actions: [{ type: 'set_holder', item_id: id, holder: null, by_me: false }] });
  assert.equal(s.textOf(back), 'Good, the drill is back. Where is drill usually kept at home?');
  assert.deepEqual([s.things()[0].held_by, s.things()[0].place], [null, '']);

  // a thing with a place that comes back needs no question
  s.w.clock.t = T0 + 2 * DAY_MS;
  await s.say('I lent my ladder to Sam', { actions: [s.lentItem({ name: 'ladder' }, 'shed')] });
  const ladder = s.things().find((i) => i.name === 'ladder');
  s.w.clock.t = T0 + 3 * DAY_MS;
  const ok = await s.say('the ladder is back', { reply: 'Good, the ladder is back.', actions: [{ type: 'set_holder', item_id: ladder.id, holder: null, by_me: false }] });
  assert.equal(s.textOf(ok), 'Good, the ladder is back.');

  // back and the place in one decision: set_holder, then move_item: no question
  s.w.clock.t = T0 + 4 * DAY_MS;
  await s.say('I lent the rope to Sam', { actions: [s.lentItem({ name: 'rope' })] });
  const rope = s.things().find((i) => i.name === 'rope');
  s.w.clock.t = T0 + 5 * DAY_MS;
  const both = await s.say('the rope is back, I put it in the cellar', {
    reply: 'Noted: the rope is in the cellar.',
    actions: [{ type: 'set_holder', item_id: rope.id, holder: null, by_me: false }, { type: 'move_item', item_id: rope.id, new_place: 'cellar' }],
  });
  assert.equal(s.textOf(both), 'Noted: the rope is in the cellar.');
  assert.deepEqual([getItem(s.w.db, s.home(), rope.id, SYSTEM).place, getItem(s.w.db, s.home(), rope.id, SYSTEM).held_by], ['cellar', null]);
});

test('"undo" right after the lend removes it completely, the reminder goes quietly', async (t) => {
  const s = await loanWorld(t);
  await s.say('I lent my drill to Sam', { actions: [s.lentItem({ name: 'drill' })] });
  assert.equal(s.rows().length, 1);
  s.w.clock.t = T0 + 30_000;
  const undone = await s.w.send(A, 'undo');
  assert.equal(s.textOf(undone), 'Undone: Saved drill, with Sam.');
  assert.equal(catalog(s.w.db, s.home(), SYSTEM).length, 0);
  const sent = [];
  s.w.clock.t = T0 + 14 * DAY_MS + 60_000;
  await sendDueReminders({ db: s.w.db, send: async (chat, parts) => sent.push(parts), now: s.w.clock.t, log: () => {} });
  assert.equal(sent.length, 0, 'nothing is asked about a thing that was never there');
  assert.equal(s.rows().length, 0);
});

test('the reminder after two weeks names the thing and Sam, and asks if it is back', async (t) => {
  const s = await loanWorld(t);
  await s.say('I lent my drill to Sam', { actions: [s.lentItem({ name: 'drill' })] });
  const sent = [];
  s.w.clock.t = T0 + 14 * DAY_MS + 60_000;
  const out = await sendDueReminders({ db: s.w.db, send: async (chat, parts) => sent.push(parts[0].value), now: s.w.clock.t, log: () => {} });
  assert.equal(out.sent, 1);
  assert.match(sent[0], /Sam has had the drill for 2 weeks\. Back home yet\?/);
});

test('"I can\'t find the drill" for a thing with no place: who has it, nothing about a place; with nobody, that no place is saved', async (t) => {
  const s = await loanWorld(t);
  await s.say('I lent my drill to Sam', { actions: [s.lentItem({ name: 'drill' })] });
  const id = s.things()[0].id;
  s.w.clock.t = T0 + 2 * DAY_MS;
  const held = s.textOf(await s.say("I can't find the drill", { actions: [{ type: 'trace_item', item_id: id }] }));
  assert.match(held, /Sam has had it since 16 Dec\./);
  assert.doesNotMatch(held, /should be in|put it there|moved it/);
  await s.say('the drill is back', { actions: [{ type: 'set_holder', item_id: id, holder: null, by_me: false }] });
  const free = s.textOf(await s.say("I can't find the drill", { actions: [{ type: 'trace_item', item_id: id }] }));
  assert.match(free, /I don't have a place saved for drill yet\./);
});

test('the web sandbox: saved as lent too, but no reminder and no reminder sentence', async (t) => {
  const s = await loanWorld(t);
  const reply = await s.say('I lent my drill to Sam', { reply: 'Noted: Sam has the drill.', actions: [s.lentItem({ name: 'drill' })] }, { service: 'web', chatId: undefined });
  assert.doesNotMatch(s.textOf(reply), /ask you about/);
  assert.equal(s.rows().length, 0);
  assert.equal(s.things()[0].held_by, 'Sam');
});

test('a new member whose first message is a lend gets the where question and not also the question for a name', async (t) => {
  const w = await makeWorld(undefined, { askNames: true });
  t.after(w.cleanup);
  w.clock.t = T0;
  w.brain.next = decision({ reply: 'Noted: Sam has the drill.', actions: [{ type: 'add_items', place: '', use_photo: false, held: { holder: 'Sam', by_me: false }, items: [{ name: 'drill' }] }] });
  const reply = await w.send('+10000000007', 'I lent my drill to Sam');
  const text = reply.parts[0].value;
  assert.match(text, /Where is drill usually kept at home\?/);
  assert.doesNotMatch(text, new RegExp(COPY.nameAsk.en.slice(0, 20)));
});

test('the dashboard and the list: no place given, Sam since the day, and not counted as a place', async () => {
  const w = coreWorld();
  const [drill] = w.lend([{ name: 'Cordless drill' }]);
  addItems(w.db, { ...w.ctx, place: 'garage', items: [{ name: 'Tent' }], now: T0 + 1 });
  const snap = homeSnapshot(w.db, { homeId: w.a.home.id, memberId: w.a.member.id, now: T0 + DAY_MS });
  const item = snap.items.find((i) => i.id === drill.id);
  assert.deepEqual([item.place, item.held_by, item.held_since], ['', 'Sam', T0]);

  const list = await collectHomeList(w.db, w.a.home.id, {});
  list.brand = { logo: null, font: null };
  assert.equal(list.counts.places, 1, 'a thing with no place is no place');
  const html = buildListHtml(list, { lang: 'en', now: T0 + DAY_MS });
  assert.ok(html.includes('No place given'));
  assert.ok(html.includes('With ⁨Sam⁩ since '));
  assert.doesNotMatch(html, /held by/i);
});

test('carried into a room by hand on the live map, it is back; undo gives it to Sam again, with no place', () => {
  const w = coreWorld();
  const [drill] = w.lend([{ name: 'Cordless drill' }]);
  const ids = { homeId: w.a.home.id, ownerId: w.a.member.id, itemId: drill.id };
  assert.equal(moveHomeItem(w.db, { ...ids, place: 'garage', from: '', now: T0 + 1 }).ok, true);
  const now = getItem(w.db, w.a.home.id, drill.id, SYSTEM);
  assert.deepEqual([now.place, now.held_by], ['garage', null]);
  assert.equal(undoLast(w.db, { ...w.ctx, now: T0 + 2 }).ok, true);
  const again = getItem(w.db, w.a.home.id, drill.id, SYSTEM);
  assert.deepEqual([again.place, again.held_by, again.held_since], ['', 'Sam', T0]);
});

test('the dashboard page shows an empty place as "No place given"', async () => {
  const { readFile } = await import('node:fs/promises');
  const html = await readFile(new URL('../public/home.html', import.meta.url), 'utf8');
  assert.ok(html.includes("g.place || 'No place given'"));
});

test('every fixed text the loan adds exists in the five languages, with the name in it and no dash', () => {
  for (const name of ['whereHome', 'trailNoPlace']) {
    for (const lang of ['en', 'ar', 'de', 'es', 'fr']) {
      const text = COPY[name][lang]('Cordless drill');
      assert.ok(text.includes('Cordless drill'), `${name}.${lang}`);
      assert.doesNotMatch(text, /[\u2013\u2014]/);
    }
  }
  assert.equal(typeof handleInbound, 'function');
});
