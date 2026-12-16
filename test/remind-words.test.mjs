// What a member may say about reminders ("remind me in 3 days", "no reminder", "remind me again"), the words that name a
// thing, and the texts of the reminders. Plain code, no database and no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_REMIND_DAYS, namesTheSame, parseRemindIn, parseReminderSwitch } from '../src/core/remind-words.js';
import { inSpan, REMIND_ENTRIES, remindText, span } from '../src/core/remind-copy.js';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const ms = (text) => parseRemindIn(text)?.ms;

test('"remind me in 3 days" and its relatives, in the five languages', () => {
  const cases = [
    // [text, language, days, the words that name the thing]
    ['remind me in 3 days', 'en', 3, null],
    ['Remind me tomorrow', 'en', 1, null],
    ['remind me tomorrow.', 'en', 1, null],
    ['in a week', 'en', 7, null],
    ['in 2 weeks', 'en', 14, null],
    ['ask me in 2 weeks', 'en', 14, null],
    ['please remind me in one month', 'en', 30, null],
    ['remind me in six months', 'en', 180, null],
    ['remind me in ten days', 'en', 10, null],
    ['remind me about the drill in 5 days', 'en', 5, ['the', 'drill']],
    ['remind me in 5 days about the cordless drill', 'en', 5, ['the', 'cordless', 'drill']],
    ['remind me tomorrow about the drill', 'en', 1, ['the', 'drill']],
    ['Erinnere mich in 3 Tagen', 'de', 3, null],
    ['erinnere mich morgen', 'de', 1, null],
    ['erinnere mich in einer Woche', 'de', 7, null],
    ['frag mich in zwei Wochen', 'de', 14, null],
    ['Erinnere mich an die Bohrmaschine in 5 Tagen', 'de', 5, ['die', 'bohrmaschine']],
    ['erinnere mich in fünf Tagen bitte', 'de', 5, null],
    ['recuérdame en 3 días', 'es', 3, null],
    ['Recuérdame mañana', 'es', 1, null],
    ['recuérdame dentro de una semana', 'es', 7, null],
    ['avísame en 2 semanas', 'es', 14, null],
    ['recuérdame lo del taladro en 5 días', 'es', 5, ['taladro']],
    ['rappelle-moi dans 3 jours', 'fr', 3, null],
    ['Rappelle-moi demain', 'fr', 1, null],
    ['rappelle moi dans une semaine', 'fr', 7, null],
    ['rappelle-moi pour la perceuse dans 5 jours', 'fr', 5, ['la', 'perceuse']],
    ['rappelle-moi dans 2 mois', 'fr', 60, null],
    ['ذكرني بعد 3 أيام', 'ar', 3, null],
    ['ذكّرني بكرة', 'ar', 1, null],
    ['ذكرني غداً', 'ar', 1, null],
    ['ذكرني بعد أسبوع', 'ar', 7, null],
    ['ذكرني بعد أسبوعين', 'ar', 14, null],
    ['ذكرني بعد يومين', 'ar', 2, null],
    ['ذكرني بعد ٣ أيام', 'ar', 3, null],
    ['ذكرني بعد ثلاثة أيام', 'ar', 3, null],
    ['ذكرني بعد شهر', 'ar', 30, null],
    ['ذكرني بالمثقاب بعد 5 أيام', 'ar', 5, ['المثقاب']],
    ['ذكرني عن المثقاب بعد يومين', 'ar', 2, ['المثقاب']],
    ['بعد أسبوعين', 'ar', 14, null],
  ];
  for (const [text, lang, d, about] of cases) {
    const got = parseRemindIn(text);
    assert.ok(got, `should be read: ${text}`);
    assert.equal(got.lang, lang, text);
    assert.equal(got.ms, d * DAY, text);
    assert.deepEqual(got.about, about, text);
  }
});

