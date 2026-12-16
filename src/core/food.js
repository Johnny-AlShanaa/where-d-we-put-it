// Which places hold food, which one is a shopping list, and when two names mean the same food. Read by the brain (what is
// said to the model) and by the items (what is bought is off the list), in the languages the app greets in (the fridge also in others).

import { isCommonWord } from '../lang.js';

// Each kind in en, de, es, fr and ar, then in it, pt, nl, sv, tr, pl, ru, uk (zh, ja, ko and hi for the fridge): the app
// greets in five languages and answers in any. The freezer is looked for first ("Tiefk\u00fchlschrank" has a fridge in it).
const kind = (words, ...parts) => new RegExp([`(?<!\\p{L})(?:${words})(?!\\p{L})`, ...parts].join('|'), 'iu');
const FOOD_PLACES = {
  freezer: kind(
    'freezer|congelador|cong\u00e9lateur|congelatore|vriezer|dondurucu|zamra\u017cark\\p{L}*|\u043c\u043e\u0440\u043e\u0437\u0438\u043b\\p{L}*',
    '(?:gefrier|tiefk\u00fchl)(?:schrank|truhe|fach|kammer|regal)',
    '\u0641\u0631\u064a\u0632\u0631',
  ),
  pantry: kind(
    'pantry|larder|despensa|alacena|garde-manger|placard|dispensa|voorraadkast|skafferi|kiler|spi\u017carni\\p{L}*',
    'vorrats(?:schrank|truhe|fach|kammer|regal)|speisekammer',
    '\u0645\u0648\u0646\u0629',
  ),
  fridge: kind(
    'fridge|refrigerator|nevera|frigor\u00edfico|refrigerador|heladera|frigo|r\u00e9frig\u00e9rateur|frigorifero|geladeira|frigorifico|koelkast|kylsk\u00e5p|buzdolab\\p{L}*|lod\u00f3wk\\p{L}*|\u0445\u043e\u043b\u043e\u0434\u0438\u043b\u044c\u043d\\p{L}*',
    'k\u00fchl(?:schrank|truhe|fach|kammer|regal)',
    '\u0628\u0631\u0627\u062f|\u062b\u0644\u0627\u062c|\u51b0\u7bb1|\u51b7\u8535\u5eab|\ub0c9\uc7a5\uace0|\u092b\u094d\u0930\u093f\u091c',
  ),
};
const SHOPPING_LIST =
  /(?:shopping|grocery) list|einkaufs?(?:liste|zettel)|lista de (?:la )?compras?|liste (?:de|des) courses|(?:\u0642\u0627\u0626\u0645\u0629|\u0644\u0627\u0626\u062d\u0629) (?:\u0627\u0644)?(?:\u062a\u0633\u0648\u0642|\u0645\u0634\u062a\u0631\u064a\u0627\u062a|\u0634\u0631\u0627\u0621)/iu;

/** A fridge, a freezer or a pantry, alone or in a longer text ("kitchen, fridge", "this is our pantry"). */
export const namesFoodPlace = (value) => foodPlaceKind(value) !== null;

/** @returns {'freezer' | 'pantry' | 'fridge' | null} */
function foodPlaceKind(value) {
  const text = String(value ?? '');
  return Object.keys(FOOD_PLACES).find((k) => FOOD_PLACES[k].test(text)) ?? null;
}

/**
 * "Fridge" in a home that has it under its Arabic or German name is the same fridge, not a second one. Only for names that say
 * nothing else: "garage fridge" and "kitchen, fridge" stay what they are.
 * @returns {string} the name the home uses, or the place as it came
 */
export function knownFoodPlace(place, places) {
  const alone = (p) => (wordsOf(p).filter((w) => !isCommonWord(w)).length === 1 ? foodPlaceKind(p) : null);
  const what = alone(place);
  if (!what || places.some((p) => String(p).trim().toLowerCase() === String(place).trim().toLowerCase())) return place;
  return places.find((p) => alone(p) === what) ?? place;
}
const wordsOf = (text) => String(text ?? '').normalize('NFC').toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? [];

// The words a typing mistake is compared with, whole words only (the ones short enough to be typed wrong on a phone).
const FOOD_PLACE_WORDS = [
  'fridge', 'refrigerator', 'freezer', 'pantry', 'k\u00fchlschrank', 'gefrierschrank', 'nevera', 'frigor\u00edfico', 'heladera',
  'congelador', 'despensa', 'r\u00e9frig\u00e9rateur', 'cong\u00e9lateur', 'frigorifero', 'geladeira', 'koelkast', 'buzdolab\u0131',
  '\u0628\u0631\u0627\u062f', '\u062b\u0644\u0627\u062c\u0629', '\u0641\u0631\u064a\u0632\u0631', // ar: fridge (two words), freezer
];
const MAX_CAPTION_WORDS = 3;

/** One letter wrong, missing, too many, or two neighbours swapped. */
function oneSlip(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return a === b;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  const [x, y] = [a.slice(i), b.slice(i)];
  return x.slice(1) === y.slice(1) || x.slice(1) === y || x === y.slice(1) || (x[0] === y[1] && x[1] === y[0] && x.slice(2) === y.slice(2));
}

/**
 * The short text of a photo ("fridge", "our fridge") when it is the name of a food place, else null. `typo` is the word
 * that was meant when it is one letter off ("frigde"): only a good guess, the photo has to show food as well.
 * @returns {{typo: string | null} | null}
 */
export function foodPlaceCaption(text) {
  const words = wordsOf(text);
  if (words.length === 0 || words.length > MAX_CAPTION_WORDS) return null;
  if (words.some(namesFoodPlace)) return { typo: null };
  for (const word of words) {
    const bare = word.replace(/^\u0627\u0644/, ''); // the Arabic article is part of the word
    const meant = FOOD_PLACE_WORDS.find((w) => oneSlip(bare, w));
    if (meant) return { typo: meant };
  }
  return null;
}

/** A place that is a shopping list: what is "there" is not at home yet. */
export const isShoppingList = (place) => SHOPPING_LIST.test(String(place ?? ''));

/** The same for "Eggs" and "egg", "strawberries" and "strawberry": letter case and the plural do not matter. */
export const foodKey = (name) =>
  String(name ?? '').replace(/\s+/g, ' ').trim().toLowerCase().replace(/ies$/, 'y').replace(/(?<=[oxz]|ss|ch|sh)es$|(?<=[^s])s$/, '');

const scriptOf = (word) => (/\p{Script=Latin}/u.test(word) ? 'Latin' : (/\p{Script=Arabic}/u.test(word) && 'Arabic') || 'other');
/** The name of a food in another script: the first tag that is in one ("yogurt" for the Arabic word), as a foodKey, or null. */
const translated = ({ name, tags }) => {
  const tag = (Array.isArray(tags) ? tags : []).find((t) => scriptOf(t) !== scriptOf(name));
  return tag ? foodKey(tag) : null;
};
/**
 * The same food, saved by one person in Arabic and by another in English: one thing in the fridge, not two. Only across
 * scripts: "bread" is also a tag of the tortillas, so within one language the tags say what a thing is like, not what it is.
 */
export const sameFoodTranslated = (a, b) => scriptOf(a.name) !== scriptOf(b.name) && (translated(a) === foodKey(b.name) || translated(b) === foodKey(a.name));
