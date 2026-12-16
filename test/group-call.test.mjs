// The rule for "this message calls the bot" in a group chat, the words that mean one whole message (leave, open a group),
// and the storage of the group links. Pure code and an in-memory database: no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openDb } from '../src/store.js';
import { cryptoOf, isEncrypted } from '../src/core/crypto.js';
import { createHomeFor } from '../src/core/homes.js';
import {
  ANSWER_WINDOW_MS,
  callsTag,
  expectAnswer,
  groupHome,
  groupScope,
  isLeaveCommand,
  isOpenGroupCommand,
  linkGroup,
  NUDGE_EVERY_MS,
  sayOnce,
  takeAnswer,
  unlinkGroup,
} from '../src/core/groups.js';
import { COPY, isGreeting } from '../src/agent.js';
import { isGroupCall } from '../src/group.js';
import { SUPPORTED_LANGS } from '../src/lang.js';

// ---- the calling rule ----

// [message, what is left of it without the call]
const CALLS = [
  // English
  ['Tag, where is the charger?', 'where is the charger?'],
  ['tag where is the charger', 'where is the charger'],
  ['TAG, WHERE IS THE CHARGER', 'WHERE IS THE CHARGER'],
  ['Tag: the scissors are in the kitchen drawer', 'the scissors are in the kitchen drawer'],
  ['Hey Tag, where are the keys?', 'where are the keys?'],
  ['hey tag where are the keys', 'where are the keys'],
  ['hi Tag where is the tent', 'where is the tent'],
  ['hello tag, what can I cook?', 'what can I cook?'],
  ['ok Tag, undo that', 'undo that'],
  ['okay tag the drill is with Sam', 'the drill is with Sam'],
  ['@Tag where is the tent', 'where is the tent'],
  ['where is the charger, Tag?', 'where is the charger'],
  ['where is the charger Tag?', 'where is the charger'],
  ['where is the charger, tag', 'where is the charger'],
  ['Where is the charger? Tag?', 'Where is the charger?'],
  ['where are the keys @Tag', 'where are the keys'],
  ['Tag?', ''],
  ['@Tag', ''],
  ['Hi Tag', ''],
  ['hey tag!', ''],
  ['  Tag,   where is the tent  ', 'where is the tent'],
  ['Tag\nwhere is the tent', 'where is the tent'],
  // German
  ['Tag, wo ist das Ladegerät?', 'wo ist das Ladegerät?'],
  ['Tag wo ist die Schere', 'wo ist die Schere'],
  ['Hallo Tag, wo ist die Schere?', 'wo ist die Schere?'],
  ['Moin Tag wo sind die Schlüssel', 'wo sind die Schlüssel'],
  ['Wo ist die Schere, Tag?', 'Wo ist die Schere'],
  ['Wo ist die Schere Tag?', 'Wo ist die Schere'],
  ['Hey Tag, hier ist das Ladekabel in der Schublade', 'hier ist das Ladekabel in der Schublade'],
  // Spanish
  ['Tag, ¿dónde está el cargador?', '¿dónde está el cargador?'],
  ['Hola Tag, ¿dónde están las llaves?', '¿dónde están las llaves?'],
  ['oye Tag donde esta la tijera', 'donde esta la tijera'],
  ['¿Dónde está el cargador, Tag?', '¿Dónde está el cargador'],
  // French
  ['Tag, où est le chargeur ?', 'où est le chargeur ?'],
  ['Salut Tag, où sont les clés ?', 'où sont les clés ?'],
  ['Bonjour Tag où sont les ciseaux', 'où sont les ciseaux'],
  ['Où est le chargeur, Tag ?', 'Où est le chargeur'],
  // Arabic script: the name as تاغ, تاك, تاق, تاج, and Latin Tag in an Arabic sentence
  ['تاغ، أين الشاحن؟', 'أين الشاحن؟'],
  ['تاغ أين الشاحن', 'أين الشاحن'],
  ['يا تاغ وين المقص', 'وين المقص'],
  ['هاي تاغ أين المفاتيح؟', 'أين المفاتيح؟'],
  ['مرحبا تاك أين المقص', 'أين المقص'],
  ['تاق وين الشاحن', 'وين الشاحن'],
  ['تاج، وين المفاتيح؟', 'وين المفاتيح؟'],
  ['أين الشاحن، تاغ؟', 'أين الشاحن'],
  ['Tag، أين الشاحن؟', 'أين الشاحن؟'],
  ['أين الشاحن، Tag', 'أين الشاحن'],
];

