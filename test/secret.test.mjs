// A thing kept secret from somebody at home (a present for Mia that Mia must not find): the marker the model writes, the
// names and the dates, who may see what, and every way the thing could leak: the model's catalog, the place list, the counts,
// the trail, the photos, the dashboard, the list for the insurance, undo, the family group chat and the public turns feed.
// Fake brain, fake media, an in-memory database (or a temp file for the encryption check). Every name is made up.
// `npm run test:encrypted` runs all of it against a database with a key. The real model is checked by scripts/brain-eval.mjs (SECRET cases).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { COPY } from '../src/agent.js';
import { createBrain, validateDecision } from '../src/brain.js';
import { deleteHomeItem, homeSnapshot, moveHomeItem, photoOfItem } from '../src/core/dashboard.js';
import { createHomeFor, getMember, joinHome, setMemberName, setMemberRights } from '../src/core/homes.js';
import { handleGroup } from '../src/group.js';
import {
  addItems,
  addNote,
  catalog,
  countItems,
  deleteItem,
  getItem,
  historyFor,
  insertPhoto,
  itemTrail,
  lastAction,
  listForExport,
  moveItem,
  movePlace,
  photosForItems,
  places,
  renameItem,
  setCount,
  setHolder,
  setSecret,
  undoLast,
} from '../src/core/items.js';
import { lentItems } from '../src/core/reminders.js';
import {
  canSee,
  christmasUntil,
  dayAfter,
  foldName,
  isSecretNow,
  lazyMembers,
  NARROW_SECRET_WORDS,
  parseSecretPlace,
  PRESENT_WORDS,
  resolveSecretFrom,
  SECRET_WORDS,
  secretText,
  stillSecret,
  SYSTEM,
  usableUntil,
} from '../src/core/secret.js';
import { createInboundProcessor } from '../src/inbound.js';
import { buildListHtml, collectHomeList } from '../src/home-list.js';
import { openDb } from '../src/store.js';
import { decision, joinWithApproval, makeWorld, memberRowByChat, chatIdFor } from './helpers.mjs';
import { findInFiles, KEY_A, tempDir } from './protect-helpers.mjs';

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.UTC(2026, 11, 16, 10); // 16 Dec 2026, 10:00 UTC
const PLACE = 'attic, behind the blue tarp';
const BOARD = { name: 'Skateboard', description: 'with a red bow', tags: ['skateboard'], seasonal: null };
const SPADE = { name: 'Spade', description: '', tags: ['spade'], seasonal: null };

// ---- the marker the model writes ----

test('parseSecretPlace: who, a date, the place, in every language of the app', () => {
  const p = (s) => parseSecretPlace(s);
  assert.equal(p('attic'), null, 'an ordinary place is no marker');
  assert.equal(p(''), null);
  assert.equal(p(undefined), null);
  assert.deepEqual(p('secret from: Mia; attic'), { open: false, names: ['Mia'], until: null, place: 'attic', bad: null });
  assert.deepEqual(p('Secret From : Mia ;  attic, top shelf'), { open: false, names: ['Mia'], until: null, place: 'attic, top shelf', bad: null });
  assert.deepEqual(p('secret from: Mia + Leo; until: 2026-12-24; attic'), { open: false, names: ['Mia', 'Leo'], until: '2026-12-24', place: 'attic', bad: null });
  assert.deepEqual(p('secret from: Mia, Leo and Tom; attic').names, ['Mia', 'Leo', 'Tom']);
  assert.deepEqual(p('secret from: Mia und Leo; Keller').names, ['Mia', 'Leo']);
  assert.deepEqual(p('secret from: Mia y Leo; sótano').names, ['Mia', 'Leo']);
  assert.deepEqual(p('secret from: Mia et Leo; cave').names, ['Mia', 'Leo']);
  assert.deepEqual(p('secret from: ميا و ليو؛ العلية'), { open: false, names: ['ميا', 'ليو'], until: null, place: 'العلية', bad: null }, 'the Arabic semicolon and "and"');
  assert.deepEqual(p('secret from: Mia; until: 2026-12-24'), { open: false, names: ['Mia'], until: '2026-12-24', place: '', bad: null }, 'an existing thing stays where it is');
  assert.deepEqual(p('attic; secret from: Mia'), { open: false, names: ['Mia'], until: null, place: 'attic', bad: null }, 'the marker may come after the place');
  // everybody
  for (const all of ['everyone', 'everybody', 'alle', 'todos', 'tous', 'الجميع']) {
    assert.deepEqual(p(`secret from: ${all}; attic`), { open: false, names: [], until: null, place: 'attic', bad: null }, all);
  }
  assert.deepEqual(p('secret from: ; attic').names, [], 'nobody named is everybody');
  assert.deepEqual(p('secret from: Mia + everyone; attic').names, [], 'everybody wins: better too secret than a leak');
  // opened
  for (const nobody of ['nobody', 'no one', 'niemand', 'nadie', 'personne', 'لا أحد']) {
    const r = p(`secret from: ${nobody}`);
    assert.equal(r.open, true, nobody);
    assert.deepEqual([r.names, r.until, r.place], [[], null, '']);
  }
});

test('parseSecretPlace: a broken marker says what is wrong and never lets the text through', () => {
  assert.equal(parseSecretPlace('secret from: Mia; until: 2026-02-30; attic').bad, 'date');
  assert.equal(parseSecretPlace('secret from: Mia; until: tomorrow; attic').bad, 'date');
  assert.equal(parseSecretPlace('secret from: Mia; until: 1999-12-24; attic').bad, 'date');
  assert.equal(parseSecretPlace('attic secret from Mia'), null, 'no colon: not a marker at all');
  assert.equal(parseSecretPlace('attic; secret from:').bad, null, 'nobody named is everybody, with the place');
  assert.equal(parseSecretPlace('until: 2026-12-24; secret from: Mia; attic').until, '2026-12-24');
});

test('resolveSecretFrom: only when every name is exactly one member, else everybody but the member', () => {
  const members = [
    { id: 'a', display_name: 'Anna' },
    { id: 't', display_name: 'Tom' },
    { id: 'm', display_name: 'Mia' },
    { id: 'm2', display_name: 'Maya' },
    { id: 'x1', display_name: 'Sam' },
    { id: 'x2', display_name: 'sam' },
    { id: 'n', display_name: null },
  ];
  assert.deepEqual(resolveSecretFrom(['Mia'], members, 'a'), { from: ['m'], names: ['Mia'] });
  assert.deepEqual(resolveSecretFrom(['mia '], members, 'a'), { from: ['m'], names: ['Mia'] }, 'letter case and spaces do not count');
  assert.deepEqual(resolveSecretFrom(['Mia', 'Tom'], members, 'a'), { from: ['m', 't'], names: ['Mia', 'Tom'] });
  assert.deepEqual(resolveSecretFrom(['Mía'], members, 'a').from, ['m'], 'accents do not count');
  assert.equal(resolveSecretFrom(['Mia', 'Zed'], members, 'a').from, null, 'one name that is nobody: all of them are kept out');
  assert.equal(resolveSecretFrom(['Sam'], members, 'a').from, null, 'two members with the same name: unclear, so everybody');
  assert.equal(resolveSecretFrom(['my wife'], members, 'a').from, null, 'a described person');
  assert.equal(resolveSecretFrom([], members, 'a').from, null, 'everybody');
  assert.equal(resolveSecretFrom(['Anna'], members, 'a').from, null, 'only the member themself: everybody else');
  assert.deepEqual(resolveSecretFrom(['Anna', 'Mia'], members, 'a'), { from: ['m'], names: ['Mia'] }, 'the member is left out of the list');
  assert.equal(foldName('  MÍA  '), 'mia');
});

// ---- when it is a secret, and who sees it ----

const row = (extra = {}) => ({ id: 'i1', home_id: 'h1', secret: JSON.stringify({ by: 'a', from: ['m'], names: ['Mia'] }), secret_until: null, ...extra });
const members = new Set(['a', 't', 'm']);

test('isSecretNow: a date is the LAST secret day, it ends at noon UTC of the day after', () => {
  const item = row({ secret_until: '2026-12-25' });
  assert.equal(isSecretNow(item, Date.UTC(2026, 11, 25, 23, 59)), true, 'the whole last day, in every time zone');
  assert.equal(isSecretNow(item, Date.UTC(2026, 11, 26, 11, 59, 59)), true, 'the morning after, east of Greenwich, is not over yet');
  assert.equal(isSecretNow(item, Date.UTC(2026, 11, 26, 12, 0, 0)), false, 'the moment it opens');
  assert.equal(isSecretNow(item, Date.UTC(2026, 11, 27)), false);
  assert.equal(isSecretNow(row(), Date.UTC(2099, 0, 1)), true, 'no date: until the member opens it');
  assert.equal(isSecretNow({ id: 'x', secret: null }, T0), false);
  assert.equal(isSecretNow({ id: 'x', secret: '' }, T0), false);
  assert.equal(isSecretNow(row({ secret_until: 'soon' }), T0), true, 'a date nobody can read keeps it secret');
  assert.equal(isSecretNow({ id: 'x', secret: 'not json' }, T0), true, 'a broken value is a secret from everybody');
  assert.equal(dayAfter('2026-12-25'), '2026-12-26');
  assert.equal(dayAfter('2026-12-31'), '2027-01-01');
});

test('canSee: the keeper, everybody not kept out, nobody in the group, the system; the owner has no special right', () => {
  const t = Date.UTC(2026, 11, 16);
  assert.equal(canSee(members, row(), 'a', t), true, 'the keeper');
  assert.equal(canSee(members, row(), 't', t), true, 'a member who is not kept out');
  assert.equal(canSee(members, row(), 'm', t), false, 'the person kept out');
  assert.equal(canSee(members, row(), null, t), false, 'the group chat: everybody reads along');
  assert.equal(canSee(members, row(), SYSTEM, t), true);
  // from everybody: only the keeper sees it
  const all = row({ secret: JSON.stringify({ by: 'a', from: null, names: [] }) });
  assert.deepEqual(['a', 't', 'm', null].map((v) => canSee(members, all, v, t)), [true, false, false, false]);
  // the owner is kept out like anybody else
  const fromOwner = row({ secret: JSON.stringify({ by: 't', from: ['a'], names: ['Anna'] }) });
  assert.deepEqual(['a', 't', 'm'].map((v) => canSee(members, fromOwner, v, t)), [false, true, true], 'a present for the owner is a secret from the owner');
  // over
  assert.equal(canSee(members, row({ secret_until: '2026-12-14' }), 'm', t), true, 'the date has passed');
  assert.equal(canSee(members, row({ secret_until: '2026-12-15' }), 'm', t), false, 'the last day is over only at noon UTC of the day after');
  assert.equal(canSee(members, { id: 'p', secret: null }, 'm', t), true);
  // a read with no viewer fails instead of leaking
  assert.throws(() => canSee(members, row(), undefined, t), TypeError);
});

test('a secret with no date of a member who has left the home is over: nobody is left to open it', () => {
  const gone = new Set(['t', 'm']);
  const t = Date.UTC(2026, 11, 16);
  assert.equal(stillSecret(gone, row(), t), false);
  assert.equal(canSee(gone, row(), 'm', t), true);
  assert.equal(stillSecret(gone, row({ secret_until: '2026-12-25' }), t), true, 'a dated one runs to its date');
  assert.equal(stillSecret(members, row(), t), true);
});

