// Two saved things fit the member's words: the app asks which one is meant and changes nothing (src/core/alike.js).
import test from 'node:test';
import assert from 'node:assert/strict';
import { alikeOptions, alikeThings, newThingAt } from '../src/core/alike.js';
import { decision, makeWorld } from './helpers.mjs';

const thing = (id, name, place, more = {}) => ({ id, name, place, description: '', tags: [], held_by: null, added_by_name: 'Anna', ...more });
const CHARGERS = [thing('r', 'red charger', 'office'), thing('b', 'black charger', 'bedroom'), thing('d', 'drill', 'garage')];
const move = (id, place = 'kitchen') => [{ type: 'move_item', item_id: id, new_place: place }];
const ids = (text, actions, catalog = CHARGERS, memberName = '') => alikeThings({ text, actions, catalog, memberName })?.map((r) => r.id) ?? null;

test('the words fit two things: both are named, in five languages', () => {
  assert.deepEqual(ids('I moved the charger to the kitchen', move('b')), ['r', 'b']);
  assert.deepEqual(ids('The charger is in the kitchen now', move('r')), ['r', 'b']);
  assert.deepEqual(ids('Sam has the charger', [{ type: 'set_holder', item_id: 'b', holder: 'Sam' }]), ['r', 'b']);
  assert.deepEqual(ids('delete the charger', [{ type: 'delete_item', item_id: 'b' }]), ['r', 'b']);
  const told = [thing('r', 'red charger', 'office'), thing('b', 'black charger', 'bedroom', { description: 'the one with the long cable, is for the laptop' })];
  assert.deepEqual(ids('the charger is in the kitchen', move('b'), told), ['r', 'b'], 'small words of a description tell nothing');
  assert.equal(ids('the charger with the long cable is in the kitchen', move('b'), told), null);
  const de = [thing('r', 'rotes Ladegerät', 'Büro'), thing('b', 'schwarzes Ladegerät', 'Schlafzimmer')];
  assert.deepEqual(ids('Das Ladegerät ist jetzt in der Küche', move('b', 'Küche'), de), ['r', 'b']);
  const es = [thing('r', 'cargador rojo', 'oficina'), thing('b', 'cargador negro', 'dormitorio')];
  assert.deepEqual(ids('El cargador está en la cocina', move('b', 'cocina'), es), ['r', 'b']);
  const fr = [thing('r', 'chargeur rouge', 'bureau'), thing('b', 'chargeur noir', 'chambre')];
  assert.deepEqual(ids('Le chargeur est dans la cuisine', move('b', 'cuisine'), fr), ['r', 'b']);
  const ar = [thing('r', 'الشاحن الأحمر', 'المكتب'), thing('b', 'الشاحن الأسود', 'غرفة النوم')];
  assert.deepEqual(ids('نقلت الشاحن عالمطبخ', move('b', 'المطبخ'), ar), ['r', 'b']);
  assert.deepEqual(ids('نقلت الشاحن الأسود عالمطبخ', move('b', 'المطبخ'), ar), null);
});

test('the words are clear: nothing is asked', () => {
  assert.equal(ids('I moved the black charger to the kitchen', move('b')), null);
  assert.equal(ids('I moved the charger from the bedroom to the kitchen', move('b')), null, 'its place tells');
  assert.equal(ids('I moved the drill to the kitchen', move('d')), null, 'there is one drill');
  assert.equal(ids('I moved it to the kitchen', move('b')), null, 'no name: the model knows what "it" is');
  assert.equal(ids('I moved the phone charger to the kitchen', move('b')), null, 'a word this code does not know may tell');
  assert.equal(ids('I moved the chargers to the kitchen', [...move('r'), ...move('b')]), null, 'both of them');
  assert.equal(ids('Das schwarze Ladegerät ist in der Küche', move('b', 'Küche'), [thing('r', 'rotes Ladegerät', 'Büro'), thing('b', 'schwarzes Ladegerät', 'Schlafzimmer')]), null, 'another ending');
  assert.equal(ids('where is the charger?', [{ type: 'none' }]), null, 'nothing is changed');
  assert.equal(ids('I moved the charger to the office', move('b', 'office')), null, 'the red one is there already, so it is the black one');
  assert.equal(ids('I moved the Christmas lights to the attic', move('l', 'attic'), [thing('l', 'Christmas lights', 'garage'), thing('t', 'Christmas tree stand', 'garage')]), null);
  assert.equal(ids('Box 2 is in the attic', move('2', 'attic'), [thing('1', 'box 1', 'garage'), thing('2', 'box 2', 'garage')]), null);
});

test('a thing called just that comes before one with a longer name, and two with one name are told apart by their place', () => {
  const plain = [thing('c', 'charger', 'office'), thing('p', 'phone charger', 'bedroom')];
  assert.equal(ids('I moved the charger to the kitchen', move('c'), plain), null);
  assert.deepEqual(ids('I moved the charger to the kitchen', move('p'), plain), ['c', 'p'], 'the model took the longer one');
  const twins = [thing('1', 'charger', 'office'), thing('2', 'Charger', 'bedroom')];
  assert.deepEqual(ids('I moved the charger to the kitchen', move('2'), twins), ['1', '2']);
  assert.deepEqual(alikeOptions(twins), ['charger, office', 'Charger, bedroom']);
  assert.deepEqual(alikeOptions(CHARGERS.slice(0, 2)), ['red charger', 'black charger']);
});

