// Small answers that were valid and still wrong (found by hand on 2026-12-15): one of several chargers moved without
// asking, a reply in another language, an "unidentified item" from a blank photo, the same thing saved twice, a fact
// ("the box says FRAGILE") that was confirmed and not kept, "my room" read by somebody else. First the second look the
// app takes at an answer of the model (a fake one here), then what is kept in the database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBrain, validateDecision } from '../src/brain.js';
import { createHomeFor, joinHome, setMemberName } from '../src/core/homes.js';
import { addItems, addNote, catalog, countItems, getItem, insertPhoto, lastAction, setHolder, undoLast } from '../src/core/items.js';
import { openDb } from '../src/store.js';
import { decision, makeWorld } from './helpers.mjs';

import { SYSTEM } from '../src/core/secret.js';
const row = (id, name, place, extra = {}) => ({ id, name, description: '', place, tags: [], seasonal: null, added_by_name: 'Sara', updated_at: '2026-11-02T10:00:00.000Z', ...extra });
const CHARGERS = [
  row('c1', 'phone charger', 'hallway, drawer'),
  row('c2', 'laptop charger', 'living room, desk'),
  row('c3', 'camera charger', 'attic, box 2', { added_by_name: 'Omar' }),
  row('d1', 'drill', 'garage, shelf', { held_by: 'Maria', held_since: '2026-11-03T10:00:00.000Z' }),
  row('d2', 'drill bits', 'garage, drawer'),
  row('l1', 'Christmas lights', 'garage, top shelf', { tags: ['christmas', 'lights'] }),
];
const ASK = { lang: 'en', reply: 'Which one do you mean?', actions: [{ type: 'none' }], show_photos: [] };
const answer = (action, extra = {}) => ({ lang: 'en', reply: 'Done.', actions: [action], show_photos: [], ...extra });
const thing = (name, tags = []) => ({ name, description: '', tags, seasonal: null, count: null });
const add = (place, ...items) => ({ type: 'add_items', place, use_photo: false, photo: null, items });

/** Runs one message through the brain: the model answers `first`, then `second`. Tells how often it was asked and why. */
async function ask(text, first, { second = ASK, catalog: rows = CHARGERS, ...input } = {}) {
  const notes = [];
  let n = 0;
  const client = {
    messages: {
      create: async (params) => {
        n++;
        if (n > 1) notes.push(params.messages[0].content.at(-1).text);
        return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(n === 1 ? first : second) }], usage: {} };
      },
    },
  };
  const brain = createBrain({ apiKey: 'k', model: 'test-model', client, log: () => {}, sleep: async () => {} });
  const d = await brain.think({ text, catalog: rows, places: [...new Set(rows.map((r) => r.place))], memberName: 'Tom', ...input });
  return { asked: n, note: notes[0] ?? '', types: d.actions.map((a) => a.type), reply: d.reply };
}

const move = (id, to) => answer({ type: 'move_item', item_id: id, new_place: to });

// ---- which one? ----

test('one of several things with the same name is never picked in silence: the model is told which ones fit', async () => {
  const r = await ask('move the charger to the office', move('c1', 'office'));
  assert.deepEqual([r.asked, r.types], [2, ['none']]);
  assert.match(r.note, /several saved things equally well: "phone charger" \(hallway, drawer\), "laptop charger" \(living room, desk\), "camera charger" \(attic, box 2\)/);
  assert.match(r.note, /use none and ask which one/);
  // the same for a delete, a rename, a holder, a number and a note
  for (const action of [
    { type: 'delete_item', item_id: 'c2' },
    { type: 'rename_item', item_id: 'c2', new_name: 'old charger' },
    { type: 'set_holder', item_id: 'c2', holder: 'Kim', by_me: false },
    { type: 'set_count', item_id: 'c2', count: 2 },
    { type: 'add_note', item_id: 'c2', note: 'broken' },
  ]) assert.equal((await ask('the charger is something', answer(action))).asked, 2, action.type);
});

