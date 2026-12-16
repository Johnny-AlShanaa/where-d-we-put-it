// What a member may say about the boxes of a move, read in plain code, before the model:
//   "box 3 arrived", "box 3 is here", "box 3 packed", "box 3 is unpacked"        a box moved one or more steps      -> kind 'step'
//   "boxes 3 and 5 arrived", "box 3, 4 and 5 are here", "the Christmas box arrived"                                  -> kind 'step'
//   "box 3 has not arrived", "did box 3 arrive?", "is box 3 here?"                nothing changes, the true answer  -> kind 'ask'
//   "which boxes are missing?", "are all the boxes here?", "how many boxes are left?"                               -> kind 'missing'
// Five languages (English, German, Spanish, French, Arabic), digits and the number words up to ten. The WHOLE message must be
// the sentence and nothing else, so everything that only looks alike ("box 3 is in the garage now", "box 3 is full of books",
// "what is still missing?" with no box word) goes to the model as before. The numbers are the same in every language: "Kiste 3"
// is "Box 3". This file only reads words; which boxes there are, and what to answer, is src/move.js.
import { fold } from './ack.js';

const MAX_CHARS = 120;
const MAX_WORDS = 14;

/** Words of a message in one form: lower case, no accents or Arabic marks, Arabic-Indic digits as digits, no apostrophes, "box3" as "box 3". */
export function tokens(text) {
  const digits = String(text ?? '')
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x6f0));
  const words = fold(digits).replace(/['’‘`´]/g, '').replace(/(\p{L})(\p{N})/gu, '$1 $2').replace(/(\p{N})(\p{L})/gu, '$1 $2').match(/[\p{L}\p{N}]+/gu) ?? [];
  // Arabic "al" in front of a box word: "الصندوق" is "صندوق"
  return words.map((w) => (w.startsWith('ال') && BOX_WORDS.has(w.slice(2)) ? w.slice(2) : w));
}

const set = (text) => new Set(text.split(/\s+/).filter(Boolean).map((w) => fold(w)));
const seqs = (list) => list.map((p) => tokens(p)).sort((a, b) => b.length - a.length);

// ---- what every language shares: the word for a box, a number, "and", "the" ----

const BOX_WORDS = set(
  [
    'box boxes crate crates',
    'kiste kisten karton kartons schachtel schachteln umzugskarton umzugskartons umzugskiste umzugskisten boxen',
    'caja cajas',
    'carton cartons caisse caisses boite boites',
    'صندوق صناديق كرتونة كراتين كرتون بوكس بوكسات',
  ].join(' '),
);
const LABELS = set('number no nr num nro numero nummer رقم');
const ARTICLES = set('the der die das den dem el la los las le les l');
const SEPARATORS = set('and und y et plus و');

const NUMBER_WORDS = Object.fromEntries(
  [
    ['one two three four five six seven eight nine ten'],
    ['eins zwei drei vier fünf sechs sieben acht neun zehn'],
    ['uno dos tres cuatro cinco seis siete ocho nueve diez'],
    ['deux trois quatre cinq six sept huit neuf dix'],
  ].flatMap(([line]) => {
    const words = line.split(' ');
    const skip = line.startsWith('deux') ? 2 : 1; // French has no word for 1 here: "un carton" is "a box"
    return words.map((w, i) => [fold(w), i + skip]);
  }),
);
Object.assign(NUMBER_WORDS, {
  واحد: 1, اثنين: 2, اثنان: 2, ثلاثة: 3, ثلاث: 3, أربعة: 4, أربع: 4, خمسة: 5, خمس: 5, ستة: 6, ست: 6, سبعة: 7, سبع: 7, ثمانية: 8, ثماني: 8, تسعة: 9, تسع: 9, عشرة: 10, عشر: 10,
});
for (const key of Object.keys(NUMBER_WORDS)) NUMBER_WORDS[fold(key)] = NUMBER_WORDS[key];

/** A whole number 1 to 999 from a digit string or a number word, else null. */
function numberOf(word) {
  if (/^\d{1,3}$/.test(word)) return Number(word) > 0 ? Number(word) : null;
  return NUMBER_WORDS[word] ?? null;
}

// ---- the languages ----
// fill: words that may stand at the edge of the sentence and mean nothing here ("is", "now", "the", "I", "already").
// starters: the words that open a question without a question mark ("did box 3 arrive").
// neg: a negation anywhere: nothing is changed, the true answer is given.
// after / before: the word for each step, after the box ("box 3 arrived") or before it ("arrived: box 3", Spanish and Arabic verbs first).
// miss: a closed vocabulary for "which boxes are missing?" (every word must be in it, at least one must be a signal word).

const TABLE = [
  {
    lang: 'en',
    fill: set('the is are was were has have had now just finally already all been got it its s i ive we weve ok okay yes hey hi so also yet again'),
    starters: set('did does do has have had is are was were'),
    neg: set('not no never nope isnt arent wasnt werent hasnt havent hadnt didnt doesnt dont cant wont'),
    after: {
      arrived: seqs(['arrived', 'arrive', 'arrives', 'here', 'came', 'made it', 'got here', 'showed up', 'turned up']),
      packed: seqs(['packed', 'packed up', 'ready']),
      unpacked: seqs(['unpacked', 'emptied']),
    },
    before: { arrived: seqs(['arrived']), packed: seqs(['packed']), unpacked: seqs(['unpacked', 'emptied']) },
    miss: {
      starters: set('which what how are is do have'),
      allowed: set('which what how many much are is there still left missing remaining outstanding here yet all the to come coming arrived not we do have any of them over'),
      signal: set('missing left remaining outstanding here arrived come coming all'),
    },
  },
  {
    lang: 'de',
    fill: set('ist sind wurde wurden hat haben ich hab habe wir jetzt schon bereits endlich gerade nun alle noch auch ja ok okay hey hallo also wieder nur es doch mal'),
    starters: set('ist sind hat haben wurde wurden'),
    neg: set('nicht nein kein keine keinen nie niemals'),
    after: {
      arrived: seqs(['da', 'hier', 'angekommen', 'eingetroffen', 'gekommen']),
      packed: seqs(['gepackt', 'eingepackt', 'verpackt', 'fertig', 'bereit', 'fertig gepackt', 'fertig verpackt']),
      unpacked: seqs(['ausgepackt', 'ausgeräumt']),
    },
    before: { arrived: [], packed: [], unpacked: [] },
    miss: {
      starters: set('welche wie sind ist fehlt fehlen'),
      allowed: set('welche wie viele sind ist noch fehlen fehlt fehlende offen übrig alle da hier angekommen die der das nicht schon bereits eigentlich also denn wo noch'),
      signal: set('fehlen fehlt fehlende offen übrig alle da hier angekommen'),
    },
  },
  {
    lang: 'es',
    fill: set('ya ha han he hemos esta estan fue fueron ahora ok vale hola todavia aun tambien por fin finalmente se lo'),
    starters: set('ha han'),
    neg: set('no nunca tampoco ni'),
    after: {
      arrived: seqs(['llegó', 'llegaron', 'llegado', 'llegada', 'llegados', 'llegadas', 'aquí', 'acá']),
      packed: seqs(['empacada', 'empacado', 'empacadas', 'empacados', 'lista', 'listo', 'listas', 'listos', 'embalada', 'embalado', 'preparada', 'preparado']),
      unpacked: seqs(['desempacada', 'desempacado', 'desempacadas', 'desempacados', 'vaciada', 'vaciado', 'desembalada', 'desembalado']),
    },
    before: { arrived: seqs(['llegó', 'llegaron']), packed: seqs(['empaqué', 'empacamos', 'embalé']), unpacked: seqs(['desempaqué', 'desempacamos', 'desembalé', 'vacié']) },
    miss: {
      starters: set('qué que cuáles cuales cuántas cuantas cuántos cuantos están estan han faltan'),
      allowed: set('qué que cuáles cuales cuántas cuantas cuántos cuantos cajas caja faltan falta quedan queda todas las los están estan aquí llegado llegaron llegar ya han ha todavía aún por de la el sin nos'),
      signal: set('faltan falta quedan queda todas aquí llegado llegaron llegar'),
    },
  },
  {
    lang: 'fr',
    fill: set('est sont a ont été bien déjà enfin maintenant ça ce cest jai on nous je ok oui salut bonjour tous toutes aussi encore vient y que qu'),
    starters: set('est sont a ont'),
    neg: set('pas non jamais ni'),
    after: {
      arrived: seqs(['arrivé', 'arrivée', 'arrivés', 'arrivées', 'est là', 'sont là', 'ici', 'présent', 'présente', "d'arriver"]),
      packed: seqs(['emballé', 'emballée', 'emballés', 'emballées', 'prêt', 'prête', 'prêts', 'prêtes', 'empaqueté', 'empaquetée']),
      unpacked: seqs(['déballé', 'déballée', 'déballés', 'déballées', 'vidé', 'vidée', 'vide']),
    },
    before: { arrived: [], packed: [], unpacked: [] },
    miss: {
      starters: set('quels quelles quel combien est sont ce'),
      allowed: set('quels quelles quel combien de manquent manque restent reste encore tous toutes les des sont est là ici arrivés arrivé ce que qu ça il y a en pas ont déjà bien'),
      signal: set('manquent manque restent reste tous toutes là ici arrivés arrivé'),
    },
  },
  {
    lang: 'ar',
    fill: set('هل تم قد الان الحين خلاص اوكي اوك نعم يا ايضا فعلا لقد'),
    starters: set('هل'),
    neg: set('ما مو مش لا لم لسا لسه لن ليس مب'),
    after: {
      arrived: seqs(['وصل', 'وصلت', 'وصلوا', 'وصلن', 'هنا', 'موجود', 'موجودة', 'جا', 'جت', 'جات']),
      packed: seqs(['جاهز', 'جاهزة', 'معبأ', 'معبأة', 'مغلف', 'مغلفة']),
      unpacked: seqs(['مفرغ', 'مفرغة']),
    },
    before: {
      arrived: seqs(['وصل', 'وصلت', 'وصلوا']),
      packed: seqs(['عبيت', 'عبأت', 'عبأنا', 'جهزت', 'جهزنا', 'غلفت']),
      unpacked: seqs(['فرغت', 'فرغنا', 'فرغ', 'فضيت']),
    },
    miss: {
      starters: set('كم ايش شو اي وين هل'),
      allowed: set('كم ايش شو اي وين هل باقي ناقصة الناقصة ناقص متبقية المتبقية كل كلها جميع وصلت وصل لسا لسه ما اللي موجودة هنا بعد من في'),
      signal: set('باقي ناقصة الناقصة ناقص متبقية المتبقية كل كلها وصلت وصل هنا لسا'),
    },
  },
];

for (const T of TABLE) for (const w of T.starters) T.fill.add(w); // a word that opens a question may also stand at the edge of a sentence

const STATE_ORDER = ['arrived', 'unpacked', 'packed'];

// ---- reading one sentence ----

const endsWith = (words, seq) => seq.length > 0 && words.length > seq.length && seq.every((w, i) => words[words.length - seq.length + i] === w);
const startsWith = (words, seq) => seq.length > 0 && words.length > seq.length && seq.every((w, i) => words[i] === w);

function trim(words, fill) {
  let from = 0;
  let to = words.length;
  while (from < to && fill.has(words[from])) from++;
  while (to > from && fill.has(words[to - 1])) to--;
  return words.slice(from, to);
}

/** Which boxes a phrase names: the numbers of "box 3 and 5", or the words of "Christmas box" without the box word. Null when it is neither. */
function readRef(words) {
  let t = words;
  while (t.length > 0 && ARTICLES.has(t[0])) t = t.slice(1);
  if (t.length === 0 || t.length > 8 || !t.some((w) => BOX_WORDS.has(w))) return null;
  if (BOX_WORDS.has(t[0])) {
    const numbers = [];
    let plain = true;
    for (const w of t.slice(1)) {
      const n = numberOf(w);
      if (n !== null) numbers.push(n);
      else if (!SEPARATORS.has(w) && !BOX_WORDS.has(w) && !ARTICLES.has(w)) plain = false;
    }
    if (plain && numbers.length > 0) return { numbers: [...new Set(numbers)] };
  }
  const bag = t.filter((w) => !BOX_WORDS.has(w) && !LABELS.has(w) && !ARTICLES.has(w));
  return bag.length > 0 ? { bag: bag.sort() } : null;
}

/** The words of a box's name that tell it apart ("Box 3" is ['3'], "Christmas box" is ['christmas']). */
export function boxBag(name) {
  return tokens(name)
    .filter((w) => !BOX_WORDS.has(w) && !LABELS.has(w) && !ARTICLES.has(w))
    .sort();
}

function readWith(T, words, asked) {
  const hasBox = words.some((w) => BOX_WORDS.has(w));
  if (!hasBox) return null;

  // "which boxes are missing?": a closed list of words, no number
  if (!words.some((w) => numberOf(w) !== null) && (asked || T.miss.starters.has(words[0]))) {
    const known = (w) => T.miss.allowed.has(w) || T.fill.has(w) || BOX_WORDS.has(w) || ARTICLES.has(w);
    if (words.every(known) && words.some((w) => T.miss.signal.has(w))) return { kind: 'missing' };
  }

  // the label in "box number 3" and "box no. 3" is not a negation
  const list = words.filter((w, i) => !(LABELS.has(w) && i > 0 && BOX_WORDS.has(words[i - 1]) && numberOf(words[i + 1]) !== null));
  const negated = list.some((w) => T.neg.has(w));
  const plain = list.filter((w) => !T.neg.has(w));
  const asks = asked || negated || T.starters.has(plain[0]);
  const core = trim(plain, T.fill);
  for (const state of STATE_ORDER) {
    for (const [seqsOf, test, cut] of [
      [T.after[state], endsWith, (s) => core.slice(0, core.length - s.length)],
      [T.before[state], startsWith, (s) => core.slice(s.length)],
    ]) {
      for (const seq of seqsOf) {
        if (!test(core, seq)) continue;
        const ref = readRef(trim(cut(seq), T.fill));
        if (ref) return { kind: asks ? 'ask' : 'step', state, ref };
      }
    }
  }
  return null;
}

/**
 * Read a message about the boxes of a move.
 * @returns {null | {lang: string, kind: 'missing'} | {lang: string, kind: 'step' | 'ask', state: 'arrived' | 'packed' | 'unpacked', ref: {numbers: number[]} | {bag: string[]}}}
 *   null for everything else (the message goes on to the model)
 */
export function parseMove(text) {
  const raw = String(text ?? '');
  if (raw.length === 0 || raw.length > MAX_CHARS) return null;
  const words = tokens(raw);
  if (words.length < 2 || words.length > MAX_WORDS) return null;
  const asked = /[?؟]/.test(raw);
  // The languages share words ("arrivé" is also "arrive"): every language reads it, the reading that names the boxes by
  // number wins, then the one with the fewest words left over for a name, then the first language in the table.
  const reads = TABLE.map((T) => ({ lang: T.lang, ...readWith(T, words, asked) })).filter((r) => r.kind);
  const score = (r) => (r.ref?.numbers ? 0 : r.ref ? 1 + r.ref.bag.length : 0);
  return reads.sort((a, b) => score(a) - score(b))[0] ?? null;
}

/** Which of the boxes (`{name}`) a reference names: all of them, or null when one is unknown or unclear. */
export function resolveRef(ref, boxes) {
  const bags = boxes.map((b) => ({ box: b, bag: boxBag(b.name) }));
  if (ref.numbers) {
    const found = [];
    for (const n of ref.numbers) {
      const hits = bags.filter(({ bag }) => bag.length === 1 && bag[0] === String(n));
      if (hits.length !== 1) return null;
      found.push(hits[0].box);
    }
    return found;
  }
  const hits = bags.filter(({ bag }) => bag.length === ref.bag.length && bag.every((w, i) => w === ref.bag[i]));
  return hits.length === 1 ? [hits[0].box] : null;
}
