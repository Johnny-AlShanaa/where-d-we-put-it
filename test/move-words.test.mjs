// What a member may say about the boxes of a move (src/core/move-words.js) and the texts that answer it
// (src/core/move-copy.js): five languages, only whole sentences, everything else is left to the model. Pure code.
import assert from 'node:assert/strict';
import test from 'node:test';
import { MOVE_ENTRIES, MOVE_LANGS, moveText, stateWord } from '../src/core/move-copy.js';
import { boxBag, parseMove, resolveRef, tokens } from '../src/core/move-words.js';

const read = (text) => {
  const r = parseMove(text);
  if (!r) return null;
  return r.kind === 'missing' ? [r.lang, 'missing'] : [r.lang, r.kind, r.state, r.ref.numbers ?? r.ref.bag];
};

// [message, language, kind, state, numbers or name words]
const STEPS = [
  // English
  ['box 3 arrived', 'en', 'step', 'arrived', [3]],
  ['Box 3 is here', 'en', 'step', 'arrived', [3]],
  ['Box 3 is here now!', 'en', 'step', 'arrived', [3]],
  ['box 3 has arrived', 'en', 'step', 'arrived', [3]],
  ['the box 3 just arrived', 'en', 'step', 'arrived', [3]],
  ['box number 3 arrived', 'en', 'step', 'arrived', [3]],
  ['box no. 3 arrived', 'en', 'step', 'arrived', [3]],
  ['box #3 arrived', 'en', 'step', 'arrived', [3]],
  ['box3 arrived', 'en', 'step', 'arrived', [3]],
  ['box three arrived', 'en', 'step', 'arrived', [3]],
  ['boxes 3 and 5 arrived', 'en', 'step', 'arrived', [3, 5]],
  ['box 3, 4 and 5 are here', 'en', 'step', 'arrived', [3, 4, 5]],
  ['box 3 and box 5 are here', 'en', 'step', 'arrived', [3, 5]],
  ['the Christmas box arrived', 'en', 'step', 'arrived', [].concat([['christmas']]).flat()],
  ['box 3 is packed', 'en', 'step', 'packed', [3]],
  ['box 3 packed', 'en', 'step', 'packed', [3]],
  ['packed box 3', 'en', 'step', 'packed', [3]],
  ['I packed box 3', 'en', 'step', 'packed', [3]],
  ['box 3 is ready', 'en', 'step', 'packed', [3]],
  ['box 3 is unpacked', 'en', 'step', 'unpacked', [3]],
  ['I unpacked box 3', 'en', 'step', 'unpacked', [3]],
  ['boxes 1 and 2 unpacked', 'en', 'step', 'unpacked', [1, 2]],
  // Arabic
  ['الصندوق 3 وصل', 'ar', 'step', 'arrived', [3]],
  ['وصلت الكرتونة 3', 'ar', 'step', 'arrived', [3]],
  ['وصلت الكرتونة ٣', 'ar', 'step', 'arrived', [3]],
  ['كرتونة 3 جاهزة', 'ar', 'step', 'packed', [3]],
  ['فرّغت الكرتونة 3', 'ar', 'step', 'unpacked', [3]],
  ['الصناديق 3 و 5 وصلت', 'ar', 'step', 'arrived', [3, 5]],
  // German
  ['Kiste 3 ist da', 'de', 'step', 'arrived', [3]],
  ['Karton 3 ist angekommen', 'de', 'step', 'arrived', [3]],
  ['Kisten 3 und 5 sind da', 'de', 'step', 'arrived', [3, 5]],
  ['Kiste 3 ist gepackt', 'de', 'step', 'packed', [3]],
  ['Kiste 3 ist ausgepackt', 'de', 'step', 'unpacked', [3]],
  ['Ich habe Kiste 3 ausgepackt', 'de', 'step', 'unpacked', [3]],
  ['Kiste drei ist angekommen', 'de', 'step', 'arrived', [3]],
  // Spanish
  ['caja 3 llegó', 'es', 'step', 'arrived', [3]],
  ['llegó la caja 3', 'es', 'step', 'arrived', [3]],
  ['la caja 3 ha llegado', 'es', 'step', 'arrived', [3]],
  ['caja 3 está aquí', 'es', 'step', 'arrived', [3]],
  ['las cajas 3 y 5 llegaron', 'es', 'step', 'arrived', [3, 5]],
  ['la caja 3 está empacada', 'es', 'step', 'packed', [3]],
  ['caja 3 desempacada', 'es', 'step', 'unpacked', [3]],
  ['desempaqué la caja 3', 'es', 'step', 'unpacked', [3]],
  // French
  ['carton 3 est arrivé', 'fr', 'step', 'arrived', [3]],
  ['le carton 3 est là', 'fr', 'step', 'arrived', [3]],
  ['les cartons 3 et 5 sont arrivés', 'fr', 'step', 'arrived', [3, 5]],
  ['le carton 3 est emballé', 'fr', 'step', 'packed', [3]],
  ['carton 3 est déballé', 'fr', 'step', 'unpacked', [3]],
];