test('a message that does say which one is done at once', async () => {
  const once = async (text, first, extra) => assert.equal((await ask(text, first, extra)).asked, 1, text);
  await once('move the laptop charger to the office', move('c2', 'office')); // its own word
  await once('move the charger from the attic to the office', move('c3', 'office')); // its place
  await once("move Omar's charger to the office", move('c3', 'office')); // who saved it
  await once('the drill is in the cellar', move('d1', 'cellar')); // the exact name, not the drill bits
  await once('move it to the office', move('c1', 'office')); // no name at all: the last thing they talked about
  await once('no, the charger is in the office', move('c2', 'office'), { lastAction: { summary: 'Saved laptop charger in living room, desk' } });
  await once('move the charger to the office', move('c1', 'office'), { catalog: CHARGERS.filter((c) => c.id !== 'c2' && c.id !== 'c3') });
  await once('move all the chargers to the office', { ...move('c1', 'office'), actions: ['c1', 'c2', 'c3'].map((id) => ({ type: 'move_item', item_id: id, new_place: 'office' })) });
});

test('the one that is out is the one that comes back, and a twin at the same place is not a question', async () => {
  const twoDrills = [row('x1', 'red drill', 'garage', { held_by: 'Maria', held_since: '2026-11-03T10:00:00.000Z' }), row('x2', 'blue drill', 'garage')];
  const back = answer({ type: 'set_holder', item_id: 'x1', holder: null, by_me: false });
  assert.equal((await ask('the drill is back', back, { catalog: twoDrills })).asked, 1);
  const twins = [row('y1', 'lamp', 'cellar'), row('y2', 'lamp', 'cellar')];
  assert.equal((await ask('move the lamp to the hall', move('y1', 'hall'), { catalog: twins })).asked, 1);
});

// ---- already saved somewhere else ----

test('a thing that is saved somewhere else has moved: an answer that saves it a second time is questioned', async () => {
  const second = move('l1', 'garage, Christmas box');
  const r = await ask('the Christmas lights are in the Christmas box in the garage', answer(add('garage, Christmas box', thing('Christmas lights'))), { second });
  assert.deepEqual([r.asked, r.types], [2, ['move_item']]);
  assert.match(r.note, /"Christmas lights" looks like "Christmas lights" \(id l1\), saved at "garage, top shelf"/);
  // in another language the search words tell
  const de = { lang: 'de', reply: 'Gespeichert.' };
  const r2 = await ask('die Lichterkette ist im Keller', { ...answer(add('Keller', thing('Lichterkette', ['lights', 'christmas']))), ...de }, { second: { ...second, ...de } });
  assert.equal(r2.asked, 2);
  // another thing, or the same thing that the answer moves already: nothing to ask
  assert.equal((await ask('the Christmas baubles are in the cellar', answer(add('cellar', thing('Christmas baubles', ['christmas', 'baubles']))))).asked, 1);
  const both = { ...second, actions: [add('garage, Christmas box', thing('tree stand')), second.actions[0]] };
  assert.equal((await ask('the Christmas lights and the tree stand are in the Christmas box in the garage', both)).asked, 1);
});

test('a numbered box nobody mentioned is questioned', async () => {
  const rows = [row('a', 'baubles', 'attic, box 3')];
  const wrong = answer(add('attic, box 3', thing('star')));
  const r = await ask('I put the star in the Christmas box', wrong, { catalog: rows, second: answer(add('Christmas box', thing('star'))) });
  assert.equal(r.asked, 2);
  assert.match(r.note, /does not name "attic, box 3"/);
  assert.equal((await ask('I put the star in box 3', wrong, { catalog: rows })).asked, 1);
  assert.equal((await ask('and the star too', wrong, { catalog: rows, lastAction: { summary: 'Saved baubles in attic, box 3' } })).asked, 1);
});

// ---- the language of the reply ----

test('a reply in another language than the message is answered again, once', async () => {
  const german = { lang: 'de', reply: 'Das Zelt ist auf dem Dachboden und nicht in der Garage.', actions: [{ type: 'none' }], show_photos: [] };
  const english = { ...ASK, reply: 'The tent is in the attic.' };
  const r = await ask('where is the tent?', german, { second: english });
  assert.deepEqual([r.asked, r.reply], [2, english.reply]);
  assert.match(r.note, /MESSAGE is written in "en"/);
  assert.equal((await ask('where is the tent?', { ...german, lang: 'en' }, { second: english })).asked, 2, 'lang says English, the words are German');
  assert.equal((await ask('where is the tent?', german, { second: german })).reply, german.reply, 'the second answer is taken as it is');
});