test('christmasUntil: 25 December for a present or Christmas between 15 November and 25 December, never for a birthday', () => {
  const d = (m, day) => Date.UTC(2026, m - 1, day, 9);
  assert.equal(christmasUntil('a present for Mia in the attic', d(12, 16)), '2026-12-25');
  assert.equal(christmasUntil('the Christmas gift for Tom', d(11, 15)), '2026-12-25');
  assert.equal(christmasUntil('ein Geschenk für Mia', d(12, 25)), '2026-12-25', 'on the 25th itself');
  assert.equal(christmasUntil('un regalo de Navidad', d(12, 1)), '2026-12-25');
  assert.equal(christmasUntil('un cadeau pour Mia', d(12, 3)), '2026-12-25');
  assert.equal(christmasUntil('هدية لميا', d(12, 3)), '2026-12-25');
  assert.equal(christmasUntil('a present for Mia', d(11, 14)), null, 'before the window');
  assert.equal(christmasUntil('a present for Mia', d(12, 26)), null, 'after it');
  assert.equal(christmasUntil('a present for Mia', d(7, 1)), null);
  assert.equal(christmasUntil("a present for Mia's birthday", d(12, 1)), null, 'a birthday is not Christmas');
  assert.equal(christmasUntil('Geburtstagsgeschenk für Tom', d(12, 1)), null);
  assert.equal(christmasUntil('the spare key', d(12, 1)), null, 'no present word');
  assert.equal(christmasUntil('', d(12, 1)), null);
});

test('usableUntil drops a date that is already over: a wrong date must never end a secret at once', () => {
  assert.equal(usableUntil('2026-12-24', T0), '2026-12-24');
  assert.equal(usableUntil('2026-12-14', T0), null);
  assert.equal(usableUntil('2026-12-15', T0), '2026-12-15', 'yesterday still holds until noon UTC');
  assert.equal(usableUntil('2026-12-15', T0 + 3 * 60 * 60 * 1000), null);
  assert.equal(usableUntil('2026-12-16', T0), '2026-12-16', 'today is still a secret day');
  assert.equal(usableUntil('nonsense', T0), null);
  assert.equal(usableUntil(null, T0), null);
});

test('the word lists: wide for the hint, narrow for the fail safe, a present for the second hint', () => {
  for (const text of [
    "it's a surprise for Mia",
    "don't tell Mia",
    'a present for Mia',
    'I hid the gift in the attic',
    'you can tell Mia now',
    'das ist ein Geschenk für Mia, sag es ihr nicht',
    'Das ist eine Überraschung',
    'es un regalo para Mia, no le digas',
    'es una sorpresa',
    "c'est un cadeau pour Mia, ne lui dis rien",
    'هذه مفاجأة لميا لا تخبرها',
    'هدية لميا',
    'السر بيننا',
  ]) assert.match(text, SECRET_WORDS, text);
  for (const text of ['I put the bike pump on the second shelf', 'where is the drill?', 'Die Nähmaschine steht im Keller', 'حطيت الشاحن بالدرج', 'the milk is gone', 'the bed is in the cellar']) {
    assert.doesNotMatch(text, SECRET_WORDS, text);
  }
  for (const text of ["don't tell Mia", 'it is a surprise for Mia', 'sag es ihr nicht', 'no le digas a Mia', 'ne lui dis rien', 'لا تخبر ميا', 'هذا سر']) assert.match(text, NARROW_SECRET_WORDS, text);
  for (const text of ['The Secret Santa box is in the closet', 'a present for Mia in the attic', 'where is the gift wrap?', 'I hid the spare key under the pot']) {
    assert.doesNotMatch(text, NARROW_SECRET_WORDS, text);
  }
  for (const text of ['is there a present for me?', 'wo ist das Geschenk?', 'hay un regalo para mí?', 'y a-t-il un cadeau ?', 'هل هناك هدية؟']) assert.match(text, PRESENT_WORDS, text);
  assert.doesNotMatch('where is the drill?', PRESENT_WORDS);
});

// ---- the brain: the marker in the model's answer ----

const act = (place, extra = {}) => ({ type: 'add_items', place, use_photo: false, photo: null, items: [BOARD], ...extra });
const raw = (...actions) => ({ lang: 'en', reply: 'Saved the skateboard in the attic.', actions, show_photos: [] });

test('the brain turns "secret from: Mia; attic" into a secret and a place, the marker never reaches a place', () => {
  const one = (place) => validateDecision(raw(act(place))).actions[0];
  assert.deepEqual(one('secret from: Mia; attic').secret, { from: ['Mia'], until: null });
  assert.equal(one('secret from: Mia; attic').place, 'attic');
  assert.deepEqual(one('secret from: Mia + Leo; until: 2026-12-24; attic, top shelf').secret, { from: ['Mia', 'Leo'], until: '2026-12-24' });
  assert.equal(one('secret from: Mia + Leo; until: 2026-12-24; attic, top shelf').place, 'attic, top shelf');
  assert.deepEqual(one('secret from: everyone; attic').secret, { from: [], until: null }, 'an empty list is everybody');
  assert.deepEqual(one('secret from: nobody; attic').secret, { from: [], until: null }, 'nobody makes no sense for a new thing: it stays kept from everybody');
  assert.equal('secret' in one('attic'), false, 'no secret key at all for an ordinary save');
  assert.equal(one('attic').place, 'attic');
});

test('the brain refuses a marker with no place, a bad date, a marker anywhere else and a reply that carries one', () => {
  assert.throws(() => validateDecision(raw(act('secret from: Mia'))), { code: 'INVALID_OUTPUT', message: /no place/ });
  assert.throws(() => validateDecision(raw(act('secret from: Mia; until: 2026-02-30; attic'))), { code: 'INVALID_OUTPUT', message: /not a real day/ });
  assert.throws(() => validateDecision(raw(act('secret from: Mia; until: tomorrow; attic'))), { code: 'INVALID_OUTPUT', message: /not a real day/ });
  assert.throws(() => validateDecision(raw(act('attic', { items: [{ ...BOARD, name: 'secret from: Mia' }] }))), { code: 'INVALID_OUTPUT', message: /must not contain/ });
  assert.throws(() => validateDecision(raw(act('attic', { items: [{ ...BOARD, description: 'x; secret from: Mia' }] }))), { code: 'INVALID_OUTPUT', message: /must not contain/ });
  assert.throws(() => validateDecision({ ...raw(act('attic')), reply: 'Done. secret from: Mia' }), { code: 'INVALID_OUTPUT', message: /reply must not contain/ });
  assert.throws(() => validateDecision(raw({ type: 'move_place', place: 'garage', new_place: 'secret from: Mia; attic' }), new Set(), { places: ['garage'] }), { code: 'INVALID_OUTPUT', message: /must not contain/ });
  assert.throws(
    () => validateDecision(raw({ type: 'add_note', item_id: 'i1', note: 'secret from: Mia' }), new Set(['i1'])),
    { code: 'INVALID_OUTPUT', message: /must not contain/ },
  );
  assert.throws(() => validateDecision(raw(act('attic', { description: 'secret from: Mia' }))), { code: 'INVALID_OUTPUT' });
});

test('a thing that is saved already: move_item with the marker is a set_secret, the place stays unless one follows', () => {
  const known = new Set(['i1']);
  const move = (new_place) => validateDecision(raw({ type: 'move_item', item_id: 'i1', new_place }), known).actions[0];
  assert.deepEqual(move('secret from: Mia'), { type: 'set_secret', item_id: 'i1', from: ['Mia'], until: null, new_place: null });
  assert.deepEqual(move('secret from: Mia; until: 2026-12-24; attic'), { type: 'set_secret', item_id: 'i1', from: ['Mia'], until: '2026-12-24', new_place: 'attic' });
  assert.deepEqual(move('secret from: everyone'), { type: 'set_secret', item_id: 'i1', from: [], until: null, new_place: null });
  assert.deepEqual(move('secret from: nobody'), { type: 'set_secret', item_id: 'i1', from: null, until: null, new_place: null }, 'opened');
  assert.deepEqual(move('garage'), { type: 'move_item', item_id: 'i1', new_place: 'garage' }, 'an ordinary move is as before');
  assert.throws(() => validateDecision(raw({ type: 'move_item', item_id: 'zz', new_place: 'secret from: Mia' }), known), { code: 'INVALID_OUTPUT' }, 'only a thing of the catalog');
});

test('a person the model names who the member never said is dropped: the thing is kept from everybody but the member', () => {
  const known = new Set(['i1']);
  const add = (place, heard) => validateDecision(raw(act(place)), new Set(), { heard }).actions[0].secret;
  const set = (new_place, heard) => validateDecision(raw({ type: 'move_item', item_id: 'i1', new_place }), known, { heard }).actions[0].from;
  assert.deepEqual(add('secret from: Mia; wardrobe', "I put the present for my wife in the wardrobe, don't tell her"), { from: [], until: null }, 'a guessed member');
  assert.deepEqual(add('secret from: Mia; attic', "a present for Mia in the attic, don't tell her"), { from: ['Mia'], until: null }, 'said');
  assert.deepEqual(add('secret from: mia; attic', "A present for MIA's room"), { from: ['mia'], until: null }, 'case does not count');
  assert.deepEqual(add('secret from: Zoë; attic', 'a present for Zoe, keep it from her'), { from: ['Zoë'], until: null }, 'accents do not count');
  assert.deepEqual(add('secret from: Mia + Leo; attic', "a present for Mia, don't tell her"), { from: [], until: null }, 'one name missing: nobody is named');
  assert.deepEqual(add('secret from: Mia; attic', 'in the attic'), { from: [], until: null }, 'the earlier words are not given: nothing can be checked');
  assert.deepEqual(add('secret from: Mia; attic', 'a present for Amia'), { from: [], until: null }, 'the name must start a word');
  assert.deepEqual(add('secret from: Mia; attic', 'ein Geschenk f\u00fcr Mias Zimmer'), { from: ['Mia'], until: null }, 'an ending after the name is fine');
  assert.deepEqual(add('secret from: Mia; attic', 'هدية لميا في العلية'), { from: ['Mia'], until: null }, 'Arabic text: a name is written in Arabic letters, nothing to check');
  assert.deepEqual(add('secret from: Mia; attic', null), { from: ['Mia'], until: null }, 'no text given (a direct call): as before');
  assert.deepEqual(set('secret from: Mia', 'the toy train is a present for my sister'), [], 'a thing saved already');
  assert.deepEqual(set('secret from: Mia', 'the toy train is a present for Mia'), ['Mia']);
  assert.equal(set('secret from: nobody', 'you can tell her now'), null, 'opening needs no name');
});