test('a plain sentence about boxes is read in five languages: what happened to which boxes', () => {
  for (const [text, lang, kind, state, which] of STEPS) {
    const r = parseMove(text);
    assert.ok(r, text);
    assert.deepEqual([r.lang, r.kind, r.state], [lang, kind, state], text);
    assert.deepEqual(r.ref.numbers ?? r.ref.bag, which, text);
  }
});

test('the numbers are the same in every language: "Kiste 3" is "Box 3"', () => {
  const boxes = [{ name: 'Box 3' }, { name: 'Box 12' }, { name: 'Christmas box' }];
  assert.deepEqual(resolveRef(parseMove('Kiste 3 ist da').ref, boxes), [boxes[0]]);
  assert.deepEqual(resolveRef(parseMove('caja tres llegó').ref, boxes), [boxes[0]]);
  assert.deepEqual(resolveRef(parseMove('الصندوق ٣ وصل').ref, boxes), [boxes[0]]);
  assert.deepEqual(resolveRef(parseMove('boxes 3 and 12 arrived').ref, boxes), [boxes[0], boxes[1]]);
  assert.deepEqual(resolveRef(parseMove('the Christmas box arrived').ref, boxes), [boxes[2]]);
  assert.deepEqual(resolveRef(parseMove('Christmas box is here').ref, boxes), [boxes[2]]);
});

test('a box that does not exist, or a number that two boxes share, is not guessed: the message goes on to the model', () => {
  const boxes = [{ name: 'Box 3' }, { name: 'Box 4' }];
  assert.equal(resolveRef(parseMove('box 12 arrived').ref, boxes), null);
  assert.equal(resolveRef(parseMove('boxes 3 and 12 arrived').ref, boxes), null, 'one unknown box makes the whole sentence unclear');
  assert.equal(resolveRef(parseMove('the kitchen box arrived').ref, boxes), null);
  assert.equal(resolveRef(parseMove('Box 3 is here').ref, [{ name: 'Box 3' }, { name: 'Kiste 3' }]), null, 'two boxes with the same number');
});

test('a negation or a question changes nothing: it is asked about, with the true answer', () => {
  const asks = [
    'box 3 has not arrived',
    'box 3 has not arrived yet',
    "box 3 hasn't arrived",
    "box 3 isn't here",
    'did box 3 arrive?',
    'has box 3 arrived?',
    'has box 3 arrived yet',
    'is box 3 here?',
    'Box 3 is here?',
    'are boxes 3 and 5 here?',
    'Kiste 3 ist nicht da',
    'ist Kiste 3 da?',
    'Kiste 3 ist noch nicht angekommen',
    'la caja 3 no ha llegado',
    'todavía no llegó la caja 3',
    '¿llegó la caja 3?',
    "le carton 3 n'est pas arrivé",
    'est-ce que le carton 3 est arrivé ?',
    'الصندوق 3 ما وصل',
    'هل وصل الصندوق 3؟',
    'Box 3 is not packed',
  ];
  for (const text of asks) assert.equal(parseMove(text)?.kind, 'ask', text);
  assert.equal(parseMove('box 3 has not arrived').state, 'arrived');
  assert.equal(parseMove('Box 3 is not packed').state, 'packed');
});

test('which boxes are missing: a closed set of questions with a box word and no number, in five languages', () => {
  const asks = [
    'which boxes are missing?',
    'Which boxes are still missing',
    'what boxes are missing?',
    'are all the boxes here?',
    'are all boxes here',
    'how many boxes are left?',
    'how many boxes are still missing?',
    'welche Kisten fehlen noch?',
    'sind alle Kisten da?',
    'wie viele Kartons fehlen noch?',
    '¿qué cajas faltan?',
    '¿están todas las cajas?',
    '¿cuántas cajas faltan?',
    'quels cartons manquent ?',
    'est-ce que tous les cartons sont là ?',
    'combien de cartons manquent encore ?',
    'هل وصلت كل الصناديق؟',
    'كم صندوق باقي؟',
  ];
  for (const text of asks) assert.deepEqual(read(text)?.slice(1), ['missing'], text);
  assert.equal(parseMove('welche Kisten fehlen noch?').lang, 'de');
  assert.equal(parseMove('¿qué cajas faltan?').lang, 'es');
  assert.equal(parseMove('quels cartons manquent ?').lang, 'fr');
  assert.equal(parseMove('كم صندوق باقي؟').lang, 'ar');
});

