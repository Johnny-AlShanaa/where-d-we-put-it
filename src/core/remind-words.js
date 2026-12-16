// What a member may say about reminders for things that are lent out, read in plain code, before the model:
//   "remind me in 3 days", "remind me tomorrow", "in a week", "ask me in 2 weeks", "remind me about the drill in 5 days",
//   "remind me in 2 hours", "ask me in 10 minutes", "remind me about the drill in an hour"                        -> parseRemindIn
//   "no reminder", "stop reminding me" / "remind me again", "reminders on"                           -> parseReminderSwitch
// Five languages (English, German, Spanish, French, Arabic). The WHOLE message must be the sentence and nothing else:
// a number or a number word up to ten (or a/an/one), minute(s), hour(s), day(s), week(s) or month(s), from 1 minute
// up to 183 days, or "tomorrow".
// A weekday or a date ("on Friday") is not read here and goes to the model as before. So does everything that only
// looks alike ("remind me where the drill is", "in 3 days I travel"). The bare form ("in a week") has no verb, so
// the caller only uses it for the thing lent in the last hour.
import { fold } from './ack.js';

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
export const MAX_REMIND_DAYS = 183; // 6 months
export const MIN_REMIND_MS = MINUTE_MS;
export const MAX_REMIND_MS = MAX_REMIND_DAYS * DAY_MS;
const UNIT_MS = { minute: MINUTE_MS, hour: HOUR_MS, day: DAY_MS, week: 7 * DAY_MS, month: 30 * DAY_MS };
const MAX_ABOUT_WORDS = 5;

