// "undo" alone (and its translations) is run in code before the brain is called. Any other wording of an undo
// still goes to the brain, which answers with an undo action.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { undoCommandLang, COPY } from '../src/agent.js';
import { catalog, getItem } from '../src/core/items.js';
import { makeWorld, decision, chatIdFor, memberRowByChat } from './helpers.mjs';

import { SYSTEM } from '../src/core/secret.js';
const A = '+10000000001';

test('undoCommandLang: the bare word in five languages, with punctuation and a polite word, and nothing else', () => {
  const yes = {
    en: ['undo', 'Undo', 'UNDO!', 'undo.', 'undo that', 'Undo it', 'undo this', 'undo please', 'please undo', 'Undo that, please!', '  undo  '],
    de: ['rückgängig', 'Rückgängig!', 'mach das rückgängig', 'Mach das bitte rückgängig', 'rückgängig bitte', 'mach es rückgängig'],
    es: ['deshacer', 'Deshacer.', 'deshacer eso', 'deshacer por favor', 'por favor deshacer'],
    fr: ['annuler', 'annule', 'Annule !', 'annule ça', 'annuler ça', "annule, s'il te plaît", "annuler s'il vous plaît"],
    ar: ['تراجع', 'تراجع!', 'تراجع عن ذلك', 'تراجع من فضلك', 'تراجع لو سمحت'],
  };
  for (const [lang, list] of Object.entries(yes)) {
    for (const text of list) assert.equal(undoCommandLang(text), lang, `"${text}"`);
  }
  const no = [
    '', '   ', '?', 'undoing', 'undo the last three things', 'I want to undo that', 'can you undo the tent move?', 'oops, wrong', 'take that back',
    'undo undo', 'redo', 'rückgängig machen und löschen', 'ارجع عن آخر تعديل', 'لا غلط رجّعها', 'annule le rendez-vous', 'the undo button',
    'deshacer todo', 'delete everything', 'no',
  ];
  for (const text of no) assert.equal(undoCommandLang(text), null, `"${text}"`);
});

test('the word runs the undo in code: no brain call, a fixed reply that says what was reverted, in the language of the word', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  const home = memberRowByChat(w.db, chatIdFor(A)).home_id;
  const save = async (place, name) => {
    w.brain.next = decision({ actions: [{ type: 'add_items', place, use_photo: false, items: [{ name }] }] });
    await w.send(A, `${name} in ${place}`);
  };
  const calls = () => w.brain.calls.length;
  const cases = [
    ['undo', /^Undone: Saved tent in attic\.$/],
    ['Mach das bitte rückgängig', /^Letzte Änderung rückgängig gemacht: tent\.$/],
    ['deshacer', /^Deshice el último cambio: tent\.$/],
    ["annule s'il te plaît", /^Dernier changement annulé : tent\.$/],
    ['تراجع', /^تم التراجع عن آخر تغيير: tent\.$/],
  ];
  for (const [word, expected] of cases) {
    await save('attic', 'tent');
    const before = calls();
    const r = await w.send(A, word);
    assert.equal(calls(), before, `"${word}" never reaches the brain`);
    assert.match(r.parts[0].value, expected, word);
    assert.equal(r.parts.length, 1);
    assert.equal(catalog(w.db, home, SYSTEM).length, 0, 'the saved item is gone again');
  }

  // nothing to undo, in the language of the word
  const nothing = { undo: COPY.nothingToUndo.en, rückgängig: COPY.nothingToUndo.de, deshacer: COPY.nothingToUndo.es, annule: COPY.nothingToUndo.fr, تراجع: COPY.nothingToUndo.ar };
  for (const [word, text] of Object.entries(nothing)) {
    const r = await w.send(A, word);
    assert.equal(r.parts[0].value, text, word);
  }
  await w.cleanup();
});

test('the word reverts exactly the last action of this member, and a second one has nothing left to revert', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  const home = memberRowByChat(w.db, chatIdFor(A)).home_id;
  w.brain.next = decision({ actions: [{ type: 'add_items', place: 'shed', use_photo: false, items: [{ name: 'spade' }, { name: 'rake' }] }] });
  await w.send(A, 'spade and rake in the shed');
  const spade = catalog(w.db, home, SYSTEM).find((c) => c.name === 'spade').id;
  w.brain.next = decision({ actions: [{ type: 'move_item', item_id: spade, new_place: 'garage' }] });
  await w.send(A, 'the spade is in the garage now');
  const r = await w.send(A, 'undo');
  assert.equal(r.parts[0].value, 'Undone: Moved spade from shed to garage.');
  assert.equal(getItem(w.db, home, spade, SYSTEM).place, 'shed');
  assert.equal(catalog(w.db, home, SYSTEM).length, 2, 'the earlier save is still there');
  assert.equal((await w.send(A, 'undo')).parts[0].value, COPY.nothingToUndo.en, 'only the last action is undoable');
  assert.equal(catalog(w.db, home, SYSTEM).length, 2);
  await w.cleanup();
});

test('any other wording, and "undo" with a photo, still go to the brain', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ reply: 'Moved the tent back.', actions: [{ type: 'none' }] });
  for (const text of ['oops, wrong', 'please take that back', 'undo the last three things', 'ارجع عن آخر تعديل', 'rückgängig machen und löschen']) {
    const before = w.brain.calls.length;
    const r = await w.send(A, text);
    assert.equal(w.brain.calls.length, before + 1, `"${text}" goes to the brain`);
    assert.equal(r.parts[0].value, 'Moved the tent back.');
  }
  const before = w.brain.calls.length;
  await w.send(A, 'undo', w.photo());
  assert.equal(w.brain.calls.length, before + 1, 'a message with a photo is not a bare word');
  await w.cleanup();
});