test('minutes and hours, in the five languages: from 1 minute to 183 days', () => {
  const cases = [
    // [text, language, how long in ms, the words that name the thing]
    ['remind me in 2 hours', 'en', 2 * HOUR, null],
    ['Remind me in 10 minutes', 'en', 10 * MIN, null],
    ['remind me in 1 minute', 'en', MIN, null],
    ['remind me in a minute', 'en', MIN, null],
    ['remind me in an hour', 'en', HOUR, null],
    ['remind me in one hour', 'en', HOUR, null],
    ['remind me about the drill in an hour', 'en', HOUR, ['the', 'drill']],
    ['remind me in 30 min', 'en', 30 * MIN, null],
    ['remind me in 30 mins', 'en', 30 * MIN, null],
    ['remind me in 3 hrs', 'en', 3 * HOUR, null],
    ['remind me in 3 hr', 'en', 3 * HOUR, null],
    ['remind me in 3 h', 'en', 3 * HOUR, null],
    ['remind me in 2h', 'en', 2 * HOUR, null],
    ['ask me in 10min', 'en', 10 * MIN, null],
    ['ask me in 90 minutes about the cordless drill', 'en', 90 * MIN, ['the', 'cordless', 'drill']],
    ['in 2 hours', 'en', 2 * HOUR, null],
    ['in 45 minutes', 'en', 45 * MIN, null],
    ['please remind me in 20 minutes', 'en', 20 * MIN, null],
    ['remind me in 183 days', 'en', 183 * DAY, null],
    ['remind me in 100 minutes', 'en', 100 * MIN, null],
    ['Erinnere mich in 2 Stunden', 'de', 2 * HOUR, null],
    ['erinnere mich in einer Stunde', 'de', HOUR, null],
    ['erinnere mich in 10 Minuten', 'de', 10 * MIN, null],
    ['erinnere mich in einer Minute', 'de', MIN, null],
    ['frag mich in 30 min', 'de', 30 * MIN, null],
    ['frag mich in 3 Std', 'de', 3 * HOUR, null],
    ['Erinnere mich an die Bohrmaschine in 2 Stunden', 'de', 2 * HOUR, ['die', 'bohrmaschine']],
    ['recuérdame en 2 horas', 'es', 2 * HOUR, null],
    ['recuérdame en una hora', 'es', HOUR, null],
    ['recuérdame dentro de 10 minutos', 'es', 10 * MIN, null],
    ['recuérdame en un minuto', 'es', MIN, null],
    ['avísame en 5 min', 'es', 5 * MIN, null],
    ['recuérdame lo del taladro en una hora', 'es', HOUR, ['taladro']],
    ['rappelle-moi dans 2 heures', 'fr', 2 * HOUR, null],
    ['rappelle-moi dans une heure', 'fr', HOUR, null],
    ['rappelle-moi dans 10 minutes', 'fr', 10 * MIN, null],
    ['rappelle-moi dans 1 minute', 'fr', MIN, null],
    ['rappelle-moi dans 2h', 'fr', 2 * HOUR, null],
    ['rappelle-moi pour la perceuse dans 30 min', 'fr', 30 * MIN, ['la', 'perceuse']],
    ['ذكرني بعد ساعتين', 'ar', 2 * HOUR, null],
    ['ذكرني بعد ساعة', 'ar', HOUR, null],
    ['ذكرني بعد 3 ساعات', 'ar', 3 * HOUR, null],
    ['ذكرني بعد ثلاث ساعات', 'ar', 3 * HOUR, null],
    ['ذكرني بعد 12 ساعة', 'ar', 12 * HOUR, null],
    ['ذكرني بعد دقيقة', 'ar', MIN, null],
    ['ذكرني بعد دقيقتين', 'ar', 2 * MIN, null],
    ['ذكرني بعد 10 دقائق', 'ar', 10 * MIN, null],
    ['ذكرني بعد عشر دقائق', 'ar', 10 * MIN, null],
    ['ذكرني بعد ١٥ دقيقة', 'ar', 15 * MIN, null],
    ['ذكرني بعد 20 دقيقة', 'ar', 20 * MIN, null],
    ['ذكرني بالمثقاب بعد ساعتين', 'ar', 2 * HOUR, ['المثقاب']],
    ['بعد ساعتين', 'ar', 2 * HOUR, null],
  ];
  for (const [text, lang, expected, about] of cases) {
    const got = parseRemindIn(text);
    assert.ok(got, `should be read: ${text}`);
    assert.equal(got.lang, lang, text);
    assert.equal(got.ms, expected, text);
    assert.deepEqual(got.about, about, text);
  }
  // the limits: 1 minute is the least, 183 days is the most
  assert.equal(ms('remind me in 1 minute'), MIN);
  assert.equal(parseRemindIn('remind me in 0 minutes'), null);
  assert.equal(ms('remind me in 183 days'), MAX_REMIND_DAYS * DAY);
  assert.equal(parseRemindIn('remind me in 184 days'), null);
  assert.equal(ms('remind me in 4392 hours'), 183 * DAY, '183 days written as hours');
  assert.equal(parseRemindIn('remind me in 4393 hours'), null);
  assert.equal(ms('remind me in 263520 minutes'), 183 * DAY);
  assert.equal(parseRemindIn('remind me in 263521 minutes'), null);
  assert.equal(ms('remind me in 60 minutes'), ms('remind me in an hour'));
  assert.equal(ms('remind me in 24 hours'), ms('remind me tomorrow'));
});

