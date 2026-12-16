// The options of a "which one?" poll, found in plain code from the question the bot just wrote and the saved things.
// (src/core/alike.js has the words: other endings and the Arabic article count as the same word.)
// A wrong poll is worse than none, so every doubt means no poll: the question must name 2 to 4 saved things (whole words,
// not as a part of a longer saved name), and the options must be different from each other.
import { has, plainWords } from './alike.js';

export const MIN_POLL_OPTIONS = 2;
export const MAX_POLL_OPTIONS = 4;
const MAX_OPTION_CHARS = 100;

/** The letters of a text in one form: lower case, no accents, so "Café" and "cafe" meet. Same length in and out for plain text. */
const fold = (text) => String(text ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();

/** The words of a text: "leo's charger" is leo, s, charger. */
const wordsOf = plainWords;

/**
 * The names a question says in short: "Which charger, the black one or the red one?", "Which passport, Leo's or Mia's?".
 * The names that share a word of the question (charger) belong together, and one of them is meant when every word that sets
 * it apart from the others (black) stands in the question too. A doubt gives nothing: a word that is also the place of
 * another one of them ("the paper ones in the kitchen" next to "kitchen scissors"), or two groups that disagree.
 * @param {string} text the folded question
 * @param {{name: string, place: string}[]} things the saved things, folded
 * @returns {string[]} the folded names, in the order of the question
 */
function namedInShort(text, things) {
  const asked = wordsOf(text);
  const names = [...new Set(things.map((t) => t.name))].map((name) => ({ name, words: wordsOf(name) }));
  let result = null;
  for (const word of new Set(asked)) {
    const group = names.filter((n) => has(n.words, word));
    if (group.length < MIN_POLL_OPTIONS) continue;
    const meant = [];
    for (const { name, words } of group) {
      const apart = words.filter((w) => !group.every((n) => has(n.words, w)));
      const strong = apart.filter((w) => !/^\p{L}{1,2}$/u.test(w)); // "of", "de" and the s of "Leo's" say nothing
      const own = strong.length > 0 ? strong : apart;
      if (own.length === 0 || !own.every((w) => has(asked, w))) continue;
      const others = things.filter((t) => t.name !== name && group.some((n) => n.name === t.name));
      if (others.some((t) => wordsOf(t.place).some((w) => has(own, w)))) return [];
      meant.push({ name, at: Math.min(...own.map((w) => asked.findIndex((a) => has([a], w)))) });
    }
    if (meant.length < MIN_POLL_OPTIONS) continue;
    const found = meant.sort((a, b) => a.at - b.at).map((m) => m.name);
    if (result && result.join('\n') !== found.join('\n')) return [];
    result = found;
  }
  return result ?? [];
}

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The options for a poll that asks which of several saved things is meant, or null when that is not clear cut.
 * Each saved thing whose name stands in the question as a whole word is an option: its name, or "name, place" for things
 * that share a name (so the person can tell them apart). A name that only appears inside a longer saved name that is also in
 * the question ("scissors" in "kitchen scissors") is not counted on its own. A question that has no full name in it may still
 * say them in short ("the black one or the red one"): see namedInShort.
 * @param {string} question what the bot is about to say
 * @param {{name: string, place?: string}[]} catalog the saved things of the home
 * @returns {string[] | null} 2 to 4 different texts, in the order they are named in the question
 */
export function pollOptions(question, catalog) {
  const text = fold(question);
  if (!text || !Array.isArray(catalog)) return null;

  // Where every name stands in the question. Two saved things with one name are found once, by the name.
  const names = [...new Set(catalog.map((item) => fold(item?.name).trim()).filter((name) => name.length >= 2))];
  const found = [];
  for (const name of names) {
    const word = new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegExp(name)}(?![\\p{L}\\p{N}])`, 'gu');
    for (const m of text.matchAll(word)) found.push({ name, start: m.index, end: m.index + name.length });
  }
  // A name inside the span of a longer name that is there too is part of that name, not a thing of its own.
  const own = found.filter((a) => !found.some((b) => b.name.length > a.name.length && b.start <= a.start && a.end <= b.end));
  let named = [...new Set(own.sort((a, b) => a.start - b.start).map((a) => a.name))];
  if (named.length < MIN_POLL_OPTIONS) {
    // Arabic glues "and" to the second one ("الشاحن الأسود والشاحن الأحمر"), so one full name may be found where two are meant.
    const things = catalog.map((item) => ({ name: fold(item?.name).trim(), place: fold(item?.place) }));
    const short = namedInShort(text, things.filter((t) => t.name.length >= 2));
    if (named.length === 0 || (short.length >= MIN_POLL_OPTIONS && named.every((n) => short.includes(n)))) named = short;
  }

  const options = [];
  for (const name of named) {
    const items = catalog.filter((item) => fold(item?.name).trim() === name);
    if (items.length === 1) options.push(String(items[0].name).trim());
    else for (const item of items) options.push(`${String(item.name).trim()}, ${String(item.place ?? '').trim()}`);
  }
  const texts = options.map((o) => o.slice(0, MAX_OPTION_CHARS));
  const distinct = new Set(texts.map((o) => fold(o)));
  if (texts.length < MIN_POLL_OPTIONS || texts.length > MAX_POLL_OPTIONS || distinct.size !== texts.length) return null;
  return texts;
}
