// The options of a "which one?" poll, found in plain code from the question the bot just wrote and the saved things.
// A wrong poll is worse than none, so every doubt means no poll: the question must name 2 to 4 saved things (whole words,
// not as a part of a longer saved name), and the options must be different from each other.
export const MIN_POLL_OPTIONS = 2;
export const MAX_POLL_OPTIONS = 4;
const MAX_OPTION_CHARS = 100;

/** The letters of a text in one form: lower case, no accents, so "Café" and "cafe" meet. Same length in and out for plain text. */
const fold = (text) => String(text ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase();

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The options for a poll that asks which of several saved things is meant, or null when that is not clear cut.
 * Each saved thing whose name stands in the question as a whole word is an option: its name, or "name, place" for things
 * that share a name (so the person can tell them apart). A name that only appears inside a longer saved name that is also in
 * the question ("scissors" in "kitchen scissors") is not counted on its own.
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
  const named = [...new Set(own.sort((a, b) => a.start - b.start).map((a) => a.name))];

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
