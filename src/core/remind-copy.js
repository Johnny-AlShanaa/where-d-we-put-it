// The texts of the reminders for lent things, in the five languages the fixed replies use (English, Arabic, German,
// Spanish, French). Every entry has all five. Nothing here says "STOP", "END", "QUIT", "CANCEL" or "UNSUBSCRIBE" alone as
// something to reply with: Linq treats those whole messages as an opt-out of everything. People are told to write
// "no reminder", which src/core/remind-words.js reads.
//
// The reminder itself must read right for one thing ("the spare keys" is plural, "the drill" is not), so it never
// uses "it" or "them": it names the thing and asks "Back home yet?".

const LANGS = ['en', 'ar', 'de', 'es', 'fr'];
export const REMIND_LANGS = LANGS;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

// ---- how long: "10 minutes", "2 hours", "3 days", "2 weeks", "1 month" (exact numbers only: 14 days is 2 weeks, 17 days stays 17 days) ----

const SIZES = [['month', 30 * DAY_MS], ['week', 7 * DAY_MS], ['day', DAY_MS], ['hour', HOUR_MS], ['minute', MINUTE_MS]];

function unitOf(ms) {
  for (const [unit, size] of SIZES) if (ms >= size && ms % size === 0) return [unit, ms / size];
  return ['minute', Math.max(Math.round(ms / MINUTE_MS), 1)];
}

const NOUN = {
  en: { minute: ['minute', 'minutes'], hour: ['hour', 'hours'], day: ['day', 'days'], week: ['week', 'weeks'], month: ['month', 'months'] },
  de: { minute: ['Minute', 'Minuten'], hour: ['Stunde', 'Stunden'], day: ['Tag', 'Tagen'], week: ['Woche', 'Wochen'], month: ['Monat', 'Monaten'] },
  es: { minute: ['minuto', 'minutos'], hour: ['hora', 'horas'], day: ['día', 'días'], week: ['semana', 'semanas'], month: ['mes', 'meses'] },
  fr: { minute: ['minute', 'minutes'], hour: ['heure', 'heures'], day: ['jour', 'jours'], week: ['semaine', 'semaines'], month: ['mois', 'mois'] },
};
// Arabic: one, two (the dual), 3 to 10 (plural), 11 and more (singular again)
const AR = {
  minute: ['دقيقة', 'دقيقتين', 'دقائق', 'دقيقة'],
  hour: ['ساعة', 'ساعتين', 'ساعات', 'ساعة'],
  day: ['يوم', 'يومين', 'أيام', 'يوماً'],
  week: ['أسبوع', 'أسبوعين', 'أسابيع', 'أسبوعاً'],
  month: ['شهر', 'شهرين', 'أشهر', 'شهراً'],
};

/** "10 minutes", "2 hours", "3 days", "2 weeks", "1 month" in a language, for a length in milliseconds. */
export function span(lang, ms) {
  const [unit, n] = unitOf(ms);
  if (lang === 'ar') {
    const w = AR[unit];
    return n === 1 ? w[0] : n === 2 ? w[1] : n <= 10 ? `${n} ${w[2]}` : `${n} ${w[3]}`;
  }
  const [one, many] = (NOUN[lang] ?? NOUN.en)[unit];
  return `${n} ${n === 1 ? one : many}`;
}

const TOMORROW = { en: 'tomorrow', ar: 'غداً', de: 'morgen', es: 'mañana', fr: 'demain' };
const IN = { en: 'in', ar: 'بعد', de: 'in', es: 'dentro de', fr: 'dans' };

/** "in 3 days", "in 2 hours", "tomorrow" (exactly 24 hours). */
export const inSpan = (lang, ms) => (ms === DAY_MS ? TOMORROW[lang] : `${IN[lang]} ${span(lang, ms)}`);

/** How long a thing has been lent, in whole days ("2 weeks"), or null when it is less than a day: the text then says nothing about how long. */
const since = (lang, ms) => (ms >= DAY_MS ? span(lang, Math.floor(ms / DAY_MS) * DAY_MS) : null);

/** The name of a thing as it goes into a sentence: English says "the cordless drill" (a first capital of an ordinary word goes). */
function named(lang, name) {
  const n = String(name);
  if (lang !== 'en') return `"${n}"`;
  return `the ${/^[A-Z][a-z]+(\s|$)/.test(n) ? n[0].toLowerCase() + n.slice(1) : n}`;
}

const WITH = { en: 'with', ar: 'عند', de: 'bei', es: 'con', fr: 'chez' };

// How to stop the questions. The quoted words are read by parseReminderSwitch.
const STOP = {
  en: 'To stop these questions, reply "no reminder".',
  ar: 'لإيقاف هذه الأسئلة، اكتب "بدون تذكير".',
  de: 'Keine Nachfragen mehr? Antworte mit "keine Erinnerung".',
  es: 'Para no recibir más preguntas, responde "sin recordatorios".',
  fr: 'Pour ne plus recevoir ces questions, réponds "pas de rappel".',
};

// ---- the entries: (lang, ...args) -> text ----