test('the language check leaves alone what it cannot judge', async () => {
  const once = async (text, lang, reply) => assert.equal((await ask(text, { ...ASK, lang, reply })).asked, 1, text);
  await once('wo ist das Zelt?', 'de', 'Das Zelt ist auf dem Dachboden.');
  await once('tent', 'de', 'Das Zelt ist auf dem Dachboden.'); // one word says nothing about the language
  await once('waar is de tent?', 'nl', 'De tent is op zolder.'); // a language this check does not know
  await once('where is it?', 'en', 'It is at "الرف العلوي" in the garage.'); // a saved name inside an English reply
});

// ---- nothing recognised ----

test('a dish idea with a staple nobody saved, or one that is used up, is answered again, once', async () => {
  const food = [row('f1', 'Eggs', 'fridge', { count: 0 }), row('f2', 'Tomatoes', 'fridge'), row('p1', 'Spaghetti', 'pantry'), row('s1', 'Rice', 'shopping list')];
  const say = (reply, lang = 'en') => ({ lang, reply, actions: [{ type: 'none' }], show_photos: [] });
  const good = say('Spaghetti with tomato sauce (spaghetti, tomatoes).');
  const what = 'What can I cook with what we have?';
  const cheese = await ask(what, say('A cheese and tomato toast.'), { second: good, catalog: food });
  assert.deepEqual([cheese.asked, cheese.reply], [2, good.reply]);
  assert.match(cheese.note, /names cheese, which they do not have at home/);
  assert.match((await ask(what, say('An omelette with rice.'), { second: good, catalog: food })).note, /names rice, eggs,/, 'used up, and still to buy');
  assert.equal((await ask('Was kann ich heute kochen?', say('Reis mit Tomaten.', 'de'), { second: good, catalog: food })).asked, 2);
  // named because it is missing: that is no idea for a dish
  for (const reply of ['Only sauces are saved. Without rice or eggs I can\'t name a dish.', 'Tell me when you have eggs, rice or chicken.', 'Tomato soup (tomatoes, salt). If you have eggs, I know more.'])
    assert.equal((await ask(what, say(reply), { second: good, catalog: food })).asked, 1, reply);
  assert.equal((await ask(what, say('Fried rice (rice, tomatoes). Tomato soup (tomatoes).'), { second: good, catalog: food })).asked, 2);
  // pasta is there under another name; a recipe they ask for may name what has to be bought; no food saved: nothing to check
  assert.equal((await ask(what, good, { catalog: food })).asked, 1);
  assert.equal((await ask('recipe for pancakes', say('First buy eggs. Mix eggs, flour and milk.'), { catalog: food })).asked, 1);
  assert.equal((await ask(what, say('No food is saved yet. Tell me about eggs, rice and pasta.'), { catalog: [] })).asked, 1);
});

test('"unidentified item" is not a thing, in any wording; a real name with such a word is', () => {
  const save = (name) => validateDecision(answer({ type: 'add_items', place: 'cellar', use_photo: true, photo: null, items: [thing(name)] }), new Set());
  for (const name of ['unidentified item', 'Unknown object', 'an unclear thing', 'blank image', 'unidentified', 'unbekannter Gegenstand', 'nicht erkennbares Objekt', 'objeto no identificado', 'objet non identifié', 'غرض غير معروف']) {
    assert.throws(() => save(name), (err) => err.code === 'INVALID_OUTPUT' && /is not a thing/.test(err.message), name);
  }
  for (const name of ['unknown cable adapter', 'blank notebook', 'blank CDs', 'picture frame', 'box of things']) assert.equal(save(name).actions[0].items[0].name, name);
});

// ---- notes ----

test('add_note: checked like every action, and the model sees the fact the next time', async () => {
  const known = new Set(['c1']);
  const d = validateDecision(answer({ type: 'add_note', item_id: 'c1', note: ' needs a\n new cable ' }), known);
  assert.deepEqual(d.actions, [{ type: 'add_note', item_id: 'c1', note: 'needs a new cable' }]);
  assert.throws(() => validateDecision(answer({ type: 'add_note', item_id: 'zz', note: 'x' }), known), { code: 'INVALID_OUTPUT' });
  assert.throws(() => validateDecision(answer({ type: 'add_note', item_id: 'c1', note: ' ' }), known), { code: 'INVALID_OUTPUT' });
});

function home() {
  const db = openDb(':memory:');
  const a = createHomeFor(db, { senderHash: 'hash-a', chatId: 'chat-a' });
  const ctx = { home: a.home.id, member: a.member.id };
  const save = (place, item, extra = {}) => addItems(db, { ...ctx, place, items: [typeof item === 'string' ? { name: item } : item], ...extra }).items[0];
  return { db, a, ctx, save };
}

