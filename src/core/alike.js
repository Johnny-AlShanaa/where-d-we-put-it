// "I moved the charger to the kitchen", with a red and a black charger saved: the model took the one saved last and said "Done". The
// wrong thing then has a wrong place, and nobody notices before they look for it. So plain code looks at every change the
// model wants to make: when the words of the member fit another saved thing just as well, nothing is changed and the app asks.
//
// It asks only when it is sure that the words leave it open. Any word next to the thing that this file does not know ("the
// phone charger", "the one I bought in May") may be what tells them apart, and then the model's choice stands.

/** The actions that change one saved thing. */
const CHANGES = new Set(['move_item', 'set_holder', 'set_count', 'add_note', 'delete_item', 'rename_item', 'set_secret']);
export const MAX_ASKED = 6;

/** One form for every spelling: lower case, no accents, no Arabic vowel signs, one alef, "ال" and the short words glued to it left out. */
const fold = (text) =>
  String(text ?? '')
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي');
const words = (text) => fold(text).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** The words of a text without the glued Arabic article: "الشاحن الأسود" and "شاحن أسود" meet. */
export const plainWords = (text) => words(text).map((w) => bare(w));
const bare = (word) => word.replace(/^(?:وال|بال|عال|كال|فال|لل|ال)(?=\p{L}{2})/u, '');

/** The same word with another ending: box and boxes, rot and roten, rojo and roja. */
function same(a, b) {
  if (a === b) return true;
  const short = Math.min(a.length, b.length);
  if (short < 3 || /\d/.test(a + b)) return false;
  let i = 0;
  while (i < short && a[i] === b[i]) i++;
  return i >= 3 && i >= short - 1 && a.length - i <= 2 && b.length - i <= 2;
}
export const has = (list, word) => list.some((w) => same(w, word));

const list = (text) => new Set(words(text));
const SMALL = list('the and for with from der die das und mit von los las del para con les des une avec pour');
/** What may stand before a thing without telling which one it is. */
const BEFORE = list(
  'the my our a an this that your moved put took lent gave left found have has used sold lost broke dropped returned lend ' +
    'der die das den dem des ein eine einen einem mein meine meinen meinem unser unsere unseren diese diesen dieser ' +
    'el la los las un una mi mis nuestro nuestra este esta ese esa ' +
    'le les une mon ma mes notre nos ce cet cette l',
);
const MINE = list('my mein meine meinen meinem mi mis mon ma mes');
/** What may stand after it. */
const AFTER = list(
  'is are was were to in into on onto at from out back now down up under behind away next over inside and with by near beside between because again today yesterday s ' +
    'ist sind war im ins auf aus zu zum zur nach von vom unter hinter neben jetzt weg an am bei mit und heute gestern ' +
    'esta estan al en de del desde bajo debajo detras ahora con y hoy ayer ' +
    'est sont dans sur a au aux du vers sous derriere maintenant chez avec et aujourd hier ' +
    'في على ع من الى لـ عند تحت فوق ورا وراء خلف جنب بجانب صار صارت هلق الآن اليوم مبارح موجود موجوده هو هي و مع',
);
const ARABIC = /^\p{Script=Arabic}/u;
const GLUED = /^(?:عال|بال|لل|عل|ل|ب)\p{L}{2,}/u; // "عالمطبخ", "بالمكتب", "للمطبخ"

/** The words of a name that say what it is. */
const nameWords = (name) => words(name).map(bare).filter((w) => /\d/.test(w) || (w.length > 2 && !SMALL.has(w)));
const everyWord = (r) => [r.name, r.description, ...(Array.isArray(r.tags) ? r.tags : []), r.place, r.held_by, r.added_by_name].flatMap((t) => words(t).map(bare)).filter((w) => /\d/.test(w) || w.length > 2);

/** Does the word at this spot stand alone ("the charger to ..."), with nothing beside it that could tell which one? */
function alone(said, i) {
  const before = said[i - 1];
  const after = said[i + 1];
  if (ARABIC.test(said[i])) return after === undefined || AFTER.has(after) || GLUED.test(after); // an Arabic adjective comes after the thing
  return (before === undefined || BEFORE.has(before)) && (after === undefined || AFTER.has(after));
}

/**
 * The saved things that the member's words fit equally well, when the model picked one of them for a change; null when the words
 * are clear, or when this code can not tell.
 * @param {{text: string, actions: object[], catalog: object[], memberName?: string}} input `catalog`: only what this member may see
 * @returns {object[] | null} two or more rows of the catalog, in its order
 */
export function alikeThings({ text, actions, catalog, memberName = '' }) {
  const changes = (Array.isArray(actions) ? actions : []).filter((a) => CHANGES.has(a?.type));
  if (changes.length === 0 || !Array.isArray(catalog)) return null;
  const said = words(text);
  const plain = said.map(bare);
  const telling = plain.filter((w, i) => w.length > 2 && ![w, said[i]].some((x) => SMALL.has(x) || BEFORE.has(x) || AFTER.has(x)));
  const touched = new Set(changes.map((a) => a.item_id));
  const me = nameWords(memberName);

  for (const change of changes) {
    const picked = catalog.find((r) => r.id === change.item_id);
    if (!picked) continue;
    const name = nameWords(picked.name);
    const target = words(change.new_place).map(bare);
    const own = everyWord(picked);
    const whole = name.length > 0 && name.every((w) => has(plain, w));
    const fits = (other) => {
      const theirs = nameWords(other.name);
      const spots = plain.flatMap((w, i) => (has(name, w) && has(theirs, w) ? [i] : []));
      if (spots.length === 0 || !spots.every((i) => alone(said, i))) return false;
      if (whole && !theirs.every((w) => has(plain, w))) return false; // "charger" is the thing called just that, not the phone charger
      if (change.new_place && fold(other.place) === fold(change.new_place)) return false; // it is there already, so it is not the one that moved
      const all = everyWord(other);
      // a word of the message that only the picked one has ("the charger from the bedroom")
      if (telling.some((w) => has(own, w) && !has(all, w) && !has(target, w))) return false;
      if (spots.some((i) => MINE.has(said[i - 1])) && ((picked.mine && !other.mine) || me.some((w) => has(own, w) && !has(all, w)))) return false;
      return true;
    };
    const others = catalog.filter((r) => r.id !== picked.id && fits(r));
    if (others.length === 0 || others.every((r) => touched.has(r.id))) continue; // "I moved the chargers": all of them
    const group = new Set([picked.id, ...others.map((r) => r.id)]);
    return catalog.filter((r) => group.has(r.id));
  }
  return null;
}

/** How the question and the poll name them: by name, with the place where two of them have the same name. */
export function alikeOptions(rows) {
  const names = rows.map((r) => fold(r.name).trim());
  return rows.map((r, i) => (names.filter((n) => n === names[i]).length > 1 && r.place ? `${r.name}, ${r.place}` : String(r.name)).slice(0, 100));
}
