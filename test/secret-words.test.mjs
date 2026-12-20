// The word lists of src/core/secret.js: the narrow fail safe must not fire on ordinary sentences (review item B2), and it must
// catch the natural ways to say "she must not know" (B6). Plain regex checks, then the same through the agent.
// `npm run test:encrypted` runs all of it against a database with a key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COPY } from '../src/agent.js';
import { setMemberName } from '../src/core/homes.js';
import { NARROW_SECRET_WORDS, SECRET_WORDS } from '../src/core/secret.js';
import { chatIdFor, decision, joinWithApproval, makeWorld, memberRowByChat } from './helpers.mjs';

// ---- B2: ordinary sentences are no secret ----

const ORDINARY = [
  // en
  "the paint is in the shed, don't let the kids near it",
  "don't let the door slam",
  'do not let the dog out',
  "never say never",
  "don't say that",
  "please don't say it again",
  'do not say I did not warn you',
  "I can't find the keys",
  "I can't see the keys anywhere",
  'we can’t find the hammer',
  "you can't know until you look",
  "it can't know the answer",
  "the camera can't see the shelf",
  "the spare key is under the rain barrel",
  'I hid the spare key under the pot',
  'hide the spare key from the rain',
  'the ladder is hidden from view behind the shed',
  'hide the bikes from the sun',
  'she said the drill is in the garage',
  'they put the tent in the attic',
  'Mia put the scissors in the drawer',
  'The Secret Santa box is in the closet',
  'a present for Mia in the attic',
  // de
  'das Geheimrat-Zimmer ist oben',
  'Die Akten vom Geheimdienst liegen im Regal',
  'Die Geheimzahl steht im Safe',
  'Der Geheimtipp-Laden hat zu',
  'Das Geheimfach ist im Schrank',
  'Die Nachbarn wohnen unter uns',
  'Der Keller ist unter uns',
  'Das sagt mir nicht viel',
  'Er sagt nicht viel',
  'Ich darf hier nicht parken',
  'Man darf das Ladegerät nicht nass machen',
  'Versteck die Schlüssel vor dem Regen',
  'Der Ersatzschlüssel liegt versteckt vor neugierigen Blicken',
  // es
  'no cuentes las cajas',
  'no cuentes con el martillo',
  'no puedo ver las llaves',
  'no se puede saber dónde está',
  'escondí la llave de la lluvia',
  'la caja está entre las llaves',
  // fr
  'la notice ne dit pas où est la clé',
  'ça ne dit rien',
  'il ne peut pas voir sans lunettes',
  'elle ne peut pas savoir ça',
  'la clé ne peut pas rester là',
  'on ne peut pas voir les clés',
  'on ne doit pas voir les câbles',
  'cache les clés à la cave',
  'cache la clé de la pluie',
  // ar
  'حطيت الشاحن بالدرج',
  'بسرعة',
];

test('B2: ordinary sentences do not turn a save into a secret', () => {
  for (const text of ORDINARY) assert.doesNotMatch(text, NARROW_SECRET_WORDS, text);
});

test('B2: the narrowed forms still catch the real secrets in all five languages', () => {
  const real = [
    // en
    "don't tell Mia",
    'Don’t tell her',
    'do not tell Mia',
    'never tell anyone',
    "don't say a word to Mia",
    "don't say anything to the kids",
    "don't let Mia know",
    "don't let the kids see it",
    "don't let her find out",
    'do not let them know',
    "don't let on",
    'keep it secret',
    "it's a surprise for Mia",
    'a secret from Tom',
    'this is between us',
    'top secret',
    // de
    'sag es ihr nicht',
    'sag Mia nichts',
    'ich sage es ihr nicht',
    'verrate es Mia nicht',
    'nicht verraten',
    'das ist geheim',
    'ein Geheimnis',
    'die Geheimnisse',
    'ganz geheime Sachen',
    'bitte geheimhalten',
    'das ist unser Geheimnis',
    'das bleibt unter uns',
    'nur unter uns',
    'unter uns gesagt',
    'das ist eine Überraschung',
    // es
    'no le digas a Mia',
    'no se lo digas',
    'no digas nada',
    'no digas a Mia',
    'no cuentes a nadie',
    'es un secreto',
    'es una sorpresa',
    'que quede entre nosotros',
    // fr
    'ne lui dis rien',
    'ne dis rien',
    'ne dis pas à Léa',
    'ne le dites pas',
    "c'est un secret",
    'entre nous',
    // ar
    'لا تخبر ميا',
    'لا تقول لها',
    'هذا سر',
    'السر بيننا',
    'مفاجأة لميا',
  ];
  for (const text of real) assert.match(text, NARROW_SECRET_WORDS, text);
});