test('sentences that only look like it are not read (they go to the model as before)', () => {
  for (const text of [
    'remind me where the drill is',
    'I put the reminder notes in the desk',
    'in 3 days I travel',
    'remind me on Friday',
    'remind me next week',
    'remind me in 8 months',
    'remind me in 0 days',
    'remind me in eleven days',
    'remind me in 200 days',
    'remind me in 184 days',
    'remind me in 4400 hours',
    'remind me in 0 minutes',
    'remind me in 0 hours',
    'remind me in 10 seconds',
    'remind me in half an hour',
    'remind me in an hour and a half',
    'remind me in 2 hours to call mum',
    'remind me in 2 hours if it rains',
    'in 5 minutes the bus leaves',
    'where is the drill in 2 hours',
    'remind me at 5 pm',
    'remind me in 2 m',
    'erinnere mich in 10 Sekunden',
    'recuérdame en 10 segundos',
    'rappelle-moi dans 10 secondes',
    'ذكرني بعد 10 ثواني',
    'remind me tomorrow if it rains',
    'remind me in 3 days to buy milk',
    'tomorrow',
    'in a week we leave for the lake',
    'where is the drill in 3 days',
    'remind me',
    'remind me in days',
    'remind me about the drill',
    'erinnere mich am Freitag',
    'wo ist die Bohrmaschine',
    'recuérdame el viernes',
    'rappelle-moi vendredi',
    'ذكرني يوم الجمعة',
    'the reminder is in 3 days',
    '',
  ]) {
    assert.equal(parseRemindIn(text), null, `must not be read: ${text}`);
  }
  assert.equal(ms('remind me in 3 days'), 3 * DAY);
});