const NO_CALLS = [
  // "tag" as an ordinary word
  'I bought a price tag for the shelf',
  'what is the price tag?',
  'Is that a name tag?',
  'can you tag me in the photo',
  'tag me when you arrive',
  'tag along with us',
  'tag team',
  'tagging people is fun',
  'the luggage tag is in the drawer',
  'Taggen wir das',
  // German: the day
  'Guten Tag',
  'Guten Tag zusammen',
  'Tag zusammen',
  'Tag allerseits',
  'Tag Leute',
  'Tag!',
  'Tag.',
  'Tag',
  'Schönen Tag euch allen',
  'Schönen Tag?',
  'Wie war dein Tag?',
  'Was für ein Tag?',
  'Jeden Tag das gleiche',
  'Tag der Arbeit',
  'Tag und Nacht',
  'Tag 3 der Reise',
  'Ich wünsche dir einen schönen Tag',
  'Die Tage werden länger',
  // Spanish and French words that look alike
  '¿Qué es el tag?',
  'Un tag sur le mur',
  // ordinary group talk
  'dinner is at 8',
  'who has the drill?',
  'ok thanks',
  'where are you?',
  'Gute Nacht',
  '',
  '   ',
  // Arabic words that start like the name
  'تاجر كبير',
  'اليوم يوم جميل',
  'أين الشاحن؟',
];

test('callsTag: names the bot at the start or the end of a message, in five languages, and returns the rest', () => {
  for (const [text, rest] of CALLS) assert.equal(callsTag(text), rest, text);
});

test('callsTag: "tag" in the middle of a sentence, the German day and ordinary talk are no call', () => {
  for (const text of NO_CALLS) assert.equal(callsTag(text), null, JSON.stringify(text));
  assert.equal(callsTag(undefined), null);
  assert.equal(callsTag(null), null);
});

test('callsTag: a call with nothing asked is the empty string, not null', () => {
  assert.equal(callsTag('Tag?'), '');
  assert.notEqual(callsTag('Tag?'), null);
});

test('isGroupCall: an iMessage mention of our line is a call whatever the words are, the name works without it', () => {
  assert.equal(isGroupCall({ text: 'where is the charger?', mentionsMe: true }), true);
  assert.equal(isGroupCall({ text: '', mentionsMe: true }), true);
  assert.equal(isGroupCall({ text: 'where is the charger?', mentionsMe: false }), false);
  assert.equal(isGroupCall({ text: 'Tag, where is the charger?', mentionsMe: false }), true);
  assert.equal(isGroupCall({ text: 'Guten Tag', mentionsMe: false }), false);
  assert.equal(isGroupCall({}), false);
});

// ---- the words of one whole message ----

test('leave, stop, bye: the whole message, in five languages, with polite words and any letter case', () => {
  for (const text of [
    'leave', 'Leave', 'LEAVE!', 'leave please', 'stop', 'Bye', 'goodbye', 'bye bye',
    'Tschüss', 'verlass die Gruppe', 'Verlasse die Gruppe bitte', 'stopp', 'geh weg',
    'salir', 'sal del grupo', 'adiós', 'adios', 'para por favor',
    'quitte le groupe', 'au revoir', 'arrête', 'quitte, s\'il te plaît',
    'غادر', 'اخرج من المجموعة', 'مع السلامة', 'وداعا', 'توقف', 'غادر من فضلك',
  ]) {
    assert.equal(isLeaveCommand(text), true, text);
  }
  for (const text of ['leave the keys in the drawer', 'stop by the shop', 'bye the way', 'where is the charger?', '', 'hi', 'the group is quiet']) {
    assert.equal(isLeaveCommand(text), false, text);
  }
});

