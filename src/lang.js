// Language of a message, offline and tiny (no model, no network). Used for the fixed replies and for
// the DEFAULT LANGUAGE line the brain gets. See docs/ARCHITECTURE.md, "Reply language".
//
// Order for every reply (resolveLang):
//   a. the language of the message text, when it has a real signal (detectLang);
//   b. else the member's preferred language (set by the home owner, for example from the dashboard);
//   c. else the member's last detected language (the brain's answer is saved there);
//   d. else English.

/** Languages the fixed replies exist in, and the only values a home owner can pick as a default. */
export const SUPPORTED_LANGS = ['en', 'ar', 'de', 'es', 'fr'];

/** English names of the supported languages, in the order a picker lists them. */
export const LANGUAGE_LABELS = Object.freeze([
  Object.freeze({ code: 'en', label: 'English' }),
  Object.freeze({ code: 'de', label: 'German' }),
  Object.freeze({ code: 'es', label: 'Spanish' }),
  Object.freeze({ code: 'fr', label: 'French' }),
  Object.freeze({ code: 'ar', label: 'Arabic' }),
]);

/**
 * The language codes named in HIDDEN_LANGS (comma separated, for example "ar"). Only supported codes are
 * kept; `warn` is called once with a line that has no values when something else was listed.
 * @param {unknown} value
 * @returns {string[]}
 */
export function parseHiddenLangs(value, warn = console.warn) {
  const names = String(value ?? '').split(',').map((n) => n.trim().toLowerCase()).filter(Boolean);
  const known = names.filter((n) => SUPPORTED_LANGS.includes(n));
  if (known.length !== names.length) warn('[config] HIDDEN_LANGS: some entries are not supported language codes and were ignored');
  return [...new Set(known)];
}

/**
 * The languages a picker may offer: all supported ones except the hidden codes. A hidden code stays
 * when `inUse` has it (someone in that home already uses it), unless `alwaysHide` is set.
 * @param {{hidden?: string[], inUse?: Iterable<string>, alwaysHide?: boolean}} [opts]
 * @returns {{code: string, label: string}[]}
 */
export function languageOptions({ hidden = [], inUse = [], alwaysHide = false } = {}) {
  const used = new Set(inUse);
  return LANGUAGE_LABELS.filter((l) => !hidden.includes(l.code) || (!alwaysHide && used.has(l.code))).map((l) => ({ ...l }));
}

const ARABIC = /[؀-ۿݐ-ݿ]/;
const MAX_SCAN = 1000;

// Short function words, accents and case removed. A word listed under one language counts 1 for it;
// a word listed under several languages is split between them, so shared words cancel out.
// Greetings and the help word of a language count as a signal (hello, hallo, hola, bonjour, hilfe ...).
// Words every language uses (hey, ciao) are listed under all of them, so they cancel out. The command
// words join and start, and the English help, are in no list: they are not a language.
const WORDS = {
  en: 'the where is are my of to and it did do does what you your we our with from this that there have has how can which who put please under behind not i thank thanks hi hello hiya good morning afternoon evening hey ciao',
  de: 'wo ist sind der die das und ich mein meine meinen meiner nicht habe hab liegt liegen auf aus mit von vom zum zur den dem des ein eine einen einer wie wer wann wohin wurde wir du dein deine ihr unter hinter neben ins bitte danke oder aber noch auch nur welche welcher steht stehen gelegt gestellt es hallo moin servus guten morgen tag abend hilfe hey ciao',
  es: 'donde esta estan estoy estas el la los las mi mis tu tus y un una unos unas que como cual cuales con por para del al hay puse puesto guarde deje meti tengo dentro debajo encima de en es hola buenos buenas dias tardes noches ayuda hey ciao',
  fr: 'ou est sont le la les un une des du de mon ma mes ton ta tes tu je j nous vous qui quoi qu que quel quelle dans sur sous avec pour pas ai suis en bonjour bonsoir salut coucou aide hey ciao',
};