test('"no reminder" and "remind me again": the whole message, in the five languages', () => {
  for (const [text, lang] of [
    ['no reminder', 'en'], ['No reminders!', 'en'], ['stop reminding me', 'en'], ["don't remind me", 'en'], ['dont remind me', 'en'], ['do not remind me', 'en'], ['no reminder please', 'en'],
    ['keine Erinnerung', 'de'], ['Keine Erinnerungen mehr', 'de'], ['erinnere mich nicht', 'de'],
    ['sin recordatorios', 'es'], ['no me recuerdes', 'es'], ['no más recordatorios', 'es'],
    ['pas de rappel', 'fr'], ['ne me rappelle pas', 'fr'], ['plus de rappels', 'fr'],
    ['بدون تذكير', 'ar'], ['لا تذكرني', 'ar'],
  ]) {
    assert.deepEqual(parseReminderSwitch(text), { switch: 'off', lang }, text);
  }
  for (const [text, lang] of [
    ['remind me again', 'en'], ['reminders on', 'en'], ['Turn reminders on', 'en'],
    ['erinnere mich wieder', 'de'], ['recuérdame otra vez', 'es'], ['rappelle-moi à nouveau', 'fr'], ['ذكرني مرة أخرى', 'ar'],
  ]) {
    assert.deepEqual(parseReminderSwitch(text), { switch: 'on', lang }, text);
  }
  for (const text of ['stop', 'STOP', 'end', 'quit', 'cancel', 'unsubscribe', 'no', 'no reminder for the keys', 'I have no reminder about that', 'where is the reminder', 'remind me again tomorrow', '']) {
    assert.equal(parseReminderSwitch(text), null, text);
  }
});

test('which thing: the words of the message and the name of a saved thing mean the same', () => {
  const t = (about, name) => namesTheSame(about.split(' '), name);
  assert.ok(t('the drill', 'Cordless drill'));
  assert.ok(t('cordless drill', 'Cordless drill'));
  assert.ok(t('the cordless drill', 'drill'));
  assert.ok(t('ladders', 'Ladder'));
  assert.ok(t('die bohrmaschine', 'Bohrmaschine'));
  assert.ok(t('المثقاب', 'مثقاب'));
  assert.ok(!t('the saw', 'Cordless drill'));
  assert.ok(!t('the', 'Cordless drill'), 'an article alone names nothing');
  assert.ok(!t('drill bits', 'Cordless drill'));
});

test('span and inSpan: exact numbers, the right plural in every language', () => {
  assert.equal(span('en', 14 * DAY), '2 weeks');
  assert.equal(span('en', 7 * DAY), '1 week');
  assert.equal(span('en', 17 * DAY), '17 days');
  assert.equal(span('en', 30 * DAY), '1 month');
  assert.equal(span('de', 14 * DAY), '2 Wochen');
  assert.equal(span('de', DAY), '1 Tag');
  assert.equal(span('es', 21 * DAY), '3 semanas');
  assert.equal(span('fr', 60 * DAY), '2 mois');
  assert.equal(span('ar', 7 * DAY), 'أسبوع');
  assert.equal(span('ar', 14 * DAY), 'أسبوعين');
  assert.equal(span('ar', 21 * DAY), '3 أسابيع');
  assert.equal(span('ar', 11 * DAY), '11 يوماً');
  assert.equal(inSpan('en', DAY), 'tomorrow');
  assert.equal(inSpan('en', 3 * DAY), 'in 3 days');
  assert.equal(inSpan('es', 14 * DAY), 'dentro de 2 semanas');
  assert.equal(inSpan('fr', 7 * DAY), 'dans 1 semaine');
});