test('the words the bot tells people to say are words it understands, in every language', () => {
  for (const lang of SUPPORTED_LANGS) {
    const quoted = (text) => [...text.matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    const [leave] = quoted(COPY.groupLinked[lang]);
    const rest = callsTag(leave);
    assert.notEqual(rest, null, `${lang}: ${leave} calls the bot`);
    assert.equal(isLeaveCommand(rest), true, `${lang}: ${leave} leaves`);
    for (const name of ['groupNeedOwner', 'groupLeft']) {
      const hello = quoted(COPY[name][lang]).at(-1);
      assert.equal(isGreeting(callsTag(hello)), true, `${lang}: ${hello} is a call that says hello`);
    }
  }
});

test('"group", "group chat", "open a group chat", "make a group": the whole message, in five languages', () => {
  for (const text of [
    'group', 'Group chat', 'family group', 'open a group chat', 'Make a group please', 'create a group chat',
    'Gruppe', 'Gruppenchat öffnen', 'Familiengruppe erstellen', 'mach eine Gruppe',
    'grupo', 'abre un grupo', 'crear un chat de grupo', 'grupo familiar',
    'groupe', 'ouvre un groupe', 'créer un groupe', 'groupe de discussion',
    'مجموعة', 'قروب', 'افتح قروب', 'سوي قروب', 'افتح مجموعة محادثة', 'جروب العائلة',
  ]) {
    assert.equal(isOpenGroupCommand(text), true, text);
  }
  for (const text of ['I have a group of friends', 'where is the group photo?', 'the group is quiet', 'leave', '', 'hi', 'groups']) {
    assert.equal(isOpenGroupCommand(text), false, text);
  }
});

// ---- links between groups and homes ----

test('a group is linked to exactly one home, found by a hash, and the chat id is sealed with the key', () => {
  const db = openDb(':memory:');
  const { home: a } = createHomeFor(db, { senderHash: 'hash-a', chatId: 'chat_a' });
  const { home: b } = createHomeFor(db, { senderHash: 'hash-b', chatId: 'chat_b' });
  assert.equal(groupHome(db, 'group-x'), null);
  linkGroup(db, { chatId: 'group-x', homeId: a.id, linkedBy: 'member-1', now: 1000 });
  assert.deepEqual(groupHome(db, 'group-x'), { homeId: a.id, linkedBy: 'member-1', createdAt: 1000 });
  assert.equal(groupHome(db, 'group-y'), null);

  // linking it again changes the home, never adds a second row
  linkGroup(db, { chatId: 'group-x', homeId: b.id, now: 2000 });
  assert.equal(groupHome(db, 'group-x').homeId, b.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM home_groups').get().n, 1);

  // the table never holds the chat id as plain text in the lookup column, and with a key not in the other one either
  const rows = db.prepare('SELECT * FROM home_groups').all();
  assert.equal(rows[0].chat_id, 'group-x', 'the app reads it back plain');
  assert.notEqual(rows[0].chat_hash, 'group-x');
  assert.match(rows[0].chat_hash, /^[0-9a-f]{64}$/);
  if (isEncrypted(db)) {
    const raw = cryptoOf(db).prepare('SELECT chat_id FROM home_groups').get();
    assert.match(raw.chat_id, /^enc1:/);
    assert.ok(!raw.chat_id.includes('group-x'));
  }
  assert.equal(groupScope(db, 'group-x').length, 16);
  assert.notEqual(groupScope(db, 'group-x'), groupScope(db, 'group-y'));

  assert.equal(unlinkGroup(db, 'group-x'), true);
  assert.equal(groupHome(db, 'group-x'), null);
  assert.equal(unlinkGroup(db, 'group-x'), false);
});

test('an old database gets the table when it is opened (the table is created, nothing else changes)', () => {
  const db = openDb(':memory:');
  assert.ok(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'home_groups'").get());
  db.exec('DROP TABLE home_groups');
  assert.equal(db.prepare("SELECT 1 AS x FROM sqlite_master WHERE name = 'home_groups'").get(), undefined);
});

// ---- what the bot remembers for a while ----

test('the answer to a question counts once, for two minutes, and only for the person asked in that group', () => {
  const t = 5_000_000;
  expectAnswer('g1', 'alice', t);
  assert.equal(takeAnswer('g1', 'bob', t + 1000), false, 'another person');
  assert.equal(takeAnswer('g2', 'alice', t + 1000), false, 'another group');
  assert.equal(takeAnswer('g1', 'alice', t + 1000), true);
  assert.equal(takeAnswer('g1', 'alice', t + 2000), false, 'exactly one message');

  expectAnswer('g1', 'alice', t);
  assert.equal(takeAnswer('g1', 'alice', t + ANSWER_WINDOW_MS + 1), false, 'too late');
  expectAnswer('g1', 'alice', t);
  assert.equal(takeAnswer('g1', 'alice', t + ANSWER_WINDOW_MS), true, 'the last moment still counts');
});

test('a line like "the owner has to say hi" is said once an hour per group and kind', () => {
  const t = 9_000_000;
  assert.equal(sayOnce('g-once', 'owner', t), true);
  assert.equal(sayOnce('g-once', 'owner', t + 1000), false);
  assert.equal(sayOnce('g-once', 'stranger', t + 1000), true, 'another kind of line');
  assert.equal(sayOnce('g-other', 'owner', t + 1000), true, 'another group');
  assert.equal(sayOnce('g-once', 'owner', t + NUDGE_EVERY_MS - 1), false);
  assert.equal(sayOnce('g-once', 'owner', t + NUDGE_EVERY_MS), true);
});