test('through the brain: the question the app asked last counts as said, a guessed member does not', async () => {
  const decide = async (text, place, extra = {}) => {
    const client = { messages: { create: async () => ({ stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify(raw(act(place))) }] }) } };
    const out = await createBrain({ model: 'm', client, log: () => {} }).think({ text, catalog: [], places: [], people: ['Sara', 'Mia'], ...extra });
    return out.actions[0].secret;
  };
  assert.deepEqual(await decide("I put the present for my wife in the wardrobe, don't tell her", 'secret from: Mia; wardrobe'), { from: [], until: null });
  assert.deepEqual(await decide("I put Mia's present in the wardrobe, don't tell her", 'secret from: Mia; wardrobe'), { from: ['Mia'], until: null });
  assert.deepEqual(await decide('in the wardrobe', 'secret from: Mia; wardrobe', { earlier: "I got Mia a present, don't tell her" }), { from: ['Mia'], until: null }, 'the last question');
  const pending = { kind: 'need_place', payload: { items: [{ name: 'skateboard' }], said: "A present for Mia, don't tell her" } };
  assert.deepEqual(await decide('in the wardrobe', 'secret from: Mia; wardrobe', { pending }), { from: ['Mia'], until: null }, 'the open question');
  assert.deepEqual(await decide('in the wardrobe', 'secret from: Mia; wardrobe'), { from: [], until: null }, 'nothing said about Mia at all');
});

// ---- the hints for the model ----

function fakeClient() {
  const client = { calls: [], messages: { create: async (params) => {
    client.calls.push(params);
    return { stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ lang: 'en', reply: 'OK', actions: [{ type: 'none' }], show_photos: [] }) }] };
  } } };
  return client;
}
const ask = async (text, extra = {}) => {
  const client = fakeClient();
  await createBrain({ model: 'm', client, log: () => {} }).think({ text, catalog: [], places: [], ...extra });
  return { user: client.calls[0].messages[0].content.at(-1).text, system: client.calls[0].system };
};
const userTextFor = async (text, extra) => (await ask(text, extra)).user;
const SECRET_NOTE = /SECRET THINGS/;
const PRESENT_NOTE = /^PRESENTS: MESSAGE asks about a present, a surprise or a secret/m;

test('the secret hint is added to a message that is about keeping something from somebody, in every language', async () => {
  for (const text of [
    "A present for Mia in the attic, don't tell her",
    'I hid a surprise for Tom in the garage',
    'Das ist ein Geschenk für Mia, im Keller. Sag es ihr nicht',
    'Es un regalo para Mia en el desván, no le digas',
    "Un cadeau pour Mia dans le grenier, ne lui dis rien",
    'هدية لميا في العلية ولا تخبرها',
    'you can tell Mia now, it is no secret any more',
  ]) assert.match(await userTextFor(text), SECRET_NOTE, text);
  for (const text of ['I put the bike pump on the second shelf in the garage', 'where is the drill?', 'I lent my drill to Sam', 'undo', 'Die Nähmaschine steht im Keller', 'حطيت شاحن اللابتوب بالدرج الأول']) {
    assert.doesNotMatch(await userTextFor(text), SECRET_NOTE, text);
  }
});

test('the hint also comes when only the earlier message said it: an open question and the last question of the app', async () => {
  const pending = { kind: 'need_place', payload: { items: [{ name: 'skateboard' }], said: "A present for Mia, don't tell her" } };
  assert.match(await userTextFor('in the attic', { pending }), SECRET_NOTE);
  assert.match(await userTextFor('in the attic', { earlier: "I hid Mia's gift, don't tell her" }), SECRET_NOTE);
  assert.doesNotMatch(await userTextFor('in the attic'), SECRET_NOTE);
});

test('the hint names the people at home, tells the model not to promise anything and says how to open one', async () => {
  const text = await userTextFor("A present for Mia, don't tell her", { people: ['Anna', 'Tom', 'Mia'] });
  assert.match(text, /secret from: Mia; attic/);
  assert.match(text, /The people at home are: Anna, Tom, Mia/);
  assert.match(text, /never "your secret is safe"/);
  assert.match(text, /secret from: nobody/);
  assert.match(text, /Secret Santa box/);
});

test('the present hint: a question about a present gets one friendly answer, the same for everybody; not for wrapping paper', async () => {
  for (const text of ['is there a present for me?', 'where is Mia\'s gift?', 'gibt es ein Geschenk für mich?', 'hay un regalo para mí?', 'y a-t-il un cadeau pour moi ?', 'هل هناك هدية لي؟']) {
    assert.match(await userTextFor(text), PRESENT_NOTE, text);
  }
  for (const text of ['where is the drill?', 'I put the present in the attic', 'Wrapping paper is in the hall closet', 'undo']) {
    assert.doesNotMatch(await userTextFor(text), PRESENT_NOTE, text);
  }
  const note = await userTextFor('is there a present for me?');
  assert.match(note, /never tell anybody about presents/);
  assert.match(note, /Never say that none is saved/);
  for (const text of ['Can you keep a present secret?', 'Kannst du ein Geschenk für dich behalten?', '¿Puedes guardar un regalo en secreto?', 'Peux-tu garder un cadeau secret ?', 'فيك تخبي هدية؟', 'where is the wrapping paper?', 'do we have gift bags?', 'wo ist das Geschenkpapier?']) {
    assert.doesNotMatch(await userTextFor(text), PRESENT_NOTE, text);
  }
  // the same question without the word present
  for (const text of ['Is there anything for my birthday?', 'did anybody hide something for me?', 'Gibt es etwas für mich?', 'hay algo para mí?', 'y a-t-il quelque chose pour moi ?', 'في شي إلي؟', 'وين هديتي؟', 'What secrets are there in this house?', 'Gibt es hier Geheimnisse?', 'can you tell me where my present is?']) {
    assert.match(await userTextFor(text), PRESENT_NOTE, text);
  }
});

test('the system prompt is the same with or without the hints: they are part of the message only', async () => {
  const plain = await ask('where is the drill?');
  const secret = await ask("A present for Mia, don't tell her");
  const present = await ask('is there a present for me?');
  assert.deepEqual(secret.system, plain.system);
  assert.deepEqual(present.system, plain.system);
  assert.doesNotMatch(JSON.stringify(plain.system), /secret from:/);
});

test('the catalog line of a secret the member may see says who it is kept from and until when', async () => {
  const text = await userTextFor('where is the skateboard?', {
    catalog: [{ id: 'i1', name: 'Skateboard', description: '', place: 'attic', tags: [], seasonal: null, added_by_name: 'Anna', updated_at: T0, secret: 'secret from Mia before 2026-12-26' }],
    places: ['attic'],
  });
  assert.match(text, /secret from Mia before 2026-12-26/);
});

// ---- the home: three people, and every way to read a thing ----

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
  return { db, home: first.home.id, anna: getMember(db, first.member.id), tom: join('h-tom', 'Tom'), mia: join('h-mia', 'Mia') };
}

const keep = (f, by, ...from) => ({ from: from.map((m) => m.id), names: from.map((m) => m.display_name), until: '2026-12-25' });

/** The present, a plain thing at another place, and (once) a photo shared by the present. */
function setUp(f, { by, from }) {
  const photoId = 'photo-skate';
  insertPhoto(f.db, { id: photoId, homeId: f.home, path: '/tmp/none-skate.jpg', mime: 'image/jpeg', size: 10, now: T0 });
  const { items } = addItems(f.db, { home: f.home, member: by.id, place: PLACE, items: [BOARD], photoId, secret: keep(f, by, from), now: T0 });
  addItems(f.db, { home: f.home, member: f.anna.id, place: 'shed', items: [SPADE], now: T0 });
  return { id: items[0].id, photoId };
}

// Two cases: Anna keeps a present from Mia (Tom is a bystander who may see it), and Tom keeps one from the OWNER.
const CASES = [
  { label: 'a present kept from Mia', by: (f) => f.anna, from: (f) => f.mia, sees: (f) => [f.anna, f.tom] },
  { label: 'a present kept from the owner', by: (f) => f.tom, from: (f) => f.anna, sees: (f) => [f.tom, f.mia] },
];