test('B2: the German word geheim counts only as a whole word', () => {
  for (const text of ['geheim', 'Geheim', 'das ist streng geheim', 'ein Geheimnis', 'Geheimnisse', 'unser Geheimnis!', 'eine geheime Zutat', 'im geheimen Fach', 'einem geheimen Ort', 'alles Geheime']) {
    assert.match(text, NARROW_SECRET_WORDS, text);
  }
  for (const text of ['Geheimrat', 'Geheimdienst', 'Geheimzahl', 'geheimnisvoll', 'Geheimtipp', 'Geheimfach']) assert.doesNotMatch(text, NARROW_SECRET_WORDS, text);
});

test('B2: the wide list for the hint stays wide', () => {
  for (const text of ["don't let the kids near it", 'never say never', 'Geheimrat', 'the secret santa box', 'a present for Mia', 'I hid the spare key', 'unter uns', 'ça ne dit rien']) {
    assert.match(text, SECRET_WORDS, text);
  }
});

// ---- B6: the natural ways to say "she must not know" ----

const CATCHES = [
  // en: a person word or pronoun, then can't / mustn't / shouldn't, then know / see / find out
  "she can't know",
  'she can’t know',
  "he mustn't know",
  'he mustn’t know about it',
  "they shouldn't find out",
  'they shouldn’t find out what it is',
  'she must not know',
  'they should not find out',
  "the kids can't know",
  "my wife mustn't know where it is",
  "Mia can't know",
  "Mia mustn't find out",
  "Mia mustn't see it",
  "Mom shouldn't see the box",
  "Tom and Leo can't know",
  "she can't see it",
  "he shouldn't see the gift",
  // en: hide ... from someone
  'hide the gift from Mia',
  'I hid the gift from Mia',
  'hide it from the kids',
  'hide it from them',
  'hide the present from my wife',
  'hid the box in the attic from Tom',
  'keep it hidden from Mia',
  'hidden from the children',
  'hide everything from everyone',
  // de
  'sie darf es nicht wissen',
  'darf es nicht wissen',
  'Mia darf nichts davon wissen, sie darf es nicht erfahren',
  'das darf keiner wissen',
  'die Kinder dürfen es nicht wissen',
  'er soll es nicht erfahren',
  'sie darf es nicht sehen',
  'die Kinder dürfen das nicht finden',
  'verstecke das Geschenk vor den Kindern',
  'versteck es vor ihr',
  // es
  'no debe saberlo',
  'ella no debe saberlo',
  'no puede enterarse',
  'no deben enterarse',
  'que no se entere',
  'que no lo sepa',
  'no quiero que lo sepa',
  'ellos no deben verlo',
  'esconde el regalo de los niños',
  'escondí el regalo de ella',
  // fr
  'ne doit pas savoir',
  'elle ne doit pas le savoir',
  'il ne doit pas savoir',
  "qu'elle ne le sache pas",
  'elle ne doit pas le voir',
  'cache le cadeau aux enfants',
  'cache-le à maman',
  // ar
  'ما لازم تعرف',
  'ميا ما لازم تعرف',
  'ما لازم تشوف الهدية',
  'ممنوع تعرف',
  'لا يجب أن تعرف',
  'لا ينبغي أن يعرف الأولاد',
  'خبيت الهدية عن الأولاد',
  'خبي الهدية عنها',
];

test('B6: "she can\'t know", "hide it from the kids" and the same in de, es, fr and ar are caught', () => {
  for (const text of CATCHES) {
    assert.match(text, NARROW_SECRET_WORDS, `narrow: ${text}`);
    assert.match(text, SECRET_WORDS, `wide: ${text}`);
  }
});