test('everything that only looks alike goes to the model', () => {
  const others = [
    'what is still missing?', // no box word
    'what is missing?',
    'all boxes are here', // a statement about all of them: not a step
    'box 3 is in the garage now', // an ordinary move
    'Box 3 is in the garage',
    'box 3 is full of books',
    'box 3 packed with books',
    'box 3 arrived with a dent',
    'put the plates in box 3',
    'where are the boxes?',
    'how many boxes are there?',
    'I need a box',
    'move box 3 to the garage',
    'box 3',
    'box',
    'arrived',
    'is here',
    'Kiste 3 steht in der Garage',
    'caja 3 está en el garaje',
    'le carton 3 est dans le garage',
    'الصندوق 3 في المرآب',
    'the plates are in box 3',
    'a'.repeat(130),
    '',
    null,
  ];
  for (const text of others) assert.equal(parseMove(text), null, String(text));
  // a name that is no box of the move is read as a name, and then found to be nobody's
  const boxes = [{ name: 'Box 1' }, { name: 'Box 2' }, { name: 'Christmas box' }];
  for (const text of ['one box arrived', 'a box arrived', 'the big box arrived', 'the kitchen box is packed']) assert.equal(resolveRef(parseMove(text).ref, boxes), null, text);
});

test('tokens: digits in every script, "box3", no accents, no apostrophes, Arabic "al" off a box word', () => {
  assert.deepEqual(tokens('Box٣ ist DA!'), ['box', '3', 'ist', 'da']);
  assert.deepEqual(tokens("L'arrivée du carton 3"), ['larrivee', 'du', 'carton', '3']);
  assert.deepEqual(tokens('الصندوق 3'), ['صندوق', '3']);
  assert.deepEqual(boxBag('Christmas box'), ['christmas']);
  assert.deepEqual(boxBag('Box 3'), ['3']);
  assert.deepEqual(boxBag('Kiste 3'), ['3']);
});

test('the answers: every entry has all five languages, says what it is given and holds no long dash', () => {
  const args = {
    arrived: ['Box 3', 'Bedroom'], packed: ['Box 3'], unpacked: ['Box 3'], arrivedMany: ['Box 3 (A), Box 5 (B)'], packedMany: ['Box 3, Box 5'], unpackedMany: ['Box 3, Box 5'],
    same: ['here', 'Box 3'], past: ['Box 3 (here)'], factPlanned: ['Box 3', 'Bedroom'], factPacked: ['Box 3', 'Bedroom'], factArrived: ['Box 3', 'Bedroom'], factUnpacked: ['Box 3', 'Bedroom'],
    progress: [6, 8], allHere: [8], oneHere: [], missing: ['Box 5, Box 7'], notPacked: ['Box 8'], more: [3],
  };
  assert.deepEqual(Object.keys(MOVE_ENTRIES).sort(), Object.keys(args).sort(), 'every entry is tested');
  for (const [name, entry] of Object.entries(MOVE_ENTRIES)) {
    assert.deepEqual(Object.keys(entry).sort(), [...MOVE_LANGS].sort(), `${name} has the five languages`);
    for (const lang of MOVE_LANGS) {
      const text = moveText(name, lang, ...args[name]);
      assert.equal(typeof text, 'string');
      assert.ok(text.length > 0, `${name} ${lang}`);
      assert.doesNotMatch(text, /[\u2013\u2014]/, `${name} ${lang} has a long dash`);
      assert.doesNotMatch(text, /undefined|NaN|\[object/, `${name} ${lang}`);
      for (const given of args[name].filter((a) => typeof a === 'string' && !/^(?:here)$/.test(a))) assert.ok(text.includes(given), `${name} ${lang} says "${given}"`);
    }
  }
  for (const lang of MOVE_LANGS) for (const state of ['planned', 'packed', 'arrived', 'unpacked']) assert.ok(stateWord(lang, state), `${lang} ${state}`);
  assert.equal(moveText('allHere', 'en', 8), 'All 8 boxes are here.');
  assert.equal(moveText('allHere', 'xx', 8), 'All 8 boxes are here.', 'a language without copy falls back to English');
});