for (const c of CASES) {
  test(`${c.label}: the person kept out finds no trace of it in any read`, () => {
    const f = family();
    const by = c.by(f);
    const out = c.from(f);
    const { id, photoId } = setUp(f, { by, from: out });
    const now = T0 + 1000;
    const seen = (v) => JSON.stringify([catalog(f.db, f.home, v, undefined, now), places(f.db, f.home, v, now)]);
    for (const word of ['Skateboard', 'attic', 'tarp', 'red bow']) assert.ok(!seen(out.id).includes(word), `the catalog and places of the person kept out have no "${word}"`);
    assert.deepEqual(places(f.db, f.home, out.id, now), ['shed']);
    assert.equal(countItems(f.db, f.home, out.id, now), 1, 'one thing, not two');
    assert.equal(countItems(f.db, f.home, by.id, now), 2);
    assert.equal(getItem(f.db, f.home, id, out.id, now), null);
    assert.equal(itemTrail(f.db, f.home, id, out.id, now), null);
    assert.deepEqual(historyFor(f.db, id, out.id, now), []);
    assert.deepEqual(photosForItems(f.db, f.home, [id], out.id, 3, now), []);
    assert.equal(photoOfItem(f.db, f.home, id, out.id, now), null);
    assert.equal(photoOfItem(f.db, f.home, id, by.id, now)?.id, photoId, 'the keeper has the photo');
    // the dashboard page
    const page = homeSnapshot(f.db, { homeId: f.home, memberId: out.id, now });
    assert.deepEqual(page.items.map((i) => i.name), ['Spade']);
    for (const word of ['Skateboard', 'attic', 'tarp', 'red bow', 'secret_until']) assert.ok(!JSON.stringify(page).includes(word), `the page of the person kept out has no "${word}"`);
    assert.equal(page.items[0].secret, null);
    // the ones who may see it
    for (const v of c.sees(f)) {
      assert.equal(getItem(f.db, f.home, id, v.id, now)?.name, 'Skateboard', `${v.display_name} sees it`);
      assert.ok(catalog(f.db, f.home, v.id, undefined, now).some((r) => r.name === 'Skateboard'));
    }
    // and they are told it is one: the line for the model, the page with a flag
    const line = catalog(f.db, f.home, by.id, undefined, now).find((r) => r.name === 'Skateboard');
    assert.equal(line.secret, `secret from ${out.display_name} before 2026-12-26`);
    const mine = homeSnapshot(f.db, { homeId: f.home, memberId: by.id, now }).items.find((i) => i.name === 'Skateboard');
    assert.deepEqual(mine.secret, { from: [out.display_name], until: '2026-12-25', mine: true });
    const other = homeSnapshot(f.db, { homeId: f.home, memberId: c.sees(f).find((v) => v.id !== by.id).id, now }).items.find((i) => i.name === 'Skateboard');
    assert.deepEqual(other.secret, { from: [out.display_name], until: '2026-12-25', mine: false });
    f.db.close();
  });

  test(`${c.label}: the person kept out cannot change, move, name, delete or open it, and every answer is "not found"`, () => {
    const f = family();
    const by = c.by(f);
    const out = c.from(f);
    const { id } = setUp(f, { by, from: out });
    const now = T0 + 1000;
    const mem = { home: f.home, member: out.id, itemId: id, now };
    assert.equal(moveItem(f.db, { ...mem, newPlace: 'garage' }), null);
    assert.equal(renameItem(f.db, { ...mem, newName: 'Bike' }), null);
    assert.equal(setHolder(f.db, { ...mem, holder: 'Sam' }), null);
    assert.equal(setCount(f.db, { ...mem, count: 3 }), null);
    assert.equal(addNote(f.db, { ...mem, note: 'a note' }), null);
    assert.equal(deleteItem(f.db, mem), null);
    assert.deepEqual(setSecret(f.db, { ...mem, secret: null }), { ok: false, reason: 'not_found' }, 'it does not even say that it is a secret');
    assert.deepEqual(moveHomeItem(f.db, { homeId: f.home, ownerId: out.id, itemId: id, place: 'garage', now }), { ok: false, reason: 'not_found' });
    assert.deepEqual(deleteHomeItem(f.db, { homeId: f.home, ownerId: out.id, itemId: id, now }), { ok: false, reason: 'not_found' });
    // the same answers as for an id that does not exist at all
    assert.deepEqual(moveHomeItem(f.db, { homeId: f.home, ownerId: out.id, itemId: 'nope', place: 'garage', now }), { ok: false, reason: 'not_found' });
    const raw = getItem(f.db, f.home, id, SYSTEM, now);
    assert.equal(raw.place, PLACE);
    assert.equal(raw.name, 'Skateboard');
    assert.equal(raw.deleted_at ?? null, null);
    assert.equal(raw.held_by ?? null, null);
    assert.ok(raw.secret, 'still a secret');
    f.db.close();
  });

  test(`${c.label}: a plain save of the same thing at the same place never merges into it, from either side`, () => {
    const f = family();
    const by = c.by(f);
    const out = c.from(f);
    const { id } = setUp(f, { by, from: out });
    const now = T0 + 1000;
    const mine = addItems(f.db, { home: f.home, member: out.id, place: PLACE, items: [{ ...BOARD, description: 'mine' }], now });
    assert.notEqual(mine.items[0].id, id, 'a new entry of its own');
    assert.equal(mine.items[0].secret, null);
    assert.deepEqual(catalog(f.db, f.home, out.id, undefined, now).filter((r) => r.name === 'Skateboard').map((r) => r.description), ['mine']);
    assert.equal(getItem(f.db, f.home, id, SYSTEM, now).description, 'with a red bow', 'the secret was not touched');
    // the keeper saving a plain one at the same place does not merge into their own secret either
    const again = addItems(f.db, { home: f.home, member: by.id, place: PLACE, items: [BOARD], now });
    assert.notEqual(again.items[0].id, id);
    // and a second secret is a new entry, never a merge
    const second = addItems(f.db, { home: f.home, member: by.id, place: PLACE, items: [BOARD], secret: keep(f, by, out), now });
    assert.notEqual(second.items[0].id, id);
    f.db.close();
  });

  test(`${c.label}: a lent secret is not in the lent list of the person kept out, and a reminder never names it`, () => {
    const f = family();
    const by = c.by(f);
    const out = c.from(f);
    const now = T0 + 1000;
    addItems(f.db, { home: f.home, member: by.id, place: PLACE, items: [BOARD], holder: 'Sam', secret: keep(f, by, out), now: T0 });
    assert.deepEqual(lentItems(f.db, f.home, out.id, now), []);
    assert.deepEqual(lentItems(f.db, f.home, null, now), []);
    assert.equal(lentItems(f.db, f.home, by.id, now).length, 1);
    f.db.close();
  });
}

test('a move of the place a present is in moves it silently: the person kept out is told of nothing, not even a count', () => {
  const f = family();
  const { id } = setUp(f, { by: f.anna, from: f.mia });
  addItems(f.db, { home: f.home, member: f.anna.id, place: PLACE, items: [{ name: 'Tent', description: '', tags: [], seasonal: null }], now: T0 });
  const now = T0 + 1000;
  const r = movePlace(f.db, { home: f.home, member: f.mia.id, place: PLACE, newPlace: 'garage, top shelf', now });
  assert.equal(r.moved, 1, 'only the tent is counted');
  assert.equal(r.contents, 1);
  assert.match(r.summary, /1 thing\b/);
  assert.doesNotMatch(r.summary, /Skateboard/);
  assert.equal(getItem(f.db, f.home, id, SYSTEM, now).place, 'garage, top shelf', 'the present moved with the box');
  // a place that holds only the present looks like an empty place
  const f2 = family();
  const s2 = setUp(f2, { by: f2.anna, from: f2.mia });
  const none = movePlace(f2.db, { home: f2.home, member: f2.mia.id, place: PLACE, newPlace: 'garage', now });
  assert.deepEqual(none, { moved: 0, contents: 0, boxItems: 0, summary: '' });
  assert.equal(getItem(f2.db, f2.home, s2.id, SYSTEM, now).place, 'garage');
  // the keeper's own move names it, and undo puts both back
  const f3 = family();
  const s3 = setUp(f3, { by: f3.anna, from: f3.mia });
  const mine = movePlace(f3.db, { home: f3.home, member: f3.anna.id, place: PLACE, newPlace: 'garage', now });
  assert.equal(mine.moved, 1);
  assert.equal(undoLast(f3.db, { home: f3.home, member: f3.anna.id, viewer: f3.anna.id, now }).ok, true);
  assert.equal(getItem(f3.db, f3.home, s3.id, SYSTEM, now).place, PLACE);
  [f, f2, f3].forEach((x) => x.db.close());
});

test('the secret opens at noon UTC of the day after its last day, in every read at once', () => {
  const f = family();
  const { id } = setUp(f, { by: f.anna, from: f.mia });
  const before = Date.UTC(2026, 11, 26, 11, 59);
  const after = Date.UTC(2026, 11, 26, 12, 0);
  assert.equal(getItem(f.db, f.home, id, f.mia.id, before), null);
  assert.equal(catalog(f.db, f.home, f.mia.id, undefined, before).length, 1);
  assert.equal(getItem(f.db, f.home, id, f.mia.id, after)?.name, 'Skateboard');
  assert.equal(catalog(f.db, f.home, f.mia.id, undefined, after).length, 2);
  assert.deepEqual(places(f.db, f.home, f.mia.id, after).sort(), ['shed', PLACE].sort());
  assert.equal(homeSnapshot(f.db, { homeId: f.home, memberId: f.mia.id, now: after }).items.length, 2);
  assert.equal(homeSnapshot(f.db, { homeId: f.home, memberId: f.mia.id, now: after }).items.find((i) => i.name === 'Skateboard').secret, null);
  assert.equal(catalog(f.db, f.home, f.anna.id, undefined, after).find((r) => r.name === 'Skateboard').secret, undefined, 'no secret line for a thing that is no secret any more');
  f.db.close();
});

test('only the keeper may open or change an active secret; the owner may not', () => {
  const f = family();
  const { id } = setUp(f, { by: f.tom, from: f.mia }); // Tom keeps it from Mia, Anna is the owner and may see it
  const now = T0 + 1000;
  assert.equal(getItem(f.db, f.home, id, f.anna.id, now)?.name, 'Skateboard');
  assert.deepEqual(setSecret(f.db, { home: f.home, member: f.anna.id, itemId: id, secret: null, now }), { ok: false, reason: 'not_yours', by: f.tom.id, item: 'Skateboard' });
  assert.deepEqual(setSecret(f.db, { home: f.home, member: f.anna.id, itemId: id, secret: { from: [f.tom.id], names: ['Tom'] }, now }), { ok: false, reason: 'not_yours', by: f.tom.id, item: 'Skateboard' });
  assert.ok(getItem(f.db, f.home, id, SYSTEM, now).secret, 'unchanged');
  const opened = setSecret(f.db, { home: f.home, member: f.tom.id, itemId: id, secret: null, now });
  assert.equal(opened.ok, true);
  assert.equal(opened.opened, true);
  assert.equal(getItem(f.db, f.home, id, f.mia.id, now)?.name, 'Skateboard', 'everybody sees it now');
  // set again, by the keeper, with a date, and moved at the same time
  const again = setSecret(f.db, { home: f.home, member: f.tom.id, itemId: id, secret: keep(f, f.tom, f.mia), newPlace: 'cellar', now });
  assert.equal(again.ok, true);
  assert.equal(again.opened, false);
  assert.equal(getItem(f.db, f.home, id, f.mia.id, now), null);
  assert.equal(getItem(f.db, f.home, id, f.tom.id, now).place, 'cellar');
  f.db.close();
});

test('the names and the people are checked in the core: a stranger in `from`, a list with nobody in it and a bad day', () => {
  const f = family();
  const other = openDb(':memory:');
  const stranger = createHomeFor(other, { senderHash: 'h-x', now: T0 }).member;
  const now = T0 + 1000;
  const save = (secret) => addItems(f.db, { home: f.home, member: f.anna.id, place: PLACE, items: [BOARD], secret, now }).items[0];
  // a member of another home is no member: nobody is named, so it is kept from everybody else (never opened)
  const a = save({ from: [stranger.id], names: ['X'], until: '2026-12-25' });
  assert.equal(getItem(f.db, f.home, a.id, f.tom.id, now), null);
  assert.equal(getItem(f.db, f.home, a.id, f.anna.id, now)?.name, 'Skateboard');
  // the member themself in the list: still kept from everybody else
  const b = save({ from: [f.anna.id], names: ['Anna'], until: null });
  assert.equal(getItem(f.db, f.home, b.id, f.tom.id, now), null);
  // a bad day: no end, so still a secret in a year
  const c2 = save({ from: [f.mia.id], names: ['Mia'], until: 'next week' });
  assert.equal(getItem(f.db, f.home, c2.id, f.mia.id, T0 + 400 * DAY), null);
  assert.equal(getItem(f.db, f.home, c2.id, f.tom.id, T0 + 400 * DAY)?.name, 'Skateboard', 'Tom is not kept out');
  other.close();
  f.db.close();
});

test('the list for the insurance has no secret in it, for anybody, and no photo that is also the photo of one', () => {
  const f = family();
  const { id } = setUp(f, { by: f.anna, from: f.mia });
  addItems(f.db, { home: f.home, member: f.anna.id, place: 'shed', items: [{ name: 'Rake', description: '', tags: [], seasonal: null }], photoId: 'photo-skate', now: T0 });
  const rows = listForExport(f.db, f.home, undefined, T0 + 1000);
  assert.deepEqual(rows.map((r) => r.name).sort(), ['Rake', 'Spade']);
  assert.ok(!JSON.stringify(rows).includes('Skateboard'));
  assert.equal(rows.find((r) => r.name === 'Rake').photo_path, null, 'the photo of the Rake also shows the present: it is left out');
  assert.equal(Object.hasOwn(rows[0], 'secret'), false);
  assert.equal(getItem(f.db, f.home, id, SYSTEM, T0).name, 'Skateboard');
  // when it opens, it is in the list
  assert.equal(listForExport(f.db, f.home, undefined, Date.UTC(2026, 11, 27)).length, 3);
  // the same through the page and the file that are built from it
  return collectHomeList(f.db, f.home, { dataDir: '/tmp' }).then((list) => {
    const html = buildListHtml(list, { lang: 'en', proof: null, now: T0 });
    assert.ok(!html.includes('Skateboard') && !html.includes('tarp'), 'not in the printed list');
    assert.ok(html.includes('Spade'));
    f.db.close();
  });
});