test('a note goes after the description, is kept once, undo takes it away, and another home cannot add one', () => {
  const { db, a, ctx, save } = home();
  const box = save('attic', { name: 'Christmas box', description: 'red lid' });
  assert.equal(addNote(db, { ...ctx, itemId: box.id, note: 'says FRAGILE' }).description, 'red lid; says FRAGILE');
  assert.equal(addNote(db, { ...ctx, itemId: box.id, note: 'Says  fragile' }).description, 'red lid; says FRAGILE', 'the same fact twice');
  assert.equal(lastAction(db, a.member.id, a.home.id, SYSTEM).summary, 'Note on Christmas box: says FRAGILE');
  assert.equal(catalog(db, a.home.id, SYSTEM)[0].description, 'red lid; says FRAGILE');
  assert.equal(undoLast(db, ctx).ok, true);
  assert.equal(getItem(db, a.home.id, box.id, SYSTEM).description, 'red lid');
  const other = createHomeFor(db, { senderHash: 'hash-b', chatId: 'chat-b' });
  assert.equal(addNote(db, { home: other.home.id, member: other.member.id, itemId: box.id, note: 'mine now' }), null);
  for (let i = 0; i < 12; i++) addNote(db, { ...ctx, itemId: box.id, note: `fact ${i} ${'x'.repeat(60)}` });
  const long = getItem(db, a.home.id, box.id, SYSTEM).description;
  assert.ok(long.length <= 500 && long.includes('fact 11') && !long.includes('red lid'), 'the oldest facts go first');
});

// ---- saved twice ----

test('the same thing saved again at the same place is one entry', () => {
  const { db, a, ctx, save } = home();
  const first = save('Cellar, shelf', 'Drill');
  const again = save('cellar,  shelf', { name: 'drill', description: 'blue', count: 2 });
  assert.equal(again.id, first.id);
  assert.equal(countItems(db, a.home.id, SYSTEM), 1);
  assert.deepEqual([again.name, again.description, again.count], ['Drill', 'blue', 2]);
  assert.equal(undoLast(db, ctx).ok, true);
  const back = getItem(db, a.home.id, first.id, SYSTEM);
  assert.deepEqual([back.description, back.count], ['', null], 'undo puts back what it was, and the thing stays');
  assert.notEqual(save('garage', 'Drill').id, first.id, 'another place is another thing');
  const two = addItems(db, { ...ctx, place: 'attic', items: [{ name: 'lamp' }, { name: 'Lamp' }, { name: 'fan' }] });
  assert.deepEqual([two.items.length, two.summary], [2, 'Saved lamp, fan in attic']);
});

test('a used up thing saved again is there again: the 0 goes, a real number stays, and undo brings the 0 back', () => {
  const { db, a, ctx, save } = home();
  const ketchup = save('fridge', { name: 'Ketchup', count: 0 });
  const eggs = save('fridge', { name: 'Eggs', count: 6 });
  const counts = () => [ketchup, eggs].map((i) => getItem(db, a.home.id, i.id, SYSTEM).count);
  assert.deepEqual(counts(), [0, 6]);
  addItems(db, { ...ctx, place: 'fridge', items: [{ name: 'ketchup' }, { name: 'eggs' }] });
  assert.deepEqual(counts(), [null, 6], 'seen in the fridge: not used up, how many is not known');
  assert.equal(undoLast(db, ctx).ok, true);
  assert.deepEqual(counts(), [0, 6]);
});

test('after shopping: what was used up is back under its old name, what was on the list is off it; undo takes both back', () => {
  const { db, a, ctx, save } = home();
  const eggs = save('fridge', { name: 'Eggs', count: 0 });
  const milk = save('shopping list', 'milk');
  const coffee = save('shopping list', 'coffee');
  const [back, bought] = addItems(db, { ...ctx, place: 'fridge', items: [{ name: 'egg' }, { name: 'Milk' }] }).items;
  assert.deepEqual([back.id, back.name, back.count], [eggs.id, 'Eggs', null]);
  const get = (item) => getItem(db, a.home.id, item.id, SYSTEM);
  assert.deepEqual([bought.place, get(milk), get(coffee)?.place], ['fridge', null, 'shopping list']);
  assert.equal(undoLast(db, ctx).ok, true);
  assert.deepEqual([get(eggs).count, get(milk)?.place, get(bought)], [0, 'shopping list', null]);
  assert.equal(save('shopping list', 'Milk').id, milk.id, 'on the list twice is one entry');
});