test('B6: a sentence with the same words but no person who must not know is left alone', () => {
  for (const text of [
    "I can't find the keys",
    "I can't know where it is",
    "we can't see the shelf from here",
    "you can't find it there",
    "the key can't be found",
    'hide the spare key from the rain',
    'hide the spare key from the sun',
    'hide the tools from view',
    'hide the ladder from the weather',
    'hide the food from the mice',
    'I hid the bikes from the thieves',
    'she knows where the keys are',
    "she can't find her phone",
    'Mia put it in the attic',
    'they should find out soon where the key is',
    // other languages
    'ich darf hier nicht parken',
    'er darf nicht rauchen',
    'no puedo saber cuánto cuesta',
    'no se puede ver desde aquí',
    'on ne peut pas savoir',
    'on ne doit pas voir les câbles',
    'cache la clé de la pluie',
    'ما لازم نشتري حليب',
    'ما في مكان',
  ]) {
    assert.doesNotMatch(text, NARROW_SECRET_WORDS, text);
  }
});

// ---- through the agent ----

const A = '+10000000001';
const B = '+10000000002';
const C = '+10000000003';
const textOf = (r) => r?.parts?.[0]?.value;

async function house(t) {
  const w = await makeWorld();
  t.after(w.cleanup);
  w.clock.t = Date.UTC(2026, 11, 16, 10);
  await w.send(A, 'START');
  await joinWithApproval(w, A, B);
  await joinWithApproval(w, A, C);
  const member = (sender) => memberRowByChat(w.db, chatIdFor(sender));
  setMemberName(w.db, member(A).id, 'Anna');
  setMemberName(w.db, member(B).id, 'Tom');
  setMemberName(w.db, member(C).id, 'Mia');
  const say = async (sender, words, partial) => {
    w.brain.next = decision(partial);
    return w.send(sender, words);
  };
  const rows = () => w.db.prepare('SELECT * FROM items ORDER BY rowid').all();
  return { w, say, rows, member };
}

const save = (place, name) => ({ type: 'add_items', place, use_photo: false, items: [{ name }] });

test('B2 through the agent: "the paint is in the shed, don\'t let the kids near it" is an ordinary save, even with a Christmas word', async (t) => {
  const h = await house(t);
  const r = await h.say(A, "the paint is in the shed, don't let the kids near it", { reply: 'Saved the paint in the shed.', actions: [save('shed', 'paint')] });
  assert.equal(textOf(r), 'Saved the paint in the shed.', 'no secret line');
  assert.notEqual(r.secret, true, 'not kept off the public mirror');
  const row = h.rows().find((i) => i.name === 'paint');
  assert.equal(row.secret, null);
  const shown = await h.say(C, 'where is the paint?', { reply: 'In the shed.' });
  assert.equal(h.w.brain.calls.at(-1).catalog.length, 1, 'Mia sees it');
  assert.equal(textOf(shown), 'In the shed.');

  // with a Christmas word in the same sentence it used to stay hidden until 26 December
  const tree = await h.say(A, "the Christmas tree lights are in the cellar, don't let the dog near them", { reply: 'Saved the lights in the cellar.', actions: [save('cellar', 'tree lights')] });
  assert.equal(textOf(tree), 'Saved the lights in the cellar.');
  assert.equal(h.rows().find((i) => i.name === 'tree lights').secret, null);
});

test('B6 through the agent: "she can\'t know" with no marker from the model is saved as a secret from everybody but the member', async (t) => {
  const h = await house(t);
  const r = await h.say(A, "the Christmas bike for Mia is in the attic, she can't know", { reply: 'Saved the bike in the attic.', actions: [save('attic', 'bike')] });
  assert.equal(textOf(r), `Saved the bike in the attic.\n\n${COPY.secretOnlyDate.en('December 26')}`);
  assert.equal(r.secret, true);
  assert.ok(h.rows().find((i) => i.name === 'bike').secret);
  await h.say(C, 'is there a bike?', { reply: 'Nothing saved.' });
  assert.deepEqual(h.w.brain.calls.at(-1).catalog, [], 'Mia finds no trace');

  const hide = await h.say(A, 'hide the Christmas gift from Mia, it is in the cellar', { reply: 'Saved the gift in the cellar.', actions: [save('cellar', 'gift')] });
  assert.equal(textOf(hide), `Saved the gift in the cellar.\n\n${COPY.secretOnlyDate.en('December 26')}`);
  await h.say(B, 'what is in the cellar?', { reply: 'Nothing.' });
  assert.deepEqual(h.w.brain.calls.at(-1).catalog, [], 'Tom sees neither: both are kept from everybody but Anna');
});