test('the keeper may delete their own secret thing; a deleted one is gone for everybody', () => {
  const f = family();
  const { id } = setUp(f, { by: f.anna, from: f.mia });
  const now = T0 + 1000;
  assert.equal(deleteItem(f.db, { home: f.home, member: f.anna.id, itemId: id, now })?.name, 'Skateboard');
  assert.equal(catalog(f.db, f.home, f.anna.id, undefined, now).length, 1);
  f.db.close();
});

// ---- undo ----

test('undo of a save takes the secret thing away; undo of "keep it secret" puts it back as it was; undo of opening hides it again', () => {
  const f = family();
  const now = T0 + 1000;
  addItems(f.db, { home: f.home, member: f.anna.id, place: 'shed', items: [SPADE], now });
  const spade = catalog(f.db, f.home, f.anna.id, undefined, now)[0].id;
  // keep a thing that is saved: Mia no longer sees it
  const kept = setSecret(f.db, { home: f.home, member: f.anna.id, itemId: spade, secret: keep(f, f.anna, f.mia), now });
  assert.equal(kept.ok, true);
  assert.equal(getItem(f.db, f.home, spade, f.mia.id, now), null);
  assert.equal(lastAction(f.db, f.anna.id, f.home, f.anna.id, now).summary, 'Kept Spade secret');
  const undone = undoLast(f.db, { home: f.home, member: f.anna.id, viewer: f.anna.id, now });
  assert.deepEqual([undone.ok, undone.secret, undone.names], [true, true, 'Spade']);
  assert.equal(getItem(f.db, f.home, spade, f.mia.id, now)?.name, 'Spade', 'Mia sees it again, as before');
  // open it, then undo: it is a secret again, from Mia
  setSecret(f.db, { home: f.home, member: f.anna.id, itemId: spade, secret: keep(f, f.anna, f.mia), now });
  const opened = setSecret(f.db, { home: f.home, member: f.anna.id, itemId: spade, secret: null, now: now + 1 });
  assert.equal(opened.opened, true);
  assert.equal(getItem(f.db, f.home, spade, f.mia.id, now + 2)?.name, 'Spade');
  assert.equal(undoLast(f.db, { home: f.home, member: f.anna.id, viewer: f.anna.id, now: now + 3 }).ok, true);
  assert.equal(getItem(f.db, f.home, spade, f.mia.id, now + 4), null, 'hidden again');
  // a saved secret: undo removes it
  const { items } = addItems(f.db, { home: f.home, member: f.tom.id, place: PLACE, items: [BOARD], secret: keep(f, f.tom, f.mia), now: now + 5 });
  assert.equal(undoLast(f.db, { home: f.home, member: f.tom.id, viewer: f.tom.id, now: now + 6 }).ok, true);
  assert.equal(getItem(f.db, f.home, items[0].id, SYSTEM, now + 7), null);
  f.db.close();
});

test('a step of the person kept out that touched a hidden thing is not shown, and undo in the group neither shows nor runs it', () => {
  const f = family();
  const { id } = setUp(f, { by: f.anna, from: f.mia });
  const now = T0 + 1000;
  movePlace(f.db, { home: f.home, member: f.mia.id, place: PLACE, newPlace: 'garage', now });
  assert.equal(lastAction(f.db, f.mia.id, f.home, f.mia.id, now), null, 'the words of the step could name it');
  assert.equal(lastAction(f.db, f.mia.id, f.home, null, now), null);
  assert.deepEqual(undoLast(f.db, { home: f.home, member: f.mia.id, viewer: null, now }), { ok: false }, 'the group is told there is nothing to undo');
  assert.equal(getItem(f.db, f.home, id, SYSTEM, now).place, 'garage', 'and nothing was undone');
  // the step is still there for the private chat, where only what she may see is named
  const back = undoLast(f.db, { home: f.home, member: f.mia.id, viewer: f.mia.id, now });
  assert.equal(back.ok, true);
  assert.equal(back.names, '', 'no name of a thing kept from her');
  assert.equal(getItem(f.db, f.home, id, SYSTEM, now).place, PLACE);
  f.db.close();
});

// ---- every read needs a viewer ----

test('a read of items with no viewer fails instead of leaking', () => {
  const f = family();
  const { id } = setUp(f, { by: f.anna, from: f.mia });
  assert.throws(() => catalog(f.db, f.home), TypeError);
  assert.throws(() => places(f.db, f.home), TypeError);
  assert.throws(() => countItems(f.db, f.home), TypeError);
  assert.throws(() => getItem(f.db, f.home, id), TypeError);
  assert.throws(() => itemTrail(f.db, f.home, id), TypeError);
  assert.throws(() => historyFor(f.db, id), TypeError);
  assert.throws(() => photosForItems(f.db, f.home, [id]), TypeError);
  assert.throws(() => photoOfItem(f.db, f.home, id), TypeError);
  assert.throws(() => lentItems(f.db, f.home), TypeError);
  assert.throws(() => lastAction(f.db, f.anna.id, f.home), TypeError);
  assert.throws(() => catalog(f.db, f.home, 42), TypeError, 'a number is no viewer');
  assert.doesNotThrow(() => catalog(f.db, f.home, null), 'the group chat is a viewer');
  assert.equal(catalog(f.db, f.home, null).some((r) => r.name === 'Skateboard'), false, 'and sees no secret');
  assert.equal(countItems(f.db, f.home, null), 1);
  f.db.close();
});

test('a new query on the items table is noticed: every file that has one is listed with its number of queries', () => {
  // Every read of items that reaches a person goes through canSee (src/core/items.js and src/core/dashboard.js). The queries
  // counted here are the ones that do that, or that never show a thing (counts for the admin, a sweep of photos, the rename of a
  // holder, a lend check that is filtered afterwards, the boxes of a move, whose things are filtered by canSee before a person is told, the count of a lone member's own things before they join another home, the secrets of a home that a removed member is named in). A new query changes a number and fails here: add it only after asking
  // whether what it reads can reach a person, and if so give it a viewer.
  const root = fileURLToPath(new URL('../src', import.meta.url));
  const hits = {};
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, name.name);
      if (name.isDirectory()) walk(full);
      else if (name.name.endsWith('.js')) {
        const n = (fs.readFileSync(full, 'utf8').match(/FROM items\b/g) ?? []).length;
        if (n > 0) hits[path.relative(root, full).replaceAll('\\', '/')] = n;
      }
    }
  };
  walk(root);
  assert.deepEqual(hits, { 'core/admin.js': 3, 'core/dashboard.js': 2, 'core/homes.js': 7, 'core/items.js': 16, 'core/move.js': 1, 'core/photo-sweep.js': 1, 'core/reminders.js': 1 });
  for (const file of ['agent.js', 'brain.js', 'group.js', 'home-api.js', 'home-list.js', 'home-export.js', 'server.js', 'inbound.js']) assert.equal(hits[file], undefined, `${file} reads items only through src/core/items.js`);
});

// ---- the chat: what the member is told, and what the others are given ----

const A = '+10000000001'; // Anna, the owner
const B = '+10000000002'; // Tom
const C = '+10000000003'; // Mia
const textOf = (r) => r?.parts?.[0]?.value;

/** A home with Anna (owner), Tom and Mia, a clock on 16 December 2026, and a fake brain that keeps every input it was given. */
async function house(t, { clock = T0 } = {}) {
  const w = await makeWorld();
  t.after(w.cleanup);
  w.clock.t = clock;
  await w.send(A, 'START');
  await joinWithApproval(w, A, B);
  await joinWithApproval(w, A, C);
  const member = (sender) => memberRowByChat(w.db, chatIdFor(sender));
  setMemberName(w.db, member(A).id, 'Anna');
  setMemberName(w.db, member(B).id, 'Tom');
  setMemberName(w.db, member(C).id, 'Mia');
  const home = member(A).home_id;
  const say = async (sender, words, partial, extra) => {
    w.brain.next = decision(partial);
    try {
      return await w.send(sender, words, extra);
    } finally {
      w.brain.next = decision();
    }
  };
  /** What the model was given for the last message: the catalog names and places, and the whole input. */
  const lastInput = () => w.brain.calls.at(-1);
  const rows = () => w.db.prepare('SELECT * FROM items ORDER BY rowid').all();
  const secretRow = (name = 'skateboard') => rows().find((r) => r.name === name);
  return { w, member, home, say, lastInput, rows, secretRow };
}

const board = (place, secret, extra = {}) => ({ type: 'add_items', place, use_photo: false, ...(secret ? { secret } : {}), items: [{ name: 'skateboard' }], ...extra });
const MIA_WON = "\u{1F92B} Mia won't see it here before December 26.";

test('a present for Mia: saved, kept from her until 26 December, and the line is the app\'s, not the model\'s', async (t) => {
  const h = await house(t);
  const r = await h.say(A, "A present for Mia: a skateboard in the attic, don't tell her", { reply: 'Saved the skateboard in the attic.', actions: [board('attic', { from: ['Mia'], until: null })] });
  assert.equal(textOf(r), `Saved the skateboard in the attic.\n\n${MIA_WON}`);
  assert.equal(r.secret, true, 'told to the mirror');
  assert.equal(r.mirror, false);
  const row = h.secretRow();
  assert.equal(row.secret_until, '2026-12-25', 'the Christmas rule');
  assert.deepEqual(JSON.parse(row.secret), { by: h.member(A).id, from: [h.member(C).id], names: ['Mia'] });
  assert.equal(row.place, 'attic');
  // what each of the three is given for the next question
  await h.say(C, 'what is in the attic?', { reply: 'Nothing saved there.' });
  assert.deepEqual([h.lastInput().catalog.map((c) => c.name), h.lastInput().places], [[], []], 'Mia: no trace');
  await h.say(B, 'what is in the attic?', { reply: 'A skateboard.' });
  assert.deepEqual(h.lastInput().catalog.map((c) => [c.name, c.secret]), [['skateboard', 'secret from Mia before 2026-12-26']], 'Tom sees it and is told it is one');
  await h.say(A, 'what is in the attic?', { reply: 'A skateboard.' });
  assert.equal(h.lastInput().catalog[0].secret, 'secret from Mia before 2026-12-26');
});

test('the line says who, and until when, in the language of the reply, in every language', async (t) => {
  const lines = {
    en: MIA_WON,
    de: '\u{1F92B} Mia sieht das hier nicht vor dem 26. Dezember.',
    es: '\u{1F92B} Mia no lo verá aquí antes del 26 de diciembre.',
    fr: '\u{1F92B} Mia ne le verra pas ici avant le 26 décembre.',
  };
  for (const [lang, line] of Object.entries(lines)) {
    const h = await house(t);
    const r = await h.say(A, 'A present for Mia in the attic', { lang, reply: 'ok', actions: [board('attic', { from: ['Mia'], until: null })] });
    assert.ok(textOf(r).endsWith(`\n\n${line}`), `${lang}: ${textOf(r)}`);
  }
  const h = await house(t);
  const ar = await h.say(A, 'A present for Mia in the attic', { lang: 'ar', reply: 'ok', actions: [board('attic', { from: ['Mia'], until: null })] });
  assert.match(textOf(ar), /^ok\n\n\u{1F92B} .*Mia.*26/su);
  assert.doesNotMatch(textOf(ar), /[\u2013\u2014]/);
});