test('saved again with a new photo: the newer photo, undo brings the older one back; it is at its place, so nobody has it', () => {
  const { db, a, ctx, save } = home();
  for (const id of ['p1', 'p2']) insertPhoto(db, { id, homeId: a.home.id, path: `x/${id}.jpg` });
  const tent = save('attic', 'Tent', { photoId: 'p1' });
  setHolder(db, { ...ctx, itemId: tent.id, holder: 'Maria' });
  const again = save('attic', 'Tent', { photoId: 'p2' });
  assert.deepEqual([again.id, again.photo_id, again.held_by], [tent.id, 'p2', null]);
  assert.equal(save('attic', 'Tent').photo_id, 'p2', 'without a photo the old one stays');
  undoLast(db, ctx); // nothing had changed: nothing to put back, and the tent is not removed
  assert.equal(getItem(db, a.home.id, tent.id, SYSTEM).photo_id, 'p2');
  save('attic', 'Tent', { photoId: 'p1' });
  undoLast(db, ctx);
  assert.equal(getItem(db, a.home.id, tent.id, SYSTEM).photo_id, 'p2');
});

// ---- "my room" ----

test('"Member 2\'s room" follows when Member 2 gives a name, and Member 21 is somebody else', () => {
  const { db, a, save } = home();
  const b = createHomeFor(db, { senderHash: 'hash-b', chatId: 'chat-b' });
  assert.equal(joinHome(db, b.member.id, a.home.invite_code).ok, true);
  const bag = save("Member 2's room", 'gym bag');
  const ski = save("Member 21's room", 'skis');
  setMemberName(db, b.member.id, 'Tom');
  assert.equal(getItem(db, a.home.id, bag.id, SYSTEM).place, "Tom's room");
  assert.equal(getItem(db, a.home.id, ski.id, SYSTEM).place, "Member 21's room");
  setMemberName(db, b.member.id, 'Thomas');
  assert.equal(getItem(db, a.home.id, bag.id, SYSTEM).place, "Tom's room", 'a later name change leaves the words of a place alone');
});

// ---- through the app ----

test('a note sent in chat is kept, and undo takes it away', async () => {
  const w = await makeWorld();
  try {
    const A = '+10000000001';
    w.brain.next = decision({ actions: [{ type: 'add_items', place: 'attic', use_photo: false, items: [{ name: 'Glasses box' }] }] });
    await w.send(A, 'the glasses box is in the attic');
    const item = () => w.db.prepare('SELECT * FROM items').all()[0];
    w.brain.next = decision({ reply: 'Noted: it says FRAGILE.', actions: [{ type: 'add_note', item_id: item().id, note: 'says FRAGILE' }] });
    const r = await w.send(A, 'the box says FRAGILE');
    assert.match(r.parts[0].value, /^Noted: it says FRAGILE\./);
    assert.equal(item().description, 'says FRAGILE');
    w.brain.next = decision({ actions: [{ type: 'undo' }] });
    await w.send(A, 'undo');
    assert.equal(item().description, '');
  } finally {
    await w.cleanup();
  }
});

test('"my ..." in a message tells the model whose place it is; without it the line stays as it was', async () => {
  const line = async (text, extra = {}) => {
    let sent = '';
    const client = { messages: { create: async (p) => ((sent ||= p.messages[0].content.at(-1).text), { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(ASK) }], usage: {} }) } };
    await createBrain({ apiKey: 'k', model: 'm', client, log: () => {} }).think({ text, catalog: [], places: [], memberName: 'Member 2', memberNamed: false, ...extra });
    return /^MEMBER: (.*)$/m.exec(sent)[1];
  };
  const told = 'Member 2 (no name set). A place that is "my ..." is written "Member 2\'s ..."';
  for (const text of ['my gym bag is in my room', 'Die Tasche ist in meinem Zimmer', 'la bolsa est\u00e1 en mi cuarto', 'le sac est dans ma chambre', '\u0627\u0644\u0634\u0646\u0637\u0629 \u0628\u063a\u0631\u0641\u062a\u064a']) {
    assert.equal(await line(text), told, text);
  }
  for (const text of ['the mystery box is in the attic', 'the bag is in the room', 'die Minze ist im Keller', '\u0647\u064a \u0635\u0648\u0631\u0629 \u0627\u0644\u0628\u0631\u0627\u062f', '\u0634\u0648 \u0641\u064a \u0628\u0627\u0644\u062e\u0632\u0627\u0646\u0629', '\u0627\u0644\u0635\u0646\u062f\u0648\u0642 \u0627\u0644\u0644\u064a \u0628\u0627\u0644\u0642\u0628\u0648']) assert.equal(await line(text), 'Member 2 (no name set)', text);
});