test('span and inSpan for minutes and hours: the right unit and plural in every language', () => {
  assert.equal(span('en', MIN), '1 minute');
  assert.equal(span('en', 10 * MIN), '10 minutes');
  assert.equal(span('en', HOUR), '1 hour');
  assert.equal(span('en', 2 * HOUR), '2 hours');
  assert.equal(span('en', 90 * MIN), '90 minutes', 'not a whole number of hours: minutes');
  assert.equal(span('en', 36 * HOUR), '36 hours', 'not a whole number of days: hours');
  assert.equal(span('en', 24 * HOUR), '1 day');
  assert.equal(span('de', HOUR), '1 Stunde');
  assert.equal(span('de', 2 * HOUR), '2 Stunden');
  assert.equal(span('de', MIN), '1 Minute');
  assert.equal(span('de', 10 * MIN), '10 Minuten');
  assert.equal(span('es', HOUR), '1 hora');
  assert.equal(span('es', 2 * HOUR), '2 horas');
  assert.equal(span('es', MIN), '1 minuto');
  assert.equal(span('es', 10 * MIN), '10 minutos');
  assert.equal(span('fr', HOUR), '1 heure');
  assert.equal(span('fr', 2 * HOUR), '2 heures');
  assert.equal(span('fr', MIN), '1 minute');
  assert.equal(span('fr', 10 * MIN), '10 minutes');
  assert.equal(span('ar', HOUR), 'ساعة');
  assert.equal(span('ar', 2 * HOUR), 'ساعتين');
  assert.equal(span('ar', 3 * HOUR), '3 ساعات');
  assert.equal(span('ar', 10 * HOUR), '10 ساعات');
  assert.equal(span('ar', 12 * HOUR), '12 ساعة');
  assert.equal(span('ar', MIN), 'دقيقة');
  assert.equal(span('ar', 2 * MIN), 'دقيقتين');
  assert.equal(span('ar', 5 * MIN), '5 دقائق');
  assert.equal(span('ar', 15 * MIN), '15 دقيقة');
  assert.equal(inSpan('en', 2 * HOUR), 'in 2 hours');
  assert.equal(inSpan('en', 10 * MIN), 'in 10 minutes');
  assert.equal(inSpan('de', 2 * HOUR), 'in 2 Stunden');
  assert.equal(inSpan('es', HOUR), 'dentro de 1 hora');
  assert.equal(inSpan('fr', 10 * MIN), 'dans 10 minutes');
  assert.equal(inSpan('ar', 2 * HOUR), 'بعد ساعتين');
  assert.equal(inSpan('en', 24 * HOUR), 'tomorrow', '24 hours and a day are the same moment');
});