const ENTRIES = {
  // one sentence after the reply that says somebody has a thing now (n: how many things were lent in that message)
  set: {
    en: (n, ms) => `I'll ask you about ${n > 1 ? 'them' : 'it'} ${inSpan('en', ms)}.`,
    ar: (n, ms) => `سأسألك عن ذلك ${inSpan('ar', ms)}.`,
    de: (n, ms) => `${inSpan('de', ms)[0].toUpperCase()}${inSpan('de', ms).slice(1)} frage ich dich danach.`,
    es: (n, ms) => `Te preguntaré por ${n > 1 ? 'ellos' : 'ello'} ${inSpan('es', ms)}.`,
    fr: (n, ms) => `Je te redemanderai ${inSpan('fr', ms)}.`,
  },
  // "remind me in 3 days": the answer
  scheduled: {
    en: (name, ms) => `Okay, I'll ask you about ${named('en', name)} ${inSpan('en', ms)}.`,
    ar: (name, ms) => `حسناً، سأسألك عن ${named('ar', name)} ${inSpan('ar', ms)}.`,
    de: (name, ms) => `Okay, ${inSpan('de', ms)} frage ich dich nach ${named('de', name)}.`,
    es: (name, ms) => `Vale, te preguntaré por ${named('es', name)} ${inSpan('es', ms)}.`,
    fr: (name, ms) => `D'accord, je te redemanderai pour ${named('fr', name)} ${inSpan('fr', ms)}.`,
  },
  // "no reminder" right after a lend or a reminder
  cancelled: {
    en: (name) => `Okay, I won't ask about ${named('en', name)}.`,
    ar: (name) => `حسناً، لن أسأل عن ${named('ar', name)} بعد الآن.`,
    de: (name) => `Okay, ich frage nicht mehr nach ${named('de', name)}.`,
    es: (name) => `Vale, ya no preguntaré por ${named('es', name)}.`,
    fr: (name) => `D'accord, je ne te redemanderai plus pour ${named('fr', name)}.`,
  },
  // "no reminder" at any other time; "remind me again" is in the text, so the way back is known
  off: {
    en: `Okay, I won't send you reminders. If you change your mind, say "remind me again".`,
    ar: 'حسناً، لن أرسل لك تذكيرات. إذا غيّرت رأيك، اكتب "ذكرني مرة أخرى".',
    de: 'Okay, ich schicke dir keine Erinnerungen mehr. Wenn du es dir anders überlegst, schreib "erinnere mich wieder".',
    es: 'Vale, no te enviaré recordatorios. Si cambias de idea, escribe "recuérdame otra vez".',
    fr: `D'accord, je ne t'enverrai plus de rappels. Si tu changes d'avis, écris "rappelle-moi à nouveau".`,
  },
  on: {
    en: 'Okay, reminders are on again.',
    ar: 'حسناً، عادت التذكيرات للعمل.',
    de: 'Okay, die Erinnerungen sind wieder an.',
    es: 'Vale, los recordatorios están activados otra vez.',
    fr: "D'accord, les rappels sont de nouveau activés.",
  },
  // the reminder itself: one thing (who has it, its name, how long it has been lent in ms). A loan of less than a day
  // says nothing about how long.
  one: {
    en: (who, name, ms) => `${who} ${since('en', ms) ? `has had ${named('en', name)} for ${since('en', ms)}` : `has ${named('en', name)}`}. Back home yet? If so, just say yes. ${STOP.en}`,
    ar: (who, name, ms) => `${WITH.ar} ${who}${since('ar', ms) ? ` منذ ${since('ar', ms)}` : ''}: ${named('ar', name)}. هل عاد الشيء إلى البيت؟ إذا نعم، قل نعم فقط. ${STOP.ar}`,
    de: (who, name, ms) => `${since('de', ms) ? `Seit ${since('de', ms)} bei ${who}` : `Bei ${who}`}: ${named('de', name)}. Schon zurück? Dann sag einfach ja. ${STOP.de}`,
    es: (who, name, ms) => `Con ${who}${since('es', ms) ? ` desde hace ${since('es', ms)}` : ''}: ${named('es', name)}. ¿Ya de vuelta? Si es así, di que sí. ${STOP.es}`,
    fr: (who, name, ms) => `Chez ${who}${since('fr', ms) ? ` depuis ${since('fr', ms)}` : ''} : ${named('fr', name)}. Déjà de retour ? Si oui, dis simplement oui. ${STOP.fr}`,
  },
  // ... and several (items: [{who, name, ms}], at most 5)
  many: {
    en: (items) => `A few things are still out:\n${lines('en', items)}\nIs any of them back? Just tell me which. ${STOP.en}`,
    ar: (items) => `هذه الأشياء ما زالت عند غيرك:\n${lines('ar', items)}\nهل رجع شيء منها؟ قل لي أيها. ${STOP.ar}`,
    de: (items) => `Das ist noch unterwegs:\n${lines('de', items)}\nIst etwas davon zurück? Sag mir einfach, was. ${STOP.de}`,
    es: (items) => `Esto sigue prestado:\n${lines('es', items)}\n¿Ha vuelto algo? Dime qué. ${STOP.es}`,
    fr: (items) => `Ces choses sont encore sorties :\n${lines('fr', items)}\nEst-ce que l'une est de retour ? Dis-moi laquelle. ${STOP.fr}`,
  },
};

function lines(lang, items) {
  return items.map((i) => `- ${i.name}, ${WITH[lang]} ${i.who}${since(lang, i.ms) ? ` (${since(lang, i.ms)})` : ''}`).join('\n');
}

/** One text by name, in a language (English when the language has no copy). */
export function remindText(name, lang, ...args) {
  const entry = ENTRIES[name];
  const v = entry[lang] ?? entry.en;
  return typeof v === 'function' ? v(...args) : v;
}

/** The entries, so a test can check that each one has all five languages. */
export const REMIND_ENTRIES = ENTRIES;
