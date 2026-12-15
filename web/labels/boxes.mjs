// Which boxes a home has, worked out from its saved things, and the link in the QR code of a box label.
// No page code in here: test/labels.test.mjs runs it in Node.

/** The most bytes one of our QR codes can hold (version 10, level M; public/qr.mjs). */
const MAX_LINK_BYTES = 213;
export const MAX_NAME = 60; // public/box.html shows at most this many characters of a name

// Words that make the last part of a place a box and not a shelf or a drawer, in the languages people text in.
const BOX_WORDS = new Set([
  'box', 'boxes', 'bin', 'crate', 'bag', 'tote', 'tub', 'trunk', 'suitcase', 'basket', 'container', 'carton', // English
  'kiste', 'karton', 'schachtel', 'koffer', 'tasche', 'korb', 'truhe', // German
  'caja', 'bolsa', 'maleta', 'cesta', // Spanish
  'carton', 'caisse', 'valise', 'panier', 'bo\u00EEte', // French
  '\u0635\u0646\u062F\u0648\u0642', '\u0627\u0644\u0635\u0646\u062F\u0648\u0642', // box, the box (Arabic)
  '\u0643\u0631\u062A\u0648\u0646\u0629', '\u0627\u0644\u0643\u0631\u062A\u0648\u0646\u0629', // carton, the carton (Arabic)
]);
const COMPOUND = /(?:box|kiste|karton|schachtel|koffer|tasche|korb|truhe)$/u; // "toolbox", "Weihnachtskiste"

const norm = (s) => String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
const wordsOf = (s) => norm(s).split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean);
const isBoxName = (name) => wordsOf(name).some((w) => BOX_WORDS.has(w) || COMPOUND.test(w));
const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** "garage, Christmas box" -> { head: 'garage', last: 'Christmas box' }. The comma may be the Arabic one. */
function splitPlace(place) {
  const parts = String(place ?? '').split(/[,\u060C]/).map((p) => p.trim()).filter(Boolean);
  const last = parts.pop() ?? '';
  return { head: parts.join(', '), last };
}

/**
 * The boxes of a home, from the things GET /api/home lists ({name, place, ...}).
 * A box is kept as the last part of a place ("garage, Christmas box"); one whose contents nobody noted yet is a saved
 * thing itself ("Box 7" at "garage"). A thing somebody has with them (held_by) is not in its box.
 * @returns {{name: string, place: string, contents: string[], printList: boolean, included: boolean}[]}
 */
export function boxesFromItems(items) {
  const list = (Array.isArray(items) ? items : []).filter((i) => i && typeof i.name === 'string' && typeof i.place === 'string');
  const boxes = new Map();
  const boxAt = (head, name) => {
    const key = `${norm(head)}|${norm(name)}`;
    if (!boxes.has(key)) boxes.set(key, { name: capital(name), place: head, contents: [], printList: true, included: true });
    return boxes.get(key);
  };
  const saved = new Set(list.map((i) => `${norm(i.place)}|${norm(i.name)}`));
  const alone = []; // a box that is a saved thing itself
  for (const item of list) {
    const { head, last } = splitPlace(item.place);
    if (last && (isBoxName(last) || (head && saved.has(`${norm(head)}|${norm(last)}`)))) {
      const box = boxAt(head, last);
      if (!item.held_by && !box.contents.some((c) => norm(c) === norm(item.name))) box.contents.push(item.name);
    } else if (isBoxName(item.name)) alone.push(item);
  }
  for (const item of alone) boxAt(splitPlace(item.place).head ? item.place.trim() : splitPlace(item.place).last, item.name.trim());
  const order = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
  return [...boxes.values()]
    .map((b) => ({ ...b, contents: b.contents.sort(order.compare), printList: b.contents.length > 0 }))
    .sort((a, b) => order.compare(a.name, b.name) || order.compare(a.place, b.place));
}

/**
 * What the QR code of a label opens: our page for this box, with the name after the # so that it never reaches the
 * server. A name that does not fit into the code (long, or not Latin: each letter takes 6 bytes) is cut, whole letters.
 */
export function boxLink(base, name) {
  const head = `${base}/box#n=`;
  const letters = Array.from(String(name ?? '').toWellFormed().replace(/\s+/g, ' ').trim()).slice(0, MAX_NAME);
  while (letters.length && head.length + encodeURIComponent(letters.join('')).length > MAX_LINK_BYTES) letters.pop();
  return head + encodeURIComponent(letters.join('').trim());
}