test('"my passport": the one with the name of the member, or the one they saved', () => {
  const named = [thing('l', "Leo's passport", 'desk'), thing('m', "Mia's passport", 'safe')];
  assert.equal(ids('my passport is in the kitchen', move('m'), named, 'Mia'), null);
  assert.deepEqual(ids('my passport is in the kitchen', move('m'), named, 'Tom'), ['l', 'm']);
  const saved = [thing('1', 'red bike', 'garage'), thing('2', 'blue bike', 'cellar', { mine: true })];
  assert.equal(ids('my bike is in the kitchen', move('2'), saved, 'Mia'), null);
});

test('a plain sentence that places a thing nobody saved yet gives its name, in five languages', () => {
  const saved = [thing('d', 'Cordless drill', 'basement', { tags: ['drill', 'tool', 'bohrmaschine'] }), thing('k', 'Spare keys', 'kitchen', { tags: ['keys'] })];
  for (const [text, name] of [
    ['The red charger is in the office', 'red charger'], ['my glasses are on the kitchen table', 'glasses'], ['Das Ladegerät ist im Büro', 'Ladegerät'], ['Die Schere liegt jetzt in der Küche', 'Schere'],
    ['El cargador está en la oficina', 'cargador'], ['Le chargeur est dans le bureau', 'chargeur'], ["L'aspirateur est sous l'escalier", 'aspirateur'], ['الشاحن بالمكتب', 'الشاحن'], ['المقص في المطبخ', 'المقص'],
  ]) assert.equal(newThingAt(text, saved), name, text);
  for (const text of ['The drill is in the garage', 'Die Bohrmaschine ist in der Garage', 'The car keys are in the kitchen', 'Where is the charger?', 'is the charger in the office', 'it is in the kitchen', 'What is in the garage', 'Dinner is at 8', 'The party is on Friday', 'Christmas is in 9 days', 'Box 7 is in the garage', 'Das Treffen ist am Montag', 'Leo is in the kitchen', 'The dog is in the garden', 'my mom is in the hospital', 'Die Kinder sind im Garten', 'I moved the charger to the kitchen', 'ok', 'undo']) {
    assert.equal(newThingAt(text, saved), null, text);
  }
});

// ---- in the chat ----

const A = '+10000000001';
const save = (name, place) => decision({ reply: `Saved: ${name}.`, actions: [{ type: 'add_items', place, use_photo: false, items: [{ name, description: '', tags: [], seasonal: null }] }] });
const textOf = (r) => r.parts.filter((p) => p.type === 'text').map((p) => p.value).join('\n');

async function twoChargers(t) {
  const w = await makeWorld();
  t.after(w.cleanup);
  await w.send(A, 'START');
  w.brain.next = save('red charger', 'office');
  await w.send(A, 'The red charger is in the office');
  w.brain.next = save('black charger', 'bedroom');
  await w.send(A, 'The black charger is in the bedroom');
  const rows = () => Object.fromEntries(w.db.prepare('SELECT * FROM items WHERE deleted_at IS NULL').all().map((r) => [r.name, r]));
  return { w, rows };
}

test('the model guessed, the app asks: nothing moves, the question names both, and the answer moves the right one', async (t) => {
  const { w, rows } = await twoChargers(t);
  const before = rows();
  w.brain.next = decision({ reply: 'Done: the black charger is in the kitchen now.', actions: [{ type: 'move_item', item_id: before['black charger'].id, new_place: 'kitchen' }] });
  const asked = await w.send(A, 'I moved the charger to the kitchen');
  const text = textOf(asked);
  assert.match(text, /^Which one do you mean: /);
  assert.match(text, /red charger \(office\)/);
  assert.match(text, /black charger \(bedroom\)/);
  assert.deepEqual([...asked.pollOptions].sort(), ['black charger', 'red charger']);
  assert.equal(rows()['black charger'].place, before['black charger'].place, 'nothing moved');
  // the answer: the model is told the question and what was said first, and its choice is run
  w.brain.next = decision({ reply: 'Done: the red charger is in the kitchen now.', actions: [{ type: 'move_item', item_id: before['red charger'].id, new_place: 'kitchen' }] });
  const done = await w.send(A, 'red charger');
  assert.equal(w.brain.calls.at(-1).pending.kind, 'question');
  assert.match(w.brain.calls.at(-1).pending.payload.said, /I moved the charger to the kitchen/);
  assert.match(textOf(done), /red charger is in the kitchen now/);
  assert.equal(rows()['black charger'].place, before['black charger'].place);
  assert.notEqual(rows()['red charger'].place, before['red charger'].place);
});

test('it asks once: an answer that is still not clear goes with the choice of the model', async (t) => {
  const { w, rows } = await twoChargers(t);
  const id = rows()['black charger'].id;
  const guess = decision({ reply: 'Done: the black charger is in the kitchen now.', actions: [{ type: 'move_item', item_id: id, new_place: 'kitchen' }] });
  w.brain.next = guess;
  await w.send(A, 'I moved the charger to the kitchen');
  w.brain.next = guess;
  const second = await w.send(A, 'the charger');
  assert.match(textOf(second), /black charger is in the kitchen now/);
});
