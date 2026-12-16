// Which places hold food, which one is a shopping list, and when two names mean the same food. Read by the brain (what is
// said to the model) and by the items (what is bought is off the list), in the languages the app greets in (the fridge also in others).

const FOOD_PLACES = new RegExp(
  [
    String.raw`(?<!\p{L})(?:fridge|refrigerator|freezer|pantry|larder)(?!\p{L})`,
    String.raw`(?:k\u00fchl|gefrier|tiefk\u00fchl|vorrats)(?:schrank|truhe|fach|kammer|regal)|speisekammer`,
    String.raw`(?<!\p{L})(?:nevera|frigor\u00edfico|refrigerador|heladera|congelador|despensa|alacena)(?!\p{L})`,
    String.raw`(?<!\p{L})(?:frigo|r\u00e9frig\u00e9rateur|cong\u00e9lateur|garde-manger|placard)(?!\p{L})`,
    String.raw`\u0628\u0631\u0627\u062f|\u062b\u0644\u0627\u062c|\u0641\u0631\u064a\u0632\u0631|\u0645\u0648\u0646\u0629`,
    // it, pt, nl, sv, tr, pl, ru and uk: the app greets in five languages and answers in any
    String.raw`(?<!\p{L})(?:frigorifero|congelatore|dispensa|geladeira|frigorifico|koelkast|vriezer|voorraadkast|kylsk\u00e5p|skafferi|buzdolab\p{L}*|dondurucu|kiler|lod\u00f3wk\p{L}*|zamra\u017cark\p{L}*|spi\u017carni\p{L}*|\u0445\u043e\u043b\u043e\u0434\u0438\u043b\u044c\u043d\p{L}*|\u043c\u043e\u0440\u043e\u0437\u0438\u043b\p{L}*)(?!\p{L})`,
    String.raw`\u51b0\u7bb1|\u51b7\u8535\u5eab|\ub0c9\uc7a5\uace0|\u092b\u094d\u0930\u093f\u091c`, // zh, ja, ko, hi
  ].join('|'),
  'iu',
);
const SHOPPING_LIST =
  /(?:shopping|grocery) list|einkaufs?(?:liste|zettel)|lista de (?:la )?compras?|liste (?:de|des) courses|(?:\u0642\u0627\u0626\u0645\u0629|\u0644\u0627\u0626\u062d\u0629) (?:\u0627\u0644)?(?:\u062a\u0633\u0648\u0642|\u0645\u0634\u062a\u0631\u064a\u0627\u062a|\u0634\u0631\u0627\u0621)/iu;

/** A fridge, a freezer or a pantry, alone or in a longer text ("kitchen, fridge", "this is our pantry"). */
export const namesFoodPlace = (value) => FOOD_PLACES.test(String(value ?? ''));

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
  const words = String(text ?? '').normalize('NFC').toLowerCase().match(/[\p{L}\p{M}]+/gu) ?? [];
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