// ---- slips the app puts right by itself ----

async function settled(text, first, input) {
  const client = { messages: { create: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(first) }], usage: {} }) } };
  return (await createBrain({ apiKey: 'k', model: 'm', client, log: () => {} }).think({ text, catalog: CHARGERS, places: [], memberName: 'Tom', ...input })).actions;
}

test('the answer to "where is this?" never loses the photo the things were seen in', async () => {
  const items = [thing('glue gun'), thing('scissors')];
  const pending = { kind: 'need_place', payload: { items, photoId: 'p1' } };
  const [one] = await settled('in the hall', answer(add('hall', ...items)), { pending });
  assert.equal(one.use_photo, true);
  const two = { kind: 'need_place', payload: { photoId: null, photos: [1, 2], items: [{ ...items[0], photo: 1 }, { ...items[1], photo: 2 }] } };
  const split = await settled('in the hall', { ...ASK, reply: 'Saved.', actions: [add('hall', items[0]), add('hall', items[1])] }, { pending: two });
  assert.deepEqual(split.map((a) => [a.use_photo, a.photo]), [[true, 1], [true, 2]]);
  const [mixed] = await settled('in the hall', answer(add('hall', ...items)), { pending: two });
  assert.equal(mixed.use_photo, false, 'things of two photos in one action: which photo is not clear');
  const [other] = await settled('the keys are in the hall', answer(add('hall', thing('keys'))), { pending });
  assert.equal(other.use_photo, false, 'something else has nothing to do with the photo');
  const [text] = await settled('in the hall', answer(add('hall', ...items)), { pending: { kind: 'need_place', payload: { items, photoId: null } } });
  assert.equal(text.use_photo, false, 'no photo was waiting');
});

test('a photo of box 7 is saved at its place, and "Box 7 is in the garage" is not noted on another thing as well', async () => {
  const image = { image: { data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), mime: 'image/jpeg' } };
  const note = (text) => ({ type: 'add_note', item_id: 'l1', note: text });
  const saved = { ...add('garage, Box 7', thing('baubles')), use_photo: true, photo: 1 };
  const types = async (text, extra) => (await settled('garage', { ...ASK, reply: 'Saved.', actions: [saved, note(text)] }, extra)).map((a) => a.type);
  assert.deepEqual(await types('Box 7 is in the garage', image), ['add_items']);
  assert.deepEqual(await types('one bulb is broken', image), ['add_items', 'add_note'], 'a real fact stays');
});

test('moved to a place and saved there as new in one answer is one thing', async () => {
  const to = 'garage, Christmas box';
  const actions = await settled('the Christmas lights and a tree stand are in the Christmas box in the garage', {
    ...ASK, reply: 'Saved.', actions: [add(to, thing('Christmas lights'), thing('tree stand')), { type: 'move_item', item_id: 'l1', new_place: to }],
  });
  assert.deepEqual(actions.map((a) => a.items?.map((i) => i.name) ?? a.item_id), [['tree stand'], 'l1']);
  const only = await settled('the Christmas lights are in the Christmas box in the garage', { ...ASK, reply: 'Saved.', actions: [add(to, thing('christmas lights')), { type: 'move_item', item_id: 'l1', new_place: to }] });
  assert.deepEqual(only.map((a) => a.type), ['move_item']);
});

test('when the second look fails, the first answer is used: a doubt never turns an answer into an error', async () => {
  const first = move('c1', 'office');
  for (const [name, second] of Object.entries({
    'the service is down': () => { throw Object.assign(new Error('overloaded'), { code: 'ECONNRESET' }); },
    'it answers nonsense': () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: 'not json' }], usage: {} }),
    'it never answers': () => new Promise(() => {}),
  })) {
    let n = 0;
    const client = { messages: { create: async () => (++n === 1 ? { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(first) }], usage: {} } : second()) } };
    const brain = createBrain({ apiKey: 'k', model: 'm', client, log: () => {}, sleep: async () => {}, timeoutMs: name === 'it never answers' ? 1700 : 10000 });
    const d = await brain.think({ text: 'move the charger to the office', catalog: CHARGERS, places: [], memberName: 'Tom' });
    assert.deepEqual([n, d.actions[0].type], [2, 'move_item'], name);
  }
});

