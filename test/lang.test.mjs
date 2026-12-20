// Language detector, the reply language order and the fixed-copy table. No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SUPPORTED_LANGS, baseLang, detectLang, isCommonWord, resolveLang } from '../src/lang.js';
import { MORE_LANGUAGES } from '../src/core/more-languages.js';
import { COPY } from '../src/agent.js';
import { INVITE_WORDS } from '../src/core/homes.js';

// ---- detectLang ----

test('Arabic script means Arabic, even next to Latin letters or a code', () => {
  assert.equal(detectLang('وين المفاتيح؟'), 'ar');
  assert.equal(detectLang('مرحبا'), 'ar');
  assert.equal(detectLang('where is مفتاح'), 'ar');
  assert.equal(detectLang('JOIN TEA-31 مرحبا'), 'ar');
});

test('English, German, Spanish and French sentences are recognised', () => {
  const cases = {
    en: ['Where are my keys?', "Where's the drill", 'Put the scissors in the drawer please', 'The passport is in the top drawer', 'what is in the garage'],
    de: ['Wo ist die Schere?', 'Der Schlüssel liegt auf dem Tisch', 'Ich habe die Weihnachtsdeko auf den Dachboden gelegt', 'Wo sind meine Schlüssel'],
    es: ['¿Dónde está el pasaporte?', 'Guardé mis llaves en el cajón', 'Puse las tijeras en la cocina', 'dónde están los cargadores'],
    fr: ['Où est le passeport ?', 'Les clés sont dans le tiroir', "J'ai rangé mes clés sur la table", 'où sont les ciseaux'],
  };
  for (const [lang, list] of Object.entries(cases)) {
    for (const text of list) assert.equal(detectLang(text), lang, text);
  }
});

test('case and accents do not matter', () => {
  assert.equal(detectLang('DÓNDE ESTÁ EL PASAPORTE'), 'es');
  assert.equal(detectLang('OÙ EST LE PASSEPORT'), 'fr');
  assert.equal(detectLang('WO IST DIE SCHERE'), 'de');
  assert.equal(detectLang('WHERE IS THE DRILL'), 'en');
});

test('commands, codes, emoji and words nobody can place carry no signal', () => {
  for (const text of ['JOIN TEA-31', 'join maple 42', 'START', 'help', 'HELP', '?', '👋', '👍👍', '', '   ', '12345', 'ok', 'scissors', 'passport', 'Schere', null, undefined]) {
    assert.equal(detectLang(text), null, String(text));
  }
});

test('greetings and the help word of a language are a signal', () => {
  const cases = {
    en: ['hi', 'Hello', 'hiya', 'good morning', 'Good evening'],
    de: ['Hallo', 'moin', 'Servus', 'Guten Morgen', 'guten Tag', 'Guten Abend', 'Hilfe', 'HILFE!'],
    es: ['hola', 'Hola', 'Buenos días', 'buenas tardes', 'Buenas noches', 'ayuda'],
    fr: ['bonjour', 'Bonjour', 'bonsoir', 'Salut', 'coucou', 'aide'],
  };
  for (const [lang, list] of Object.entries(cases)) {
    for (const text of list) assert.equal(detectLang(text), lang, text);
  }
});

test('words every language uses are no signal, and neither is the English help command', () => {
  for (const text of ['hey', 'Hey!', 'ciao', 'Ciao', 'help', 'HELP', 'start', 'join']) assert.equal(detectLang(text), null, text);
});

test('a tie, or only words that several languages share, is no signal', () => {
  assert.equal(detectLang('la'), null);
  assert.equal(detectLang('de la'), null);
  assert.equal(detectLang('the die'), null);
  assert.equal(detectLang('en'), null);
});

test('no invite code word makes a JOIN command look like a language', () => {
  for (const word of INVITE_WORDS) {
    assert.equal(detectLang(`JOIN ${word.toUpperCase()}-42`), null, word);
    assert.equal(detectLang(`join ${word} 42`), null, word);
  }
});

test('only the first part of a very long message is scanned', () => {
  assert.equal(detectLang(`Wo ist die Schere ${'x '.repeat(5000)}`), 'de');
});

// ---- baseLang and resolveLang ----

test('baseLang keeps the language part of a code', () => {
  assert.equal(baseLang('de-DE'), 'de');
  assert.equal(baseLang('AR'), 'ar');
  assert.equal(baseLang('pt_BR'), 'pt');
  for (const bad of [null, undefined, '', '5', 'english language', 42]) assert.equal(baseLang(bad), null);
});

test('resolveLang: the message first, then preferred, then last detected, then English', () => {
  const member = { preferred_lang: 'de', lang: 'fr' };
  assert.equal(resolveLang('Where is the drill?', member), 'en', 'a. the message wins');
  assert.equal(resolveLang('مرحبا', member), 'ar', 'a. Arabic script wins');
  assert.equal(resolveLang('JOIN TEA-31', member), 'de', 'b. a code has no signal: preferred');
  assert.equal(resolveLang('', member), 'de');
  assert.equal(resolveLang('👋', { preferred_lang: null, lang: 'fr' }), 'fr', 'c. no preferred: last detected');
  assert.equal(resolveLang('', { lang: 'es' }), 'es');
  assert.equal(resolveLang('', { preferred_lang: null, lang: null }), 'en', 'd. English');
  assert.equal(resolveLang('', null), 'en');
  assert.equal(resolveLang('', undefined), 'en');
  assert.equal(resolveLang('scissors', { preferred_lang: 'ar' }), 'ar', 'Latin text nobody can place is no signal');
});

test('resolveLang uses the language part of a regional code', () => {
  assert.equal(resolveLang('', { lang: 'de-DE' }), 'de');
  assert.equal(resolveLang('', { preferred_lang: 'es', lang: 'de-AT' }), 'es');
});