/** Words of a message in one form: lower case, no accents or Arabic marks, Arabic-Indic digits as digits, no apostrophes. */
function tokens(text) {
  const digits = String(text ?? '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0));
  return fold(digits).replace(/['’‘]/g, ' ').match(/[\p{L}\p{N}]+/gu) ?? [];
}
const seqs = (list) => list.map(tokens).sort((a, b) => b.length - a.length);
const startsWith = (words, seq, at = 0) => seq.every((w, k) => words[at + k] === w);

// Polite words around a sentence. Taken off the start and the end, whatever the language.
const POLITE = seqs([
  'please', 'pls', 'hey', 'can you', 'could you', 'would you', 'bitte', 'kannst du', 'por favor', 'puedes', "s'il te plait", "s'il vous plait", 'peux tu',
  'من فضلك', 'لو سمحت', 'ممكن',
]);

function trimPolite(words) {
  let out = words;
  for (let again = true; again; ) {
    again = false;
    for (const p of POLITE) {
      if (out.length > p.length && startsWith(out, p)) {
        out = out.slice(p.length);
        again = true;
      } else if (out.length > p.length && startsWith(out, p, out.length - p.length)) {
        out = out.slice(0, out.length - p.length);
        again = true;
      }
    }
  }
  return out;
}

const numberWords = (list) => Object.fromEntries(list.flatMap(([words, n]) => words.split(' ').map((w) => [fold(w), n])));
// Unit words by unit: [word, fixed number] pairs ([word] alone needs a number in front of it).
const unitWords = (byUnit) => {
  const out = {};
  for (const [unit, list] of Object.entries(byUnit)) {
    for (const [word, fixed] of list) out[fold(word)] = [unit, fixed ?? null];
  }
  return out;
};

// Per language: the verbs that start the sentence, the words for "about", "in", "tomorrow", the number words up to
// ten and the unit words. A unit with a fixed number (Arabic "week", "two weeks") needs no number in front of it.
const TABLE = {
  en: {
    verbs: seqs(['remind me', 'ask me', 'ping me']),
    about: seqs(['about', 'regarding']),
    inWords: seqs(['in']),
    tomorrow: ['tomorrow'],
    numbers: numberWords([['a an one', 1], ['two', 2], ['three', 3], ['four', 4], ['five', 5], ['six', 6], ['seven', 7], ['eight', 8], ['nine', 9], ['ten', 10]]),
    units: unitWords({
      minute: [['min'], ['mins'], ['minute'], ['minutes']],
      hour: [['h'], ['hr'], ['hrs'], ['hour'], ['hours']],
      day: [['day'], ['days']],
      week: [['week'], ['weeks']],
      month: [['month'], ['months']],
    }),
  },
  de: {
    verbs: seqs(['erinnere mich', 'erinner mich', 'erinnre mich', 'frag mich', 'frage mich']),
    about: seqs(['wegen', 'an', 'bezüglich', 'zu', 'nach', 'für', 'über']),
    inWords: seqs(['in']),
    tomorrow: ['morgen'],
    numbers: numberWords([['ein eine einer einem einen', 1], ['zwei', 2], ['drei', 3], ['vier', 4], ['fünf', 5], ['sechs', 6], ['sieben', 7], ['acht', 8], ['neun', 9], ['zehn', 10]]),
    units: unitWords({
      minute: [['min'], ['minute'], ['minuten']],
      hour: [['h'], ['std'], ['stunde'], ['stunden']],
      day: [['tag'], ['tage'], ['tagen']],
      week: [['woche'], ['wochen']],
      month: [['monat'], ['monate'], ['monaten']],
    }),
  },
  es: {
    verbs: seqs(['recuérdame', 'recuérdamelo', 'avísame', 'pregúntame']),
    about: seqs(['sobre', 'de', 'del', 'acerca de', 'por', 'para', 'lo de', 'lo del']),
    inWords: seqs(['en', 'dentro de']),
    tomorrow: ['mañana'].map(fold),
    numbers: numberWords([['un una uno', 1], ['dos', 2], ['tres', 3], ['cuatro', 4], ['cinco', 5], ['seis', 6], ['siete', 7], ['ocho', 8], ['nueve', 9], ['diez', 10]]),
    units: unitWords({
      minute: [['min'], ['mins'], ['minuto'], ['minutos']],
      hour: [['h'], ['hr'], ['hora'], ['horas']],
      day: [['día'], ['días']],
      week: [['semana'], ['semanas']],
      month: [['mes'], ['meses']],
    }),
  },
  fr: {
    verbs: seqs(['rappelle moi', 'rappelez moi', 'redemande moi', 'demande moi', 'previens moi']),
    about: seqs(['pour', 'de', 'du', 'à propos de', 'au sujet de', 'concernant', 'sur']),
    inWords: seqs(['dans']),
    tomorrow: ['demain'],
    numbers: numberWords([['un une', 1], ['deux', 2], ['trois', 3], ['quatre', 4], ['cinq', 5], ['six', 6], ['sept', 7], ['huit', 8], ['neuf', 9], ['dix', 10]]),
    units: unitWords({
      minute: [['min'], ['mins'], ['minute'], ['minutes']],
      hour: [['h'], ['heure'], ['heures']],
      day: [['jour'], ['jours']],
      week: [['semaine'], ['semaines']],
      month: [['mois']],
    }),
  },
  ar: {
    verbs: seqs(['ذكرني', 'ذكريني', 'اسألني', 'نبهني']),
    about: seqs(['عن', 'بخصوص', 'حول']),
    inWords: seqs(['بعد']),
    tomorrow: ['بكرة', 'بكرا', 'غدا'].map(fold),
    prefixAbout: true, // "ذكرني بالمثقاب": the preposition is a letter in front of the word
    numbers: numberWords([['واحد', 1], ['ثلاث ثلاثة', 3], ['أربع أربعة', 4], ['خمس خمسة', 5], ['ست ستة', 6], ['سبع سبعة', 7], ['ثماني ثمانية', 8], ['تسع تسعة', 9], ['عشر عشرة', 10]]),
    units: unitWords({
      minute: [['دقيقة', 1], ['دقيقتين', 2], ['دقيقتان', 2], ['دقائق']],
      hour: [['ساعة', 1], ['ساعتين', 2], ['ساعتان', 2], ['ساعات']],
      day: [['يوم', 1], ['يومين', 2], ['أيام'], ['يوماً']],
      week: [['أسبوع', 1], ['أسبوعين', 2], ['أسابيع'], ['أسبوعاً']],
      month: [['شهر', 1], ['شهرين', 2], ['أشهر'], ['شهور'], ['شهراً']],
    }),
  },
};

/**
 * A "when" at position `at`: "tomorrow", or in-word + number + unit ("in 3 days", "in a week", "in 2 hours", "in 10 min",
 * "in 2h", "بعد اسبوعين"). `ms` is how long from now, 1 minute to 183 days.
 */
function whenAt(words, at, L) {
  if (L.tomorrow.includes(words[at])) return { ms: DAY_MS, end: at + 1, kind: 'tomorrow' };
  const inWord = L.inWords.find((w) => startsWith(words, w, at));
  if (!inWord) return null;
  let j = at + inWord.length;
  let n = null;
  let unitWord = null;
  const glued = /^(\d{1,6})(\p{L}+)$/u.exec(words[j] ?? ''); // "2h", "10min": the number and the unit are one word
  if (glued) {
    n = Number(glued[1]);
    unitWord = glued[2];
    j++;
  } else {
    if (/^\d{1,6}$/.test(words[j] ?? '')) n = Number(words[j++]);
    else if (L.numbers[words[j]] !== undefined) n = L.numbers[words[j++]];
    unitWord = words[j++];
  }
  const unit = L.units[unitWord];
  if (!unit) return null;
  n ??= unit[1];
  const ms = n * UNIT_MS[unit[0]];
  if (!n || ms < MIN_REMIND_MS || ms > MAX_REMIND_MS) return null;
  return { ms, end: j, kind: 'in' };
}

/** Where the words of "about the drill" start when an about-word (or the Arabic letter) is at `at`, else null. */
function aboutStart(words, at, L) {
  const about = L.about.find((w) => startsWith(words, w, at));
  if (about) return at + about.length;
  return L.prefixAbout && /^بال/.test(words[at] ?? '') ? at : null;
}

/** The thing named ("the cordless drill"): 1 to 5 words, no number. The Arabic letter in front of the word is taken off. */
function aboutWords(words) {
  if (words.length < 1 || words.length > MAX_ABOUT_WORDS || words.some((w) => /\d/.test(w))) return null;
  return words.map((w, i) => (i === 0 && /^بال/.test(w) ? w.slice(1) : w));
}

function parseRest(rest, L, hasVerb) {
  if (rest.length === 0) return null;
  const first = whenAt(rest, 0, L);
  if (first) {
    if (first.end === rest.length) return hasVerb || first.kind === 'in' ? { ms: first.ms, about: null } : null;
    if (!hasVerb) return null;
    const start = aboutStart(rest, first.end, L);
    const about = start === null ? null : aboutWords(rest.slice(start));
    return about ? { ms: first.ms, about } : null;
  }
  if (!hasVerb) return null;
  const start = aboutStart(rest, 0, L);
  if (start === null) return null;
  for (let k = 1; k <= MAX_ABOUT_WORDS && start + k < rest.length; k++) {
    const when = whenAt(rest, start + k, L);
    const about = aboutWords(rest.slice(start, start + k));
    if (when && when.end === rest.length && about) return { ms: when.ms, about };
  }
  return null;
}

/**
 * "remind me in 3 days" and its relatives (see the top of the file).
 * @returns {{lang: string, ms: number, about: string[] | null} | null}
 *   ms: how long from now, 1 minute to 183 days ("tomorrow" is 24 hours). about: the words that name the thing ("cordless drill"), or null when none was named.
 */
export function parseRemindIn(text) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > 120) return null;
  const words = trimPolite(tokens(raw));
  if (words.length === 0 || words.length > 14) return null;
  for (const [lang, L] of Object.entries(TABLE)) {
    const verb = L.verbs.find((v) => startsWith(words, v));
    const found = parseRest(verb ? words.slice(verb.length) : words, L, Boolean(verb));
    if (found) return { lang, ...found };
  }
  return null;
}

// "no reminder" and "remind me again": the whole message.
const SWITCH = {
  off: {
    en: ['no reminder', 'no reminders', 'no more reminders', 'stop reminding me', "don't remind me", 'dont remind me', 'do not remind me', 'stop the reminders', 'stop reminders', 'reminders off', 'turn off reminders', 'turn reminders off'],
    de: ['keine erinnerung', 'keine erinnerungen', 'keine erinnerung mehr', 'keine erinnerungen mehr', 'erinnere mich nicht', 'erinner mich nicht', 'erinnere mich nicht mehr', 'erinnerungen aus', 'erinnerungen ausschalten'],
    es: ['sin recordatorios', 'sin recordatorio', 'ningún recordatorio', 'no más recordatorios', 'no me recuerdes', 'no me lo recuerdes', 'no quiero recordatorios', 'desactiva los recordatorios', 'recordatorios desactivados'],
    fr: ['pas de rappel', 'pas de rappels', 'aucun rappel', 'plus de rappels', 'ne me rappelle pas', 'ne me le rappelle pas', 'arrête les rappels', 'désactive les rappels', 'sans rappel', 'sans rappels'],
    ar: ['لا تذكرني', 'بدون تذكير', 'بدون تذكيرات', 'لا تذكير', 'لا اريد تذكير', 'لا أريد تذكيرات', 'ايقاف التذكير', 'ايقاف التذكيرات', 'أوقف التذكير', 'أوقف التذكيرات'],
  },
  on: {
    en: ['remind me again', 'reminders on', 'turn on reminders', 'turn reminders on', 'reminders back on', 'start reminding me again'],
    de: ['erinnere mich wieder', 'erinner mich wieder', 'erinnerungen an', 'erinnerungen einschalten', 'erinnerungen wieder an'],
    es: ['recuérdame otra vez', 'recuérdame de nuevo', 'recordatorios activados', 'activa los recordatorios', 'recordatorios activos'],
    fr: ['rappelle moi à nouveau', 'rappelle moi encore', 'rappels activés', 'active les rappels', 'remets les rappels'],
    ar: ['ذكرني مرة أخرى', 'ذكرني من جديد', 'ذكرني مجددا', 'فعل التذكير', 'فعل التذكيرات', 'تشغيل التذكير', 'شغل التذكيرات'],
  },
};
const SWITCH_SEQS = Object.entries(SWITCH).flatMap(([name, byLang]) => Object.entries(byLang).flatMap(([lang, list]) => list.map((p) => ({ name, lang, seq: tokens(p) }))));

/** "no reminder" ('off') or "remind me again" ('on') as the whole message, in the language it was written in, else null. */
export function parseReminderSwitch(text) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > 80) return null;
  const words = trimPolite(tokens(raw));
  const hit = SWITCH_SEQS.find((s) => s.seq.length === words.length && startsWith(words, s.seq));
  return hit ? { switch: hit.name, lang: hit.lang } : null;
}

// ---- which thing is meant ----

const SKIP = new Set(
  tokens(
    'the my our your a an this that der die das den dem des mein meine meinen meiner unser unsere el la los las lo un una unos unas mi mis nuestro nuestra le les l une du de mon ma mes notre nos ce cette ces',
  ),
);

/** The words that name a thing, without articles and without a plural "s": "the Cordless drills" -> cordless, drill. */
function contentWords(words) {
  return new Set(
    words
      .map((w) => (w.length > 3 ? w.replace(/^(?:بال|لل|ال)/, '') : w))
      .filter((w) => w && !SKIP.has(w))
      .map((w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w)),
  );
}

/** True when the words named in a message and the name of a saved thing mean the same: one holds all the words of the other. */
export function namesTheSame(aboutWordList, itemName) {
  const a = contentWords(aboutWordList);
  const b = contentWords(tokens(itemName));
  if (a.size === 0 || b.size === 0) return false;
  return [...a].every((w) => b.has(w)) || [...b].every((w) => a.has(w));
}