// Places at home that one language only has a word for. A photo often comes with nothing else ("Fridge"), and without
// these the answer was in the language of the message before it. They are things people ask for, so not common words.
const PLACES = {
  en: 'fridge refrigerator freezer pantry larder kitchen basement cellar attic loft drawer shelf cupboard closet wardrobe hallway bedroom bathroom upstairs downstairs',
  de: 'kuhlschrank gefrierschrank gefriertruhe tiefkuhler speisekammer vorratskammer kuche keller dachboden schublade regal schrank flur schlafzimmer wohnzimmer badezimmer abstellraum',
  es: 'nevera frigorifico refrigerador heladera congelador despensa alacena cocina sotano atico cajon estante armario pasillo dormitorio bano',
  fr: 'frigo refrigerateur congelateur cuisine cave grenier tiroir etagere armoire couloir chambre',
};

function ownersOf(...lists) {
  const owners = new Map();
  for (const words of lists) {
    for (const [lang, list] of Object.entries(words)) {
      for (const w of list.split(' ')) owners.set(w, [...(owners.get(w) ?? []), lang]);
    }
  }
  return owners;
}
const WEIGHTS = ownersOf(WORDS);
const SIGNALS = ownersOf(WORDS, PLACES);

/** True for the short words every sentence has ("the", "my", "der"): they say nothing about which thing is meant. */
export const isCommonWord = (word) => WEIGHTS.has(word);

/** Lowercase words of a message: letters only, accents removed (dónde -> donde, où -> ou). */
function latinWords(text) {
  return (
    String(text ?? '')
      .slice(0, MAX_SCAN)
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .match(/\p{L}+/gu) ?? []
  );
}

/**
 * The language of a message when it has a real signal, else null. Arabic script means 'ar'. For Latin
 * text the common short words of en, de, es and fr and their words for places at home are counted; a tie or no hit at all is no signal.
 * Commands and codes ("JOIN TEA-31", "START", "?") and emoji carry no signal.
 * @returns {'en' | 'ar' | 'de' | 'es' | 'fr' | null}
 */
export function detectLang(text) {
  const raw = String(text ?? '');
  if (ARABIC.test(raw)) return 'ar';
  const score = { en: 0, de: 0, es: 0, fr: 0 };
  for (const word of latinWords(raw)) {
    const owners = SIGNALS.get(word);
    if (owners) for (const lang of owners) score[lang] += 1 / owners.length;
  }
  const ranked = Object.entries(score).sort((a, b) => b[1] - a[1]);
  const [best, second] = ranked;
  return best[1] >= 1 && best[1] > second[1] ? best[0] : null;
}

/** 'de-DE' -> 'de', 'AR' -> 'ar'; anything that is not a language code gives null. */
export function baseLang(code) {
  if (typeof code !== 'string') return null;
  const m = /^([A-Za-z]{2,3})(?:[-_][A-Za-z0-9]+)*$/.exec(code.trim());
  return m ? m[1].toLowerCase() : null;
}

/**
 * The language to answer in: the message (a), else the member's preferred language (b), else the last
 * detected one (c), else English (d). With empty text this is the member's default language.
 * @param {string} text
 * @param {{preferred_lang?: string | null, lang?: string | null} | null} [member]
 */
export function resolveLang(text, member) {
  return detectLang(text) ?? baseLang(member?.preferred_lang) ?? baseLang(member?.lang) ?? 'en';
}

const DATE_LOCALES = { en: 'en-GB', de: 'de-DE', es: 'es-ES', fr: 'fr-FR', ar: 'ar-u-nu-latn' };

/**
 * A short date in the language ("3 Dec", "3. Dez.", Arabic with Latin digits), with the year added when it is not the
 * year of `now`. Days are UTC days, like the dates of the home list. Used for "with Maria since 3 Dec".
 */
export function shortDate(ms, lang, now = Date.now()) {
  const withYear = new Date(ms).getUTCFullYear() !== new Date(now).getUTCFullYear();
  try {
    return new Intl.DateTimeFormat(DATE_LOCALES[lang] ?? 'en-GB', { day: 'numeric', month: 'short', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}