test('a room the member did not say is not put in front of the place', async () => {
  const rows = [row('g', 'gym bag', "Tom's room"), row('k', 'box 4', 'cellar')];
  const right = answer(add('nightstand', thing('glasses')));
  const r = await ask('the glasses are on the nightstand', answer(add("Tom's room, nightstand", thing('glasses'))), { catalog: rows, second: right });
  assert.equal(r.asked, 2);
  assert.match(r.note, /does not say "Tom's room".*only the place the member gave: "nightstand"/);
  const once = async (text, place) => assert.equal((await ask(text, answer(add(place, thing('glasses'))), { catalog: rows })).asked, 1, place);
  await once('the glasses are on the nightstand in my room', "Tom's room, nightstand"); // said
  await once('the glasses are in box 4', 'cellar, box 4'); // where box 4 is, is known
  await once('the glasses are in the garage on the shelf', 'garage, shelf'); // a new place
});

test('a saved place that only sounds like the one the member said is not used', async () => {
  const rows = [row('j', 'winter jackets', 'hall closet'), row('k', 'spare keys', 'kitchen, jar on the fridge'), row('t', 'drill', 'basement, red toolbox')];
  const right = move('k', 'hallway drawer');
  for (const wrong of ['hall closet', 'hall closet, hallway drawer', 'hall closet, drawer']) {
    const r = await ask('the spare keys are in the hallway drawer', move('k', wrong), { catalog: rows, second: right });
    assert.deepEqual([r.asked, r.types], [2, ['move_item']], wrong);
    assert.match(r.note, /MESSAGE says "hallway", not "hall closet"/);
  }
  assert.equal((await ask('the scarf is in the hallway drawer', answer(add('hall closet', thing('scarf'))), { catalog: rows })).asked, 2, 'a new thing');
  const once = async (text, place, extra) => assert.equal((await ask(text, { ...move('k', place), ...extra }, { catalog: rows })).asked, 1, `${text} -> ${place}`);
  await once('the spare keys are in the hallway drawer', 'hallway drawer'); // the member's own words
  await once('the spare keys are in the closet', 'hall closet'); // part of the name of a place that is known
  await once('the spare keys are in the hall closet', 'hall closet');
  await once('the spare keys are in the toolbox', 'basement, red toolbox');
  await once('die Schl\u00fcssel sind im Keller', 'basement', { lang: 'de', reply: 'Erledigt, die Schl\u00fcssel sind im Keller.' }); // another language
});

test('invisible characters at the end of a reply are removed', () => {
  assert.equal(validateDecision({ ...ASK, reply: 'Already saved. \u00AD\u200B' }, new Set()).reply, 'Already saved.');
});

test('a photo the app could keep but not read is linked to the one thing its words save', async () => {
  const pending = { kind: 'need_place', payload: { items: [], photoId: 'p1', photo_unreadable: true } };
  const [one] = await settled('the glasses are on the nightstand', answer(add('nightstand', thing('glasses'))), { pending });
  assert.equal(one.use_photo, true);
  const both = await settled('the glasses are on the nightstand, the keys in the hall', { ...ASK, reply: 'Saved.', actions: [add('nightstand', thing('glasses')), add('hall', thing('keys'))] }, { pending });
  assert.deepEqual(both.map((a) => a.use_photo), [false, false], 'two places: which one the photo shows is not clear');
});

// ---- no place, nothing left behind ----

test('"unknown" is not a place, in any wording; a real place with such a word is', () => {
  const save = (place) => validateDecision(answer(add(place, thing('pump'))), new Set(['c1'])).actions[0].place;
  for (const place of ['unknown', 'Unknown location', 'not specified', 'location not given', 'n/a', 'null', 'somewhere', '?', 'unbekannt', 'unbekannter Ort', 'irgendwo', 'desconocido', 'inconnu', 'غير معروف']) {
    assert.throws(() => save(place), (err) => err.code === 'INVALID_OUTPUT' && /is not a place/.test(err.message), place);
  }
  for (const place of ['garage', 'shelf of unknown things', 'Nadia', 'none of the drawers, box 2']) assert.equal(save(place), place);
  assert.throws(() => validateDecision(move('c1', 'unknown'), new Set(['c1'])), { code: 'INVALID_OUTPUT' });
});