test('every text has all five languages, no dash, and tells nobody to reply with a word Linq takes as an opt-out', () => {
  const sample = {
    set: [1, 14 * DAY], scheduled: ['Cordless drill', 3 * DAY], cancelled: ['Cordless drill'], off: [], on: [], one: ['Sam', 'Cordless drill', 14 * DAY],
    many: [[{ who: 'Sam', name: 'Drill', ms: 14 * DAY }, { who: 'Ana', name: 'Ladder', ms: 21 * DAY }]],
  };
  // the same entries with a length in minutes or hours, and a loan of less than a day
  const short = {
    scheduled: ['Cordless drill', 2 * HOUR], one: ['Sam', 'Cordless drill', 2 * HOUR],
    many: [[{ who: 'Sam', name: 'Drill', ms: 2 * HOUR }, { who: 'Ana', name: 'Ladder', ms: 21 * DAY }]],
  };
  assert.deepEqual(Object.keys(sample).sort(), Object.keys(REMIND_ENTRIES).sort());
  for (const [name, args] of Object.entries(sample)) {
    for (const lang of ['en', 'ar', 'de', 'es', 'fr']) {
      assert.ok(REMIND_ENTRIES[name][lang], `${name} in ${lang}`);
      const text = remindText(name, lang, ...args);
      assert.ok(text.length > 5 && !/undefined|\[object|NaN/.test(text), `${name} ${lang}: ${text}`);
      assert.ok(!/[\u2013\u2014]/.test(text), `no dash in ${name} ${lang}`);
      for (const [, quoted] of text.matchAll(/"([^"]+)"/g)) {
        assert.ok(!/^(?:stop|end|quit|cancel|unsubscribe)$/i.test(quoted.trim()), `${name} ${lang} tells people to reply ${quoted}`);
      }
    }
  }
  for (const [name, args] of Object.entries(short)) {
    for (const lang of ['en', 'ar', 'de', 'es', 'fr']) {
      const text = remindText(name, lang, ...args);
      assert.ok(text.length > 5 && !/undefined|\[object|NaN/.test(text), `${name} ${lang}: ${text}`);
      assert.ok(!/[\u2013\u2014]/.test(text), `no dash in ${name} ${lang}`);
    }
  }
});

test('the words the texts ask people to reply with are words the bot reads', () => {
  for (const lang of ['en', 'ar', 'de', 'es', 'fr']) {
    const asks = [
      remindText('one', lang, 'Sam', 'Drill', 14 * DAY),
      remindText('one', lang, 'Sam', 'Drill', 2 * HOUR),
      remindText('many', lang, [{ who: 'Sam', name: 'Drill', ms: 14 * DAY }]),
      remindText('many', lang, [{ who: 'Sam', name: 'Drill', ms: 2 * HOUR }]),
    ];
    for (const text of asks) {
      const quoted = [...text.matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter((q) => q !== 'Drill');
      assert.equal(quoted.length, 1, text);
      assert.deepEqual(parseReminderSwitch(quoted[0]), { switch: 'off', lang }, `${lang}: ${quoted[0]}`);
    }
    const back = [...remindText('off', lang).matchAll(/"([^"]+)"/g)].map((m) => m[1]);
    assert.equal(back.length, 1, lang);
    assert.deepEqual(parseReminderSwitch(back[0]), { switch: 'on', lang }, `${lang}: ${back[0]}`);
  }
});

test('the reminder reads right for one thing and for several ("the spare keys" is plural), in the five languages', () => {
  const keys = { en: 'Spare keys', de: 'Ersatzschlüssel', es: 'Llaves', fr: 'Clés', ar: 'المفاتيح' };
  // after 2 weeks: how long, the name, one question that does not say "it" or "them"
  assert.equal(
    remindText('one', 'en', 'Sam', keys.en, 14 * DAY),
    'Sam has had the spare keys for 2 weeks. Back home yet? If so, just say yes. To stop these questions, reply "no reminder".',
  );
  assert.equal(
    remindText('one', 'de', 'Sam', keys.de, 14 * DAY),
    'Seit 2 Wochen bei Sam: "Ersatzschlüssel". Schon zurück? Dann sag einfach ja. Keine Nachfragen mehr? Antworte mit "keine Erinnerung".',
  );
  assert.equal(
    remindText('one', 'es', 'Sam', keys.es, 14 * DAY),
    'Con Sam desde hace 2 semanas: "Llaves". ¿Ya de vuelta? Si es así, di que sí. Para no recibir más preguntas, responde "sin recordatorios".',
  );
  assert.equal(
    remindText('one', 'fr', 'Sam', keys.fr, 14 * DAY),
    'Chez Sam depuis 2 semaines : "Clés". Déjà de retour ? Si oui, dis simplement oui. Pour ne plus recevoir ces questions, réponds "pas de rappel".',
  );
  assert.equal(
    remindText('one', 'ar', 'Sam', keys.ar, 14 * DAY),
    'عند Sam منذ أسبوعين: "المفاتيح". هل عاد الشيء إلى البيت؟ إذا نعم، قل نعم فقط. لإيقاف هذه الأسئلة، اكتب "بدون تذكير".',
  );
  // the same frame for a singular thing: nothing in it changes with the number of things
  assert.equal(
    remindText('one', 'en', 'Sam', 'Cordless drill', 14 * DAY),
    'Sam has had the cordless drill for 2 weeks. Back home yet? If so, just say yes. To stop these questions, reply "no reminder".',
  );
  for (const lang of ['en', 'ar', 'de', 'es', 'fr']) {
    const text = remindText('one', lang, 'Sam', keys[lang], 3 * DAY);
    assert.ok(!/\bIs it back\b|\bthem\b|\bit\b/.test(text), `no "it" or "them" in ${lang}: ${text}`);
  }
  // the same stop sentence in the list
  const list = [{ who: 'Sam', name: 'Drill', ms: 14 * DAY }, { who: 'Ana', name: 'Ladder', ms: 21 * DAY }];
  assert.match(remindText('many', 'en', list), /\nIs any of them back\? Just tell me which\. To stop these questions, reply "no reminder"\.$/);
  assert.match(remindText('many', 'de', list), /Keine Nachfragen mehr\? Antworte mit "keine Erinnerung"\.$/);
  assert.match(remindText('many', 'es', list), /Para no recibir más preguntas, responde "sin recordatorios"\.$/);
  assert.match(remindText('many', 'fr', list), /Pour ne plus recevoir ces questions, réponds "pas de rappel"\.$/);
  assert.match(remindText('many', 'ar', list), /لإيقاف هذه الأسئلة، اكتب "بدون تذكير"\.$/);
  assert.ok(!/Want me to stop asking/.test(remindText('many', 'en', list)));
});

test('a loan of less than a day: the short form, no "for 1 day", in the five languages', () => {
  const t = (lang, name, ms) => remindText('one', lang, 'Sam', name, ms);
  assert.equal(t('en', 'Cordless drill', 2 * HOUR), 'Sam has the cordless drill. Back home yet? If so, just say yes. To stop these questions, reply "no reminder".');
  assert.equal(t('de', 'Ersatzschlüssel', 2 * HOUR), 'Bei Sam: "Ersatzschlüssel". Schon zurück? Dann sag einfach ja. Keine Nachfragen mehr? Antworte mit "keine Erinnerung".');
  assert.equal(t('es', 'Llaves', 10 * MIN), 'Con Sam: "Llaves". ¿Ya de vuelta? Si es así, di que sí. Para no recibir más preguntas, responde "sin recordatorios".');
  assert.equal(t('fr', 'Clés', 10 * MIN), 'Chez Sam : "Clés". Déjà de retour ? Si oui, dis simplement oui. Pour ne plus recevoir ces questions, réponds "pas de rappel".');
  assert.equal(t('ar', 'المفاتيح', HOUR), 'عند Sam: "المفاتيح". هل عاد الشيء إلى البيت؟ إذا نعم، قل نعم فقط. لإيقاف هذه الأسئلة، اكتب "بدون تذكير".');
  // 23 hours 59 minutes is still less than a day, exactly a day is "1 day"
  assert.doesNotMatch(t('en', 'Drill', DAY - MIN), /for /);
  assert.match(t('en', 'Drill', DAY), /^Sam has had the drill for 1 day\./);
  assert.match(t('en', 'Drill', DAY + 20 * HOUR), /for 1 day\./, 'whole days, rounded down');
  assert.match(t('de', 'Bohrer', 3 * DAY), /^Seit 3 Tagen bei Sam:/);
  // the list: a thing lent less than a day ago has no length in brackets
  const list = remindText('many', 'en', [{ who: 'Sam', name: 'Drill', ms: 2 * HOUR }, { who: 'Ana', name: 'Ladder', ms: 14 * DAY }]);
  assert.match(list, /^A few things are still out:\n- Drill, with Sam\n- Ladder, with Ana \(2 weeks\)\n/);
});

test('the answer to "remind me in 2 hours" says it the same way, in the five languages', () => {
  assert.equal(remindText('scheduled', 'en', 'Cordless drill', 2 * HOUR), "Okay, I'll ask you about the cordless drill in 2 hours.");
  assert.equal(remindText('scheduled', 'en', 'Cordless drill', 10 * MIN), "Okay, I'll ask you about the cordless drill in 10 minutes.");
  assert.equal(remindText('scheduled', 'en', 'Cordless drill', HOUR), "Okay, I'll ask you about the cordless drill in 1 hour.");
  assert.equal(remindText('scheduled', 'de', 'Bohrer', 2 * HOUR), 'Okay, in 2 Stunden frage ich dich nach "Bohrer".');
  assert.equal(remindText('scheduled', 'es', 'Taladro', 10 * MIN), 'Vale, te preguntaré por "Taladro" dentro de 10 minutos.');
  assert.equal(remindText('scheduled', 'fr', 'Perceuse', 2 * HOUR), 'D\'accord, je te redemanderai pour "Perceuse" dans 2 heures.');
  assert.equal(remindText('scheduled', 'ar', 'مثقاب', 2 * HOUR), 'حسناً، سأسألك عن "مثقاب" بعد ساعتين.');
});
