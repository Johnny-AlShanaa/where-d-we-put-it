// "Show me the house": the pure detector (src/core/house-ask.js) in five languages, many sentences that must ask and
// many that must not, and the check against the things saved in a home. No network, no model.
import assert from 'node:assert/strict';
import test from 'node:test';
import { asksForHouse, asksForHouseIn, namesSavedThing, words } from '../src/core/house-ask.js';
import { SYSTEM } from '../src/core/secret.js';
import { decision, makeWorld } from './helpers.mjs';

const YES = [
  // English
  'show me the house', 'Show me the House!', 'show me our home', 'show me the map', 'send me a picture of the house', 'can you draw my home?', 'what does our home look like?',
  'Tag, show me the house', 'show me the house please', 'please, show me the house', 'Hey Tag, can you show me the house?', 'show me the house, Tag', 'Show me the house.', 'show me the house 🏠', 'SHOW ME THE HOUSE',
  'can I see the house?', 'let me see our home', 'I want to see my home', "I'd like to see the house", 'draw the house', 'draw me our home', 'send me the house map', 'house map', 'map of the house', 'picture of the house', 'photo of our home',
  'show me a picture of the house', 'show me the home map', 'show me the floor plan', 'give me a picture of the house', 'show me the whole house', 'how does our house look?', 'how does the house look like', 'what does the house look like',
  // Arabic
  'فرجيني البيت', 'أرني البيت', 'ورجيني البيت', 'صورة البيت', 'خريطة البيت', 'ارسل لي صورة البيت', 'ارسم لي بيتنا', 'شو شكل بيتنا', 'ممكن ترسم لي البيت', 'ورجيني خريطة البيت', 'فرجيني بيتنا', 'خريطة بيتنا', 'صورة بيتنا', 'اعرض لي البيت',
  // German
  'zeig mir das Haus', 'zeig mir unser Zuhause', 'Bild vom Haus', 'zeig mir bitte das Haus', 'Zeig mir mal unser Haus', 'schick mir ein Bild vom Haus', 'schick mir ein Bild von unserem Zuhause', 'kannst du das Haus zeichnen?', 'zeichne unser Zuhause',
  'wie sieht unser Haus aus?', 'wie sieht unser Zuhause aus?', 'zeig mir die Karte', 'zeig mir den Hausplan', 'Guten Tag, zeig mir das Haus', 'Hallo Tag, zeig mir das Haus', 'Plan vom Haus', 'Karte vom Haus',
  // Spanish
  'muéstrame la casa', 'enséñame la casa', 'enséñame mi casa', 'muéstrame nuestro hogar', 'mándame una foto de la casa', 'dibuja la casa', 'dibújame la casa', '¿puedes dibujar mi casa?', '¿cómo es nuestra casa?', 'foto de la casa', 'mapa de la casa', 'plano de la casa', 'enséñame el mapa', 'muéstrame el plano',
  // French
  'montre-moi la maison', 'montre moi la maison', 'montre-nous la maison', 'envoie-moi une image de la maison', 'envoie-moi une photo de la maison', 'dessine la maison', 'dessine-moi la maison', 'tu peux dessiner ma maison ?', 'à quoi ressemble notre maison ?', 'plan de la maison', 'carte de la maison', 'image de la maison', 'montre-moi le plan', 'montre-moi la carte', "Peux-tu me montrer la maison s'il te plaît ?",
];

// written fast on a phone: a letter left out, two swapped, one twice, or no "the"
const SLIPS = [
  'show me the hous', 'shwo me the house', 'show me the huose', 'show me the houes', 'sho me the house', 'show me the housse', 'shw me the hosue', 'draw my huse', 'show me our hom', 'pictre of the house', 'can you show me the hous?',
  'S how me the hous', 'S how me the house\n', 'sh ow me the house', 'show me the hou se', 'zeig mir das Ha us',
  'show me house', 'show me home', 'Show house', 'draw house', 'show me hous',
  'فرجيني البييت', 'ورجيني اليبت', 'صورة البيتت', 'zeig mir das Hasu', 'zegi mir das Haus', 'muéstrame la caasa', 'montre-moi la masion',
];