test('with no person named, no date and no Christmas: only the member sees it, until they say so', async (t) => {
  const h = await house(t, { clock: Date.UTC(2026, 6, 1, 10) });
  const r = await h.say(A, "I hid a surprise in the garage, don't tell anyone", { reply: 'Saved it in the garage.', actions: [board('garage', { from: [], until: null })] });
  assert.equal(textOf(r), 'Saved it in the garage.\n\n\u{1F92B} Only you can see it until you tell me.');
  assert.equal(h.secretRow().secret_until, null);
  await h.say(B, 'what is in the garage?', { reply: 'Nothing.' });
  assert.deepEqual(h.lastInput().catalog, []);
  await h.say(C, 'what is in the garage?', { reply: 'Nothing.' });
  assert.deepEqual(h.lastInput().catalog, []);
});

test('with a person and no date outside Christmas: "until you tell me"; with a date from the member: the day after it', async (t) => {
  const h = await house(t, { clock: Date.UTC(2026, 6, 1, 10) });
  const open = await h.say(A, "a surprise for Mia in the attic, don't tell her", { reply: 'Saved.', actions: [board('attic', { from: ['Mia'], until: null })] });
  assert.equal(textOf(open), "Saved.\n\n\u{1F92B} Mia won't see it here until you tell me.");
  const dated = await h.say(A, "a surprise for Mia in the cellar until 12 July, don't tell her", {
    reply: 'Saved.',
    actions: [{ type: 'add_items', place: 'cellar', use_photo: false, secret: { from: ['Mia'], until: '2026-07-12' }, items: [{ name: 'cake' }] }],
  });
  assert.equal(textOf(dated), "Saved.\n\n\u{1F92B} Mia won't see it here before July 13.");
});

test('two people at once: both names in the line, and both are kept out', async (t) => {
  const h = await house(t);
  const r = await h.say(A, "A present for Mia and Tom, don't tell them", { reply: 'Saved.', actions: [board('attic', { from: ['Mia', 'Tom'], until: null })] });
  assert.equal(textOf(r), "Saved.\n\n\u{1F92B} Mia, Tom won't see it here before December 26.");
  await h.say(B, 'what is in the attic?', { reply: 'Nothing.' });
  assert.deepEqual(h.lastInput().catalog, []);
  await h.say(C, 'what is in the attic?', { reply: 'Nothing.' });
  assert.deepEqual(h.lastInput().catalog, []);
});

test('a name that is nobody, "my wife", or one name that is nobody next to one that is: kept from everybody but the member, and the line says so', async (t) => {
  const h = await house(t);
  for (const who of [['Zed'], ['my wife'], ['Mia', 'Zed']]) {
    const r = await h.say(A, "A present, don't tell", { reply: 'Saved.', actions: [{ ...board('attic', { from: who, until: null }), items: [{ name: `thing ${who.join('-')}` }] }] });
    assert.equal(textOf(r), 'Saved.\n\n\u{1F92B} Only you can see it before December 26.', who.join());
  }
  await h.say(B, 'what is there?', { reply: 'Nothing.' });
  assert.deepEqual(h.lastInput().catalog, []);
  await h.say(C, 'what is there?', { reply: 'Nothing.' });
  assert.deepEqual(h.lastInput().catalog, []);
});

test('fail safe: "don\'t tell her" and the model forgot the marker: it is saved as a secret from everybody but the member', async (t) => {
  const h = await house(t);
  const r = await h.say(A, "I hid Mia's gift in the attic, don't tell her", { reply: 'Saved the gift in the attic.', actions: [board('attic', null, { items: [{ name: 'gift' }] })] });
  assert.equal(textOf(r), 'Saved the gift in the attic.\n\n\u{1F92B} Only you can see it before December 26.');
  assert.ok(h.secretRow('gift').secret);
  await h.say(C, 'is there a gift?', { reply: 'Nothing.' });
  assert.deepEqual(h.lastInput().catalog, []);
});