// ---- the fixed copies ----

// Entries with their own arguments. Every other function entry takes the invite code and must show "JOIN <code>".
const OTHER_ARGS = {
  whichOne: [['red charger (office)', 'black charger (bedroom)']],
  whichOfMany: [7],
  forgetAsk: [3],
  joinLeaveAsk: [3],
  joinOwnerAsk: ['***14', '4821'],
  joinOwnerJoined: ['***14', 'Tom'],
  eraseNotAllowed: ['Tom'],
  deleteNotAllowed: ['Tom'],
  deleteNotAllowedRest: ['Tom'],
  erasedByMember: ['***14', 'Tom'],
  joinWrongCode: [2],
  dashboardLink: ['https://example.com/home#t=abc'],
  dashboardLinkRelative: ['/home#t=abc'],
  listCounts: [12, 4, 3],
  listSavedBy: ['Anna', '12 Dec 2026'],
  listHeldBy: ['Maria', '3 Dec'],
  listCount: [4],
  trailPlace: ['Cordless drill', 'garage, top shelf'],
  trailHeld: ['Maria', '3 Dec'],
  trailNoPlace: ['Cordless drill'],
  whereHome: ['Cordless drill'],
  trailPut: ['Omar', '12 Nov'],
  trailMoved: ['Omar', '12 Nov', 'basement'],
  trailPutYou: ['12 Nov'],
  trailMovedYou: ['12 Nov', 'basement'],
  trailPutUnnamed: ['12 Nov'],
  trailMovedUnnamed: ['12 Nov', 'basement'],
  listPhotosOmitted: [3],
  listFooterProof: ['abc123', '131.0.0.0', '4.2'],
  undone: ['Moved tent from attic to garage', 'tent'],
  extraPhotos: [6],
  photosUnreadable: [[2, 5]],
  groupOpenAsk: [3],
  groupOpened: [3],
  secretFromDate: ['Mia', false, '26 December'],
  secretFromOpen: ['Mia', false],
  secretOnlyDate: ['26 December'],
  secretNotYours: ['Anna'],
};

test('a place at home is a signal of its own: "Fridge" alone is English, whatever was written before', () => {
  for (const [t, lang] of [['Fridge', 'en'], ['kitchen drawer', 'en'], ['K\u00fchlschrank', 'de'], ['Keller', 'de'], ['la nevera', 'es'], ['Cocina', 'es'], ['frigo', 'fr'], ['garage', null], ['Box 7', null], ['JOIN TEA-31', null]]) assert.equal(detectLang(t), lang, t);
  assert.equal(resolveLang('Fridge', { lang: 'ar' }), 'en');
  assert.equal(resolveLang('garage', { lang: 'ar' }), 'ar');
  assert.equal(isCommonWord('fridge'), false, 'it still says which place is meant');
});

test('the lines added to an answer of the model are in more languages, complete and with the JOIN code', () => {
  const more = Object.keys(MORE_LANGUAGES.nameAsk);
  assert.ok(more.length >= 12 && more.every((l) => !SUPPORTED_LANGS.includes(l)));
  assert.deepEqual(Object.keys(MORE_LANGUAGES.welcomeLine), more);
  for (const lang of more) {
    assert.match(COPY.welcomeLine[lang]('TEA-31'), /JOIN TEA-31$/, lang);
    assert.ok(COPY.nameAsk[lang].length > 20, lang);
    assert.doesNotMatch(COPY.welcomeLine[lang]('TEA-31') + COPY.nameAsk[lang], /[\u2013\u2014]/, lang);
  }
});

test('every fixed reply exists in en, ar, de, es and fr, and keeps the JOIN command word', () => {
  assert.deepEqual(SUPPORTED_LANGS, ['en', 'ar', 'de', 'es', 'fr']);
  for (const [name, entry] of Object.entries(COPY)) {
    for (const lang of SUPPORTED_LANGS) {
      assert.ok(entry[lang], `${name} has ${lang}`);
      const text = typeof entry[lang] === 'function' ? entry[lang](...(OTHER_ARGS[name] ?? ['TEA-31'])) : entry[lang];
      assert.equal(typeof text, 'string');
      assert.ok(text.trim().length >= 3, `${name}.${lang} is not empty`);
      assert.doesNotMatch(text, /undefined|\[object/, `${name}.${lang}`);
      assert.doesNotMatch(text, /[\u2013\u2014]/, `${name}.${lang} has no em or en dash`);
      if (typeof entry[lang] === 'function' && !OTHER_ARGS[name]) {
        assert.match(text, /JOIN TEA-31/, `${name}.${lang} shows the join command with the code`);
      }
    }
    const extra = Object.keys(MORE_LANGUAGES[name] ?? {});
    assert.deepEqual(Object.keys(entry).sort(), [...SUPPORTED_LANGS, ...extra].sort(), `${name} has no extra languages`);
  }
  assert.match(COPY.badCode.de, /JOIN MAPLE-42/);
  assert.match(COPY.badCode.fr, /JOIN MAPLE-42/);
});

test('the forget question counts items in every language', () => {
  for (const lang of SUPPORTED_LANGS) {
    assert.match(COPY.forgetAsk[lang](1), /1/);
    assert.match(COPY.forgetAsk[lang](7), /7/);
  }
  assert.match(COPY.forgetAsk.de(1), /1 Eintrag /);
  assert.match(COPY.forgetAsk.de(7), /7 Einträge/);
  assert.match(COPY.forgetAsk.es(1), /1 objeto /);
  assert.match(COPY.forgetAsk.fr(7), /7 objets/);
});