const NO = [
  // one letter away, and something else
  'show me the hose', 'show me the horse', 'show me the mouse', 'show me the hoe', 'show me the blouse', 'picture of the hose', 'zeig mir die Maus', 'zeig mir die Hose', 'zeig mir das Zeichen', 'muéstrame la caja', 'muéstrame la cama', 'اسم البيت', 'show me a house', 's how me', 'how me the hose', 'how are we at home', 'send me house', 'text me home',
  // about a thing, a place or another list, not the picture of the home
  'show me the house keys', 'show me the map of Berlin', 'where is the picture of the house?', 'the dollhouse is in the attic', 'show me the garage', "what's in the house?", 'I moved to a new house', 'show me the home list',
  'save the house map in the attic', 'move the house plan to the garage', 'send me the map of the garage', 'show me where the house keys are', 'I can see the house from the garden', 'see you at home',
  'where did I put the house picture', 'house picture is in the drawer', 'show me the house list', 'show me my keys', 'send me the list of everything', 'PDF of our stuff', 'inventory for the insurance', 'show me the kitchen', 'what does the house key look like', 'show me the house and the garage',
  // one word, no verb, no object, empty
  'house', 'home', 'map', 'picture', 'show me', 'hello', '', '  ', 'draw a house', 'send me home', 'send me a picture', 'show me the picture', 'I like the house', 'I like how the house looks', 'where is the house', 'the house is in the picture', 'draw a picture',
  // other commands and long text
  'forget everything', 'help', 'x'.repeat(200),
  // the same in the other languages
  'zeig mir die Garage', 'zeig mir die Schlüssel', 'Wo ist das Haus?', 'zeig mir die Liste', 'schick mir die Liste', 'muéstrame las llaves', 'montre-moi les clés de la maison',
  'أين مفاتيح البيت', 'صورة المفاتيح', 'فرجيني المفاتيح', 'بيتنا', 'البيت',
];

test('asksForHouse: every sentence that asks for the picture of the home, in five languages, is recognised', () => {
  for (const text of YES) assert.equal(asksForHouse(text), true, text);
  assert.ok(YES.length >= 90);
});

test('asksForHouse: a slip of the thumb or a missing "the" does not matter', () => {
  for (const text of SLIPS) assert.equal(asksForHouse(text), true, text);
});

test('asksForHouse: sentences about a thing, a single word, another command or a long text are not', () => {
  for (const text of NO) assert.equal(asksForHouse(text), false, JSON.stringify(text.slice(0, 40)));
  assert.ok(NO.length >= 50);
});

test('asksForHouse: anything that is not text is no', () => {
  for (const value of [undefined, null, 5, {}, [], true, Symbol.iterator.toString().length]) assert.equal(asksForHouse(value), false, String(value));
});

test('words: lowercase, no accents or Arabic marks, one kind of alef and ya, ss for the sharp s, only letters and digits', () => {
  assert.equal(words('  Muéstrame, LA  Casa!! '), 'muestrame la casa');
  assert.equal(words('Straße'), 'strasse');
  assert.equal(words('فَرجيني البَيت'), words('فرجيني البيت'));
  assert.equal(words('أرني'), words('ارني'));
  assert.equal(words('xــy'), 'xy', 'the Arabic stretch mark is no letter');
});

test('namesSavedThing: a saved name inside the sentence, whole words only, and never a name that is only a word for the home', () => {
  assert.equal(namesSavedThing('show me the house map', ['House map']), true);
  assert.equal(namesSavedThing('show me the house maps', ['House map']), false, 'whole words only');
  assert.equal(namesSavedThing('show me the house', ['House', 'Home', 'Casa', 'Maison', 'Haus', 'البيت']), false, 'a name that is only the word for the home does not count');
  assert.equal(namesSavedThing('zeig mir das Haus', ['Hausschlüssel']), false);
  assert.equal(namesSavedThing('show me the house', []), false);
  assert.equal(namesSavedThing('show me the house', ['x']), false, 'a name of one character is not matched');
});

test('asksForHouseIn: a thing saved with such a name keeps the sentence with the model; a member sees only the things they may see', async (t) => {
  const w = await makeWorld();
  t.after(() => w.cleanup());
  const A = '+10000000001';
  await w.send(A, 'START');
  w.brain.next = decision({ reply: 'Saved.', actions: [{ type: 'add_items', place: 'Office drawer', use_photo: false, items: [{ name: 'House map' }, { name: 'Passports' }] }] });
  await w.send(A, 'the house map and passports are in the office drawer');
  const row = w.db.prepare('SELECT * FROM members').all()[0];
  const ask = (text, viewer = row.id) => asksForHouseIn(w.db, row.home_id, viewer, text, w.clock.t);

  assert.equal(ask('show me the house'), true);
  assert.equal(ask('show me the house map'), false, 'a saved thing is named: the model answers');
  assert.equal(ask('where are the passports'), false);
  assert.equal(ask('show me the house', null), true, 'the group view');
  assert.equal(ask('show me the house', SYSTEM), true);
});