test('fail safe over two messages: the open question remembers the words, and the answer "in the attic" is a secret too', async (t) => {
  const h = await house(t);
  const first = await h.say(A, "I hid Mia's gift, don't tell her", { reply: 'Where did you put it?', actions: [{ type: 'need_place', items: [{ name: 'gift' }] }] });
  assert.equal(textOf(first), 'Where did you put it?');
  assert.equal(first.secret, true, 'the question is not public either');
  assert.match(JSON.stringify(h.w.db.prepare('SELECT payload FROM pending').all()), /don't tell her/);
  const second = await h.say(A, 'in the attic', { reply: 'Saved the gift in the attic.', actions: [board('attic', null, { items: [{ name: 'gift' }] })] });
  assert.equal(textOf(second), 'Saved the gift in the attic.\n\n\u{1F92B} Only you can see it before December 26.');
  assert.equal(second.secret, true);
  assert.ok(h.secretRow('gift').secret);
  await h.say(C, 'what is in the attic?', { reply: 'Nothing.' });
  assert.deepEqual(h.lastInput().catalog, []);
  assert.equal(h.w.db.prepare('SELECT COUNT(*) AS n FROM pending').get().n, 0, 'nothing left open');
});

test('a thing with the word in its name, or only hidden with nobody kept from it, is an ordinary save: no line, no secret', async (t) => {
  const h = await house(t);
  const santa = await h.say(A, 'The Secret Santa box is in the closet', { reply: 'Saved the Secret Santa box in the closet.', actions: [board('closet', null, { items: [{ name: 'Secret Santa box' }] })] });
  assert.equal(textOf(santa), 'Saved the Secret Santa box in the closet.');
  const key = await h.say(A, 'I hid the spare key under the pot', { reply: 'Saved the spare key under the pot.', actions: [board('under the pot', null, { items: [{ name: 'spare key' }] })] });
  assert.equal(textOf(key), 'Saved the spare key under the pot.');
  assert.ok(h.rows().every((r) => !r.secret));
  await h.say(C, 'where is the spare key?', { reply: 'Under the pot.' });
  assert.equal(h.lastInput().catalog.length, 2, 'Mia sees both');
});

test('a reply that promises something is not sent: the app says what is true', async (t) => {
  const h = await house(t);
  const r = await h.say(A, 'A present for Mia in the attic', { reply: 'Your secret is safe with me, nobody else will see it!', actions: [board('attic', { from: ['Mia'], until: null })] });
  assert.equal(textOf(r), `Done.\n\n${MIA_WON}`);
});

test('opening: "you can tell Mia now" makes it an ordinary thing for everybody, with its own line', async (t) => {
  const h = await house(t);
  await h.say(A, 'A present for Mia in the attic', { reply: 'ok', actions: [board('attic', { from: ['Mia'], until: null })] });
  const id = h.secretRow().id;
  const r = await h.say(A, 'you can tell Mia now', { reply: 'Okay, it is no secret.', actions: [{ type: 'set_secret', item_id: id, from: null, until: null, new_place: null }] });
  assert.equal(textOf(r), 'Done.\n\nNot a secret any more: everybody at home can see it.', 'a reply that talks about the secret is replaced');
  assert.equal(r.secret, true, 'this turn was still about a secret');
  assert.equal(h.secretRow().secret, null);
  await h.say(C, 'what is in the attic?', { reply: 'A skateboard.' });
  assert.equal(h.lastInput().catalog.length, 1, 'Mia sees it now');
  assert.equal(h.lastInput().catalog[0].secret, undefined);
});

test('making a saved thing secret: it leaves the list of the person at once, and undo brings it back', async (t) => {
  const h = await house(t);
  await h.say(A, 'the skateboard is in the attic', { reply: 'Saved.', actions: [board('attic', null)] });
  const id = h.secretRow().id;
  await h.say(C, 'where is the skateboard?', { reply: 'In the attic.' });
  assert.equal(h.lastInput().catalog.length, 1);
  const r = await h.say(A, "it is a present for Mia, don't tell her", { reply: 'Okay.', actions: [{ type: 'set_secret', item_id: id, from: ['Mia'], until: null, new_place: null }] });
  assert.equal(textOf(r), `Okay.\n\n${MIA_WON}`);
  await h.say(C, 'where is the skateboard?', { reply: 'I do not know.' });
  assert.deepEqual(h.lastInput().catalog, []);
  const undone = await h.w.send(A, 'undo');
  assert.match(textOf(undone), /skateboard/i);
  assert.equal(undone.secret, true, 'the undo of a secret is not public');
  await h.say(C, 'where is the skateboard?', { reply: 'In the attic.' });
  assert.equal(h.lastInput().catalog.length, 1, 'Mia sees it again');
});

test('somebody else may not open it: the one line says who may, and nothing changes', async (t) => {
  const h = await house(t);
  await h.say(A, 'A present for Mia in the attic', { reply: 'ok', actions: [board('attic', { from: ['Mia'], until: null })] });
  const id = h.secretRow().id;
  const r = await h.say(B, "the skateboard is no secret any more", { reply: 'Done, opened!', actions: [{ type: 'set_secret', item_id: id, from: null, until: null, new_place: null }] });
  assert.equal(textOf(r), 'Only Anna can change this secret.');
  assert.equal(r.secret, true);
  assert.ok(h.secretRow().secret, 'still a secret');
  // Tom does not name the thing: "only Anna can open it" would tell him that there is one, so he gets the answer about presents
  const vague = await h.say(B, 'you can tell everybody now', { reply: 'Done, opened!', actions: [{ type: 'set_secret', item_id: id, from: null, until: null, new_place: null }] });
  assert.equal(textOf(vague), COPY.presentSilent.en);
  assert.equal(vague.secret, true);
  assert.ok(h.secretRow().secret, 'still a secret');
  // Mia cannot even tell that it exists: the answer for a thing she cannot see is the one for a thing that is not there
  const mia = await h.say(C, "it's no secret any more", { reply: 'Done, opened!', actions: [{ type: 'set_secret', item_id: id, from: null, until: null, new_place: null }] });
  const nothing = await h.say(C, "it's no secret any more", { reply: 'Done, opened!', actions: [{ type: 'set_secret', item_id: 'no-such-id', from: null, until: null, new_place: null }] });
  assert.equal(textOf(mia), textOf(nothing));
  assert.equal(textOf(mia), COPY.notFound.en);
  assert.ok(h.secretRow().secret);
});

test('the member who keeps it can ask about it, and that turn is not public; the person kept out gets nothing of it', async (t) => {
  const h = await house(t);
  await h.say(A, 'A present for Mia in the attic', { reply: 'ok', actions: [board('attic', { from: ['Mia'], until: null })] });
  const id = h.secretRow().id;
  const asked = await h.say(A, 'where is the skateboard?', { reply: 'The skateboard is in the attic.', show_photos: [id] });
  assert.equal(textOf(asked), 'The skateboard is in the attic.');
  assert.equal(asked.secret, true, 'the answer names a secret thing: off the mirror');
  assert.equal(asked.mirror, false);
  const other = await h.say(B, 'where is the skateboard?', { reply: 'The skateboard is in the attic.', show_photos: [id] });
  assert.equal(other.secret, true, 'Tom may see it too, so this turn is not public either');
  const mia = await h.say(C, 'where is the skateboard?', { reply: "I don't know a skateboard.", show_photos: [id] });
  assert.equal(textOf(mia), "I don't know a skateboard.");
  assert.equal(mia.secret, undefined, 'an ordinary turn');
  assert.equal(mia.parts.length, 1, 'no photo for her');
});

test('"I can\'t find it" by the person kept out gets the answer for a thing that is not saved, never its trail', async (t) => {
  const h = await house(t);
  await h.say(A, 'A present for Mia in the attic', { reply: 'ok', actions: [board('attic', { from: ['Mia'], until: null })] });
  const id = h.secretRow().id;
  const hidden = await h.say(C, "I can't find the skateboard", { reply: 'x', actions: [{ type: 'trace_item', item_id: id }] });
  const none = await h.say(C, "I can't find the skateboard", { reply: 'x', actions: [{ type: 'trace_item', item_id: 'no-such-id' }] });
  assert.equal(textOf(hidden), textOf(none));
  assert.ok(!/attic|Anna/.test(textOf(hidden)));
  const mine = await h.say(A, "I can't find the skateboard", { reply: 'x', actions: [{ type: 'trace_item', item_id: id }] });
  assert.match(textOf(mine), /attic/);
  assert.equal(mine.secret, true);
});

test('the model is told the names of the people at home; the person kept out cannot move, rename or delete it', async (t) => {
  const h = await house(t);
  await h.say(A, 'A present for Mia in the attic', { reply: 'ok', actions: [board('attic', { from: ['Mia'], until: null })] });
  assert.deepEqual([...h.lastInput().people].sort(), ['Anna', 'Mia', 'Tom']);
  const id = h.secretRow().id;
  const r = await h.say(C, 'I moved the skateboard to the garage', { reply: 'Moved.', actions: [{ type: 'move_item', item_id: id, new_place: 'garage' }] });
  assert.equal(textOf(r), COPY.notFound.en, 'the same as for a thing that does not exist');
  assert.equal(h.secretRow().place, 'attic');
  const rename = await h.say(C, 'rename it', { reply: 'Renamed.', actions: [{ type: 'rename_item', item_id: id, new_name: 'bike' }] });
  assert.equal(textOf(rename), COPY.notFound.en);
  const del = await h.say(C, 'delete it', { reply: 'Deleted.', actions: [{ type: 'delete_item', item_id: id }] });
  assert.equal(textOf(del), COPY.notFound.en);
  assert.equal(h.secretRow().deleted_at, null);
});

test('forget everything counts only what the member may see', async (t) => {
  const h = await house(t);
  await h.say(A, 'A present for Mia in the attic', { reply: 'ok', actions: [board('attic', { from: ['Mia'], until: null })] });
  await h.say(A, 'the spade is in the shed', { reply: 'ok', actions: [board('shed', null, { items: [{ name: 'spade' }] })] });
  setMemberRights(h.w.db, h.member(C).id, { canErase: true });
  const ask = await h.say(C, 'delete everything', { reply: 'x', actions: [{ type: 'forget_all_request' }] });
  assert.equal(textOf(ask), COPY.forgetAsk.en(1), 'one thing for Mia, not two');
  const owner = await h.say(A, 'delete everything', { reply: 'x', actions: [{ type: 'forget_all_request' }] });
  assert.equal(textOf(owner), COPY.forgetAsk.en(2), 'the keeper sees both');
});

// ---- the family group chat ----

async function groupHouse(t) {
  const h = await house(t);
  h.w.deps.linq = { startTyping: async () => {}, stopTyping: async () => {} };
  let n = 0;
  const say = (sender, words, partial) => {
    h.w.brain.next = decision(partial);
    return handleGroup({ eventId: `g${++n}`, messageId: `gm_${n}`, chatId: 'group_secret_1', isGroup: true, sender, service: 'iMessage', text: words, media: [], mentionsMe: false }, h.w.deps);
  };
  await say(A, 'Tag, hi');
  return { ...h, say };
}

test('in the family group a secret is refused with one line, nothing is saved and nothing is asked', async (t) => {
  const g = await groupHouse(t);
  const before = g.rows().length;
  const r = await g.say(A, "Tag, a present for Mia in the attic, don't tell her", { reply: 'Saved.', actions: [board('attic', { from: ['Mia'], until: null })] });
  assert.equal(textOf(r), COPY.groupSecret.en);
  assert.equal(r.secret, true);
  assert.equal(g.rows().length, before, 'nothing stored');
  // the model forgot the marker, the words say it: still refused
  const forgot = await g.say(A, "Tag, I hid Mia's gift in the attic, don't tell her", { reply: 'Saved.', actions: [board('attic', null)] });
  assert.equal(textOf(forgot), COPY.groupSecret.en);
  // and a question that would wait for the answer is not opened either
  const ask = await g.say(A, "Tag, I hid Mia's gift, don't tell her", { reply: 'Where?', actions: [{ type: 'need_place', items: [{ name: 'gift' }] }] });
  assert.equal(textOf(ask), COPY.groupSecret.en);
  assert.equal(g.w.db.prepare('SELECT COUNT(*) AS n FROM pending').get().n, 0);
  assert.equal(g.rows().length, before);
  for (const lang of ['de', 'es', 'fr', 'ar']) assert.ok(COPY.groupSecret[lang].length > 20 && !/[\u2013\u2014]/.test(COPY.groupSecret[lang]), lang);
});

test('in the family group a thing kept secret is not there for anybody, also not for the member who keeps it, and undo leaves it alone', async (t) => {
  const g = await groupHouse(t);
  g.w.brain.next = decision({ reply: 'ok', actions: [board('attic', { from: ['Mia'], until: null })] });
  await g.w.send(A, 'A present for Mia in the attic');
  const id = g.secretRow().id;
  await g.say(A, 'Tag, what is in the attic?', { reply: 'Nothing saved there.' });
  assert.deepEqual([g.lastInput().catalog, g.lastInput().places], [[], []], 'the group is given no secret, not even for the keeper');
  const trace = await g.say(B, 'Tag, where is the skateboard?', { reply: 'x', actions: [{ type: 'trace_item', item_id: id }] });
  assert.ok(!/attic/.test(textOf(trace)), 'no trail in the group');
  // undo in the group: the last step of Anna is the secret save, which must stay for the private chat
  const undone = await g.say(A, 'Tag, undo', {});
  assert.equal(textOf(undone), COPY.nothingToUndo.en);
  assert.equal(g.secretRow().deleted_at, null, 'still saved');
  assert.equal(g.lastInput().lastAction, undefined, 'the model does not even hear of the step');
  const back = await g.w.send(A, 'undo');
  assert.match(textOf(back), /skateboard/i, 'in the private chat it still can');
});

// ---- the public feed of turns ----

function mirror({ handle, mirrorSender = true }) {
  const recorded = [];
  const processInbound = createInboundProcessor({
    agentDeps: { fake: true },
    handle,
    deliver: async () => ({ mediaSent: 0, textOnlyFallback: false }),
    record: (turn) => recorded.push(turn),
    ping: () => {},
    log: () => {},
    now: () => 10_000,
    coalesceMs: 0,
    isMirrorSender: () => mirrorSender,
  });
  return { processInbound, recorded };
}
const sms = (words) => ({
  event_type: 'message.received',
  event_id: 'evt_s',
  data: { chat: { id: 'chat_9', is_group: false }, sender_handle: { handle: '+14155550123', service: 'iMessage' }, parts: [{ type: 'text', value: words }] },
});
const answer = (extra = {}) => ({ parts: [{ type: 'text', value: 'Saved.' }], summary: 'Saved.', ...extra });

test('the public feed: a turn about a secret is not public, in or out; any other turn of a listed number still is', async () => {
  const secret = mirror({ handle: async () => answer({ secret: true, mirror: false }) });
  await secret.processInbound(sms("a present for Mia in the attic, don't tell her"), 10_000);
  assert.deepEqual(secret.recorded.map((r) => [r.direction, r.public]), [['in', false], ['out', false]]);
  const plain = mirror({ handle: async () => answer() });
  await plain.processInbound(sms('the spade is in the shed'), 10_000);
  assert.deepEqual(plain.recorded.map((r) => [r.direction, r.public]), [['in', true], ['out', true]], 'as it was');
  const other = mirror({ handle: async () => answer(), mirrorSender: false });
  await other.processInbound(sms('the spade is in the shed'), 10_000);
  assert.deepEqual(other.recorded.map((r) => [r.direction, r.public]), [['in', false], ['out', false]], 'a number that is not listed was never public');
});

test('the public feed: when the answer fails, the incoming turn is not public either (it may have been about a secret)', async () => {
  const failing = mirror({ handle: async () => { throw new Error('boom'); } });
  await failing.processInbound(sms('a present for Mia'), 10_000).catch(() => {});
  assert.deepEqual(failing.recorded.map((r) => [r.direction, r.public]), [['in', false]]);
});

test('the public feed: the incoming turn is written once the answer is known, never before it', async () => {
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const slow = mirror({ handle: async () => { await gate; return answer({ secret: true, mirror: false }); } });
  const done = slow.processInbound(sms("a present for Mia, don't tell her"), 10_000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(slow.recorded, [], 'nothing is written while the model is working');
  release();
  await done;
  assert.deepEqual(slow.recorded.map((r) => r.public), [false, false]);
});

test('the server log of a turn never holds the words of a secret', async () => {
  const logs = [];
  const processor = createInboundProcessor({
    agentDeps: { fake: true },
    handle: async () => answer({ secret: true, mirror: false, summary: 'Saved the skateboard in the attic. Mia will not see it.' }),
    deliver: async () => ({ mediaSent: 0, textOnlyFallback: false }),
    record: () => {},
    ping: () => {},
    log: (line) => logs.push(line),
    now: () => 10_000,
    coalesceMs: 0,
    isMirrorSender: () => true,
  });
  await processor(sms('a present for Mia, a skateboard in the attic, secret'), 10_000);
  const all = logs.join('\n');
  for (const word of ['Mia', 'skateboard', 'attic', 'present', 'secret']) assert.ok(!all.includes(word), `"${word}" is not in the log`);
});

// ---- the file on disk ----

test('the secret is written sealed: the names of the people it is kept from are not readable in the database file', async (t) => {
  const dir = await tempDir(t, 'secret-seal-');
  const file = path.join(dir, 'app.db');
  const db = openDb(file, { dataKey: KEY_A });
  const first = createHomeFor(db, { senderHash: 'h1', chatId: 'chat_1', now: T0 });
  const second = createHomeFor(db, { senderHash: 'h2', chatId: 'chat_2', now: T0 });
  joinHome(db, second.member, first.home.invite_code, { now: T0 + 1 });
  setMemberName(db, first.member.id, 'Annelise');
  setMemberName(db, second.member.id, 'Zebrafinch');
  addItems(db, {
    home: first.home.id,
    member: first.member.id,
    place: 'attic, behind the quartzmoon',
    items: [{ name: 'Glowberry', description: '', tags: [], seasonal: null }],
    secret: { from: [second.member.id], names: ['Zebrafinch'], until: '2026-12-25' },
    now: T0,
  });
  assert.deepEqual(catalog(db, first.home.id, second.member.id, undefined, T0 + 1), []);
  assert.equal(catalog(db, first.home.id, first.member.id, undefined, T0 + 1)[0].secret, 'secret from Zebrafinch before 2026-12-26', 'it reads back');
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  db.close();
  assert.deepEqual(await findInFiles(dir, ['Zebrafinch', 'Glowberry', 'quartzmoon']), [], 'nothing readable on disk');
  // the day is plain on purpose (it is no name, and the opening is decided without the key)
  const again = openDb(file, { dataKey: KEY_A });
  assert.equal(again.prepare('SELECT secret_until FROM items').get().secret_until, '2026-12-25');
  again.close();
});

test('secretText names the people and the first day it is open; "everyone" when nobody was named', () => {
  const names = new Map([['m', 'Mia'], ['t', 'Tom']]);
  assert.equal(secretText({ secret: JSON.stringify({ by: 'a', from: ['m', 't'], names: [] }), secret_until: '2026-12-25' }, names), 'secret from Mia + Tom before 2026-12-26');
  assert.equal(secretText({ secret: JSON.stringify({ by: 'a', from: null, names: [] }), secret_until: null }, names), 'secret from everyone');
  assert.equal(secretText({ secret: null }, names), '');
  assert.equal(foldName('Ünï'), 'uni');
});

// ---- more: the question before anything is kept, and the present hint with a catalog ----

test('the question "where is it?" for something to be kept secret promises nothing, whatever the model wrote', async (t) => {
  const h = await house(t);
  const r = await h.say(A, "I hid a surprise in the garage, don't tell anyone", { reply: "OK, I won't tell anyone. Where exactly?", actions: [{ type: 'need_place', items: [{ name: 'surprise' }] }] });
  assert.equal(textOf(r), COPY.wherePut.en);
  assert.equal(r.secret, true);
  // a question that promises nothing is left as the model wrote it
  const plain = await h.say(A, "I hid a surprise in the garage, don't tell anyone", { reply: 'Where exactly in the garage?', actions: [{ type: 'need_place', items: [{ name: 'surprise' }] }] });
  assert.equal(textOf(plain), 'Where exactly in the garage?');
  for (const lang of ['ar', 'de', 'es', 'fr']) assert.ok(COPY.wherePut[lang].length > 5 && !/[\u2013\u2014]/.test(COPY.wherePut[lang]), lang);
});

test('the present hint names the presents in the member\'s own CATALOG and whom they are for; wrapping paper is none', async () => {
  const catalog = [
    { id: 'g1', name: 'Present for Sara: a book', description: '', place: 'study', tags: ['present', 'book'], seasonal: null, added_by_name: 'Tom', updated_at: T0 },
    { id: 'g2', name: 'Wrapping paper', description: '', place: 'hall closet', tags: ['gift wrap'], seasonal: null, added_by_name: 'Tom', updated_at: T0 },
    { id: 'g3', name: 'Skateboard', description: '', place: 'attic', tags: [], seasonal: null, added_by_name: 'Sara', updated_at: T0, secret: 'secret from Mia before 2026-12-26' },
    { id: 'g4', name: 'Passports', description: '', place: 'office', tags: ['documents'], seasonal: null, added_by_name: 'Sara', updated_at: T0 },
  ];
  const places = ['study', 'hall closet', 'attic', 'office'];
  // their own present, and none is for them: somebody else's is no answer, so nothing is named
  const ownQuestion = await userTextFor('where is my present?', { catalog, places });
  assert.match(ownQuestion, PRESENT_NOTE);
  assert.doesNotMatch(ownQuestion.split('\n').find((l) => l.startsWith('PRESENTS')), /Skateboard|a book/);
  const both = await userTextFor('which presents are there?', { catalog, places });
  assert.match(both, /MEMBER may know everything about these: "Present for Sara: a book" \(id g1\); "Skateboard" \(id g3, hidden from Mia, not from MEMBER\)\./);
  assert.match(both, /When MESSAGE means none of them, the whole reply is "No peeking!"/);
  const keeper = await userTextFor("where did I put Mia's present?", { catalog: [catalog[2], catalog[3]], places });
  assert.match(keeper, /"Skateboard" \(id g3, hidden from Mia/);
  assert.match(keeper, /the reply gives its name and its place from its CATALOG line/);
  assert.doesNotMatch(keeper, /No peeking/, 'the present is named by its person: nothing to refuse');
  // a present that is no secret any more, asked for by the person it is for
  const opened = [{ ...catalog[2], secret: undefined, description: 'Christmas gift for Mia' }, catalog[3]];
  const mine = await userTextFor('where is my Christmas gift?', { catalog: opened, places, memberName: 'Mia' });
  assert.match(mine, /MEMBER may know everything about "Skateboard" \(id g3, Christmas gift for Mia, this one is for MEMBER\):/);
  assert.match(await userTextFor('where is my Christmas gift?', { catalog: opened, places, memberName: 'Leo' }), /in no CATALOG line MEMBER may be told about/);
  const none = await userTextFor('is there a present for me?', { catalog: [catalog[1], catalog[3]], places });
  assert.match(none, PRESENT_NOTE, 'wrapping paper and a passport are no presents');
  assert.match(none, /in no CATALOG line MEMBER may be told about/);
  assert.match(none, /never tell anybody about presents, surprises or secrets/);
});

test('a question about presents gets one answer, whether one is hidden or not, whatever the model says', async (t) => {
  const h = await house(t);
  const empty = await h.say(C, 'Where is my Christmas gift?', { reply: "I don't have anything saved for a Christmas gift." });
  assert.equal(textOf(empty), COPY.presentSilent.en);
  await h.say(A, 'A present for Mia in the attic', { reply: 'ok', actions: [board('attic', { from: ['Mia'], until: null })] });
  const hidden = await h.say(C, 'Where is my Christmas gift?', { reply: 'No gift for you is saved yet.' });
  assert.equal(textOf(hidden), textOf(empty));
  const birthday = await h.say(C, 'Is there anything for my birthday?', { reply: 'Nothing I have saved is marked for your birthday.' });
  assert.equal(textOf(birthday), textOf(empty));
  // the keeper still gets an answer, and a question about what the app can do is no question about a present
  const keeper = await h.say(A, "Where is Mia's present?", { reply: 'The skateboard is in the attic.', show_photos: [h.secretRow().id] });
  assert.equal(textOf(keeper), 'The skateboard is in the attic.');
  const can = await h.say(C, 'Can you keep a present secret?', { reply: 'Yes. Tell me what it is, where it is and who must not know.' });
  assert.equal(textOf(can), 'Yes. Tell me what it is, where it is and who must not know.');
});

test('"delete the gift": a secret is only removed in chat by the member who keeps it', async (t) => {
  const h = await house(t);
  await h.say(A, 'A present for Mia in the attic', { reply: 'ok', actions: [board('attic', { from: ['Mia'], until: null })] });
  const id = h.secretRow().id;
  h.w.db.prepare('UPDATE members SET can_delete = 1').run();
  const vague = await h.say(B, 'delete the gift', { reply: 'Done, removed.', actions: [{ type: 'delete_item', item_id: id }] });
  assert.equal(textOf(vague), COPY.presentSilent.en);
  const named = await h.say(B, 'delete the skateboard', { reply: 'Done, removed.', actions: [{ type: 'delete_item', item_id: id }] });
  assert.equal(textOf(named), 'Only Anna can change this secret.');
  assert.equal(h.secretRow().deleted_at, null);
  const keeper = await h.say(A, 'delete the skateboard', { reply: 'Done, removed.', actions: [{ type: 'delete_item', item_id: id }] });
  assert.match(textOf(keeper), /removed/);
  assert.notEqual(h.secretRow().deleted_at, null);
});

test('a date the member never said is not used: Christmas presents open on 26 December, others stay closed', async (t) => {
  const h = await house(t);
  await h.say(A, "Mia's birthday present is in the attic", { reply: 'ok', actions: [board('attic', { from: ['Mia'], until: '2027-03-11' })] });
  assert.equal(h.secretRow().secret.until ?? null, null, 'no word about time, so no end');
});

test('"I can\'t find it": the hint says to trace only a thing that is in the catalog', async () => {
  for (const text of ["I can't find the skateboard", 'I lost my keys', 'ich finde die Schere nicht', 'no encuentro las tijeras', 'je ne trouve pas les ciseaux', 'مو لاقي المقص']) {
    assert.match(await userTextFor(text), /CAN NOT FIND: trace_item only/, text);
  }
  for (const text of ['where is the drill?', 'I found the keys', 'the drill is in the garage']) assert.doesNotMatch(await userTextFor(text), /CAN NOT FIND/, text);
});

test('a present for a person at home is kept from that person, also when the words do not say so: the hint tells the model', async () => {
  const note = await userTextFor("Tom's Christmas present is in the wardrobe", { people: ['Sara', 'Tom', 'Mia'] });
  assert.match(note, /A present or a surprise FOR a person at home/);
  assert.match(note, /is no secret/);
});

test('an answer about a thing somebody keeps secret leaves out what the model believes about who sees it and until when', async (t) => {
  const h = await house(t);
  await h.say(A, 'A present for Mia in the attic', { reply: 'ok', actions: [board('attic', { from: ['Mia'], until: null })] });
  const id = h.secretRow().id;
  const asked = await h.say(A, "where did I put Mia's present?", {
    reply: 'The skateboard is in the attic. It is a secret from Mia until Christmas Eve, so keep it out of sight.',
    show_photos: [id],
  });
  assert.equal(textOf(asked), 'The skateboard is in the attic.');
  assert.equal(asked.secret, true);
  // when everything the model said was about secrecy, the plain "Done." stands in
  const only = await h.say(A, 'what about the skateboard?', { reply: 'Nobody else will see the skateboard.', actions: [{ type: 'add_note', item_id: id, note: 'has a red bow' }] });
  assert.equal(textOf(only), 'Done.');
  // an answer about something that is no secret is left as it is
  await h.say(A, 'the spade is in the shed', { reply: 'ok', actions: [board('shed', null, { items: [{ name: 'spade' }] })] });
  const plain = await h.say(A, 'where is the spade?', { reply: 'The spade is in the shed. Nobody else will move it.' });
  assert.equal(textOf(plain), 'The spade is in the shed. Nobody else will move it.');
});

test('the model is told that a secret line of the CATALOG is not for the reply', async () => {
  const catalog = [{ id: 'i1', name: 'Skateboard', description: '', place: 'attic', tags: [], seasonal: null, added_by_name: 'Anna', updated_at: T0, secret: 'secret from Mia before 2026-12-26' }];
  const note = await userTextFor('where is the skateboard?', { catalog, places: ['attic'] });
  assert.match(note, /SECRET LINES/);
  assert.match(note, /never say in the reply who can or cannot see it/);
  assert.doesNotMatch(await userTextFor('where is the skateboard?', { catalog: [{ ...catalog[0], secret: undefined }], places: ['attic'] }), /SECRET LINES/);
});