test('"both are in the garage" is for everything that was asked about', async () => {
  const items = [{ ...thing('pump'), photo: 1 }, { ...thing('Chess'), photo: 2 }, { ...thing('Risk'), photo: 2 }];
  const pending = { kind: 'need_place', payload: { photoId: null, photos: [1, 2], items } };
  const games = answer(add('garage', thing('chess box'), thing('risk box')));
  const all = { ...ASK, reply: 'Saved.', actions: [add('garage', thing('pump')), add('garage', thing('chess'), thing('risk'))] };
  const r = await ask('both are in the garage', games, { catalog: [], pending, second: all });
  assert.equal(r.asked, 2);
  assert.match(r.note, /PENDING also holds "pump" \(photo 1\)/);
  const once = async (text, first) => assert.equal((await ask(text, first, { catalog: [], pending })).asked, 1, text);
  await once('both are in the garage', all);
  await once('the games are in the garage', { ...all, actions: [add('garage', thing('Chess'), thing('Risk')), { type: 'need_place', photo: 1, box: null, items: [thing('pump')] }] });
  await once('the keys are in the hall', answer(add('hall', thing('keys')))); // something new
});

test('a photo in which nothing can be recognised: the app asks for words, keeps the photo, and the words are saved with it', async () => {
  const w = await makeWorld();
  try {
    const A = '+10000000001';
    w.deps.brain = { think: async () => { throw Object.assign(new Error('actions[0].items[0].name "unidentified item" is not a thing'), { code: 'INVALID_OUTPUT', nothingSeen: true }); } };
    const r = await w.send(A, 'office shelf', w.photo());
    assert.match(r.parts[0].value, /^I can't make out what is in this photo/);
    w.deps.brain = { think: async (input) => {
      assert.equal(input.pending.payload.photo_unreadable, true);
      return decision({ reply: 'Saved.', actions: [{ type: 'add_items', place: 'office shelf', use_photo: true, items: [{ name: 'stapler' }] }] });
    } };
    await w.send(A, 'the stapler, office shelf');
    assert.ok(w.db.prepare('SELECT * FROM items').all()[0].photo_id, 'linked to the photo that was sent first');
  } finally {
    await w.cleanup();
  }
});

// ---- with the member, or in a place? (2026-12-16) ----

test('"the drill is in the car now" is a place, not "you have it"; "I took the drill" is not questioned', async () => {
  const held = answer({ type: 'set_holder', item_id: 'd2', holder: null, by_me: true });
  for (const text of ['the drill bits are in the car now', 'the drill bits are in my car', 'die Bohrer sind im Auto', 'les forets sont dans la voiture']) {
    const r = await ask(text, held, { second: move('d2', 'car') });
    assert.deepEqual([r.asked, r.types], [2, ['move_item']], text);
    assert.match(r.note, /does not say that the member has the thing/);
  }
  for (const text of ['I took the drill bits', 'the drill bits are with me', "I've got the drill bits in the car", 'ich habe die Bohrer', 'die Bohrer sind bei mir', 'tengo las brocas', "j'ai les forets"]) {
    const r = await ask(text, held); // the made-up answer is in English, so another language is asked again for that reason only
    assert.doesNotMatch(r.note, /does not say that the member/, text);
  }
  assert.deepEqual((await ask('I took the drill bits', held)).types, ['set_holder']);
  // somebody else has it: not this question
  assert.equal((await ask('Sam has the drill bits', answer({ type: 'set_holder', item_id: 'd2', holder: 'Sam', by_me: false }))).asked, 1);
});

test('an old note is marked as one, so that the reply does not tell it as news', async () => {
  let sent = '';
  const client = { messages: { create: async (params) => {
    sent = JSON.stringify(params.messages);
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(ASK) }], usage: {} };
  } } };
  const brain = createBrain({ apiKey: 'k', model: 'test-model', client, log: () => {}, sleep: async () => {} });
  const rows = [row('k1', 'spare keys', 'hallway, drawer', { description: 'front door and garage' })];
  await brain.think({ text: 'where are the spare keys?', catalog: rows, places: ['hallway, drawer'], memberName: 'Tom' });
  assert.match(sent, /note saved earlier: front door and garage/);
});
