// "Show me the house": does a message, as a whole, ask for the drawn picture of the home? Pure code, no model.
//
// The message is cut into words (case, accents, Arabic marks and punctuation do not count). Every word has to be
// one the request is made of: a verb to ask with (show, send, draw ...), a picture word (picture, map, plan ...), a
// house word (house, home ...), the little words around them (me, please, can you, Tag ...). One word from outside
// that list (keys, Berlin, garage, attic, list ...) and it is not this request: "show me the house keys" is about
// the keys, "where is the picture of the house?" asks where something is, "what's in the house?" asks what is in it.
// So the sentence has to ask for the house as a whole, in en, ar, de, es or fr (the words may be mixed).
//
// Small slips of the thumb in the words that carry the request are forgiven ("show me the hous", "shwo me the huose"):
// a letter left out, two letters swapped, a letter twice, a space inside the word ("S how me the house"). Never a letter for another one: "horse" and "hose" are things.
//
// What counts: a request verb with the house ("show me the house", "can you draw my home?"), with a picture of it
// ("send me a picture of the house"), or with the map ("show me the map"); a picture of the house on its own
// ("picture of the house", "صورة البيت", "Bild vom Haus"); and "what does our home look like?". The house needs its
// "the", "our" or "my" ("draw a house" is not about this home), or a verb that can only mean it ("show me house"). Seeing needs a way in ("can I see", "I want to see").
//
// A saved thing named in the message (a thing called "House map") wins over all this: see namesSavedThing and
// asksForHouseIn, which knows the things of the home.
import { catalog } from './items.js';

const CATEGORIES = {
  // little words that mean nothing here
  fill: [
    // en
    'me us to of for please pls plz kindly thanks thank thx hey hi hello hiya ok okay so well oh tag now again once more quickly right here just whole entire full complete current actual floor',
    'can could would will may let i you we d ll m re s do does did want wanna at',
    // de
    'mir uns bitte mal doch du sie ich eben noch nochmal jetzt gleich nur danke hallo moin servus guten kurz schnell ganze ganzes ganzen gesamte zu mich von',
    'kann kannst konnte konntest konnten wurde wurdest will willst mochte mochtest moechte darf kannste aus eigentlich',
    // es
    'te por favor porfa porfis gracias hola buenas buenos dias tardes noches oye ey ahora otra vez de al a todo toda completa entera nos',
    // fr
    'moi nous toi tu vous il plait svp stp merci salut bonjour bonsoir coucou encore maintenant toute tout entiere complete n c j d t m tiens',
    // ar
    'لي الي علي لنا ع يا من فضلك لو سمحت لوسمحت رجاء رجاءا الان حاليا هلا اهلا مرحبا سلام هاي ممكن تقدر بتقدر فيك فيني قدر كل كامل شكرا ان انا تاغ تاك',
  ],
  det: [
    'the our my this that your',
    'das die der den dem des unser unsere unseren unserem unseres mein meine meinen meinem meines dein deine dieses diese dieser vom',
    'la el mi mis nuestra nuestro tu tus esta este del',
    'le les mon ma mes ton ta notre nos cette ce du au l',
  ],
  indef: ['a an', 'ein eine einen einem einer eines', 'un una', 'une'],
  // a way to ask for something
  req: [
    'show send draw display give bring make create generate render paint text',
    'zeig zeige zeigst zeigen zeigt zeichne zeichnest zeichnen zeichnet schick schicke schicken schickst sende sendest senden gib gebe geben mach machen erstelle erstellen',
    'muestra muestrame muestranos mostrar muestras ensena ensename ensenanos ensenar ensenas manda mandame mandanos mandar envia enviame envianos enviar dibuja dibujame dibujanos dibujar dame danos pasa pasame haz hazme genera crea',
    'montre montrez montrer affiche affichez envoie envoyez envoyer envois dessine dessinez dessiner donne donnez fais genere cree',
    'فرجيني فرجني فرجينا فرجيلي فرجي تفرجيني ورجيني ورجني ورجينا ورجيلي ورجي تورجيني ارني ارينا اريني تريني اعرض اعرضلي اعرضي تعرض تعرضلي اعرضها اعرضه',
    'ارسل ارسلي ارسللي ارسلها ابعت ابعتلي ابعتي ابعث ابعثلي تبعت تبعتلي ترسل ترسلي ارسم ارسملي ارسمي ارسمها ارسميلي ترسم ترسملي اعطني اعطيني هات',
  ],
  // to see: only with a way in ("can I see", "I want to see")
  see: [
    'see view watch look',
    'sehen ansehen anschauen angucken sehn',
    'ver mirar',
    'voir regarder visualiser',
    'اشوف شوف شوفني شوفنا اري ارى',
  ],
  lead: [
    'can could would may let want wanna like need wish',
    'kann kannst konnte konntest konnten koennte koennten darf will willst mochte mochtest moechte lass lasst',
    'puedes puedo podrias podria podrian quiero quisiera queria deja dejame',
    'peux peut pouvez pourrais pourriez veux voudrais voulez aimerais aimerait puis laisse laissez',
    'بدي بدنا اريد نريد ابي ابغي ابغى عايز عاوز ودي خليني خلنا ممكن اتمنى',
  ],
  // what is asked for
  pic: [
    'picture pictures pic pics image photo drawing sketch illustration',
    'bild bilder foto fotos zeichnung skizze illustration ansicht',
    'foto fotografia imagen dibujo ilustracion croquis vista',
    'image photo dessin schema croquis vue illustration',
    'صوره صور رسمه رسم تصميم',
  ],
  map: ['map maps plan layout blueprint', 'karte plan grundriss', 'mapa plano planos', 'plan carte', 'خريطه خارطه مخطط'],
  home: [
    'house home apartment flat',
    'haus hause hauses zuhause heim wohnung',
    'casa hogar piso vivienda apartamento departamento',
    'maison appartement appart logement foyer domicile',
  ],
  // the house with its "the" or "our" built in (Arabic)
  homeDet: ['البيت بيتنا بيتي بيتك المنزل منزلنا منزلي منزلك الشقه شقتنا شقتي'],
  // a picture of the house in one word, with its "the" built in (German, and the English spellings)
  homePic: ['hausplan hauskarte hausbild wohnungsplan floorplan housemap homemap'],
  // "what does our home look like?"
  ask: ['what how', 'wie', 'como que', 'comment quoi', 'شو ايش وش كيف ما ماذا اي'],
  look: [
    'look looks looking like',
    'sieht',
    'luce ve queda es aspecto parece',
    'ressemble ressemblent semble est',
    'شكل',
  ],
};

/** A message as plain words: lower case, no accents, no Arabic marks, one alef, one yeh, one heh, letters and digits only. */
export function words(text) {
  return String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ًͯ-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .replace(/ß/g, 'ss')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

// word -> the set of its kinds (a word can be two: "like" is a way in and a look word)
const LEXICON = new Map();
for (const [kind, lists] of Object.entries(CATEGORIES)) {
  for (const list of lists) {
    for (const word of words(list).split(' ')) {
      if (!LEXICON.has(word)) LEXICON.set(word, new Set());
      LEXICON.get(word).add(kind);
    }
  }
}

/** The words a slip is forgiven in: the ones that carry the request, in the form people use most. */
const FORGIVEN = [
  'show draw picture house home apartment',
  'zeig zeige zeichne haus zuhause wohnung',
  'muestra muestrame ensename dibuja casa hogar',
  'montre dessine maison appartement',
  'فرجيني ورجيني ارسم ارسملي صوره خريطه البيت بيتنا',
].flatMap((list) => words(list).split(' '));
/** Slips that are words of their own, and things people keep: they stay what they are. */
const REAL_WORDS = new Set([
  'hose hoe how sow homme', 'has hau hus ziege zeichen', 'cas', 'mason monte monter', 'البت اسم ارم صره بينا',
].flatMap((list) => words(list).split(' ')));

/** A word with one slip in it: a letter left out, two neighbours swapped, or a letter typed twice. The first letter stays. */
function slips(word) {
  const out = new Set();
  for (let i = 1; i < word.length; i++) {
    out.add(word.slice(0, i) + word.slice(i + 1));
    out.add(word.slice(0, i) + word[i] + word.slice(i));
    if (i + 1 < word.length) out.add(word.slice(0, i) + word[i + 1] + word[i] + word.slice(i + 2));
  }
  return out;
}

const CARRYING = new Set(FORGIVEN); // these words and their slips
for (const word of FORGIVEN) {
  for (const slip of slips(word)) {
    if (slip.length >= 3 && !REAL_WORDS.has(slip) && !LEXICON.has(slip)) {
      LEXICON.set(slip, LEXICON.get(word));
      CARRYING.add(slip);
    }
  }
}

/** Verbs that ask to see something: with them the house needs no "the" ("show me house"), unlike "send me home". */
const SHOWING = new Set(words('show draw zeig zeige zeichne muestra muestrame ensename dibuja montre dessine').split(' ').flatMap((word) => [word, ...slips(word)]));

const LITTLE = new Set(['fill', 'det', 'indef']); // words that carry no request of their own
const MAX_WORDS = 16;
const MAX_CHARS = 120;

/**
 * Does this message, as a whole, ask for the picture of the home?
 * @param {unknown} text
 * @returns {boolean}
 */
export function asksForHouse(text) {
  const raw = String(text ?? '');
  if (raw.length > MAX_CHARS) return false;
  const list = words(raw).split(' ').filter(Boolean);
  if (list.length < 2 || list.length > MAX_WORDS) return false; // one word alone is no request
  if (asksWith(list)) return true;
  // a space inside one of the words that carry the request: "S how me the house", "show me the hou se"
  return list.some((word, at) => at + 1 < list.length && CARRYING.has(word + list[at + 1]) && asksWith([...list.slice(0, at), word + list[at + 1], ...list.slice(at + 2)]));
}

/** The same question for the words of a message. */
function asksWith(list) {
  let req = false;
  let see = false;
  let lead = false;
  let pic = false;
  let map = false;
  let home = false;
  let ask = false;
  let look = false;
  let first = null; // the first word that is more than a little word: a question about the looks starts with its question word
  let determiner = null; // 'det' or 'indef': the last one seen, which is the one in front of the house word
  let homeHasItsDet = true; // false as soon as a house word stands behind "a" or behind nothing
  const showing = list.some((word) => SHOWING.has(word) && LEXICON.get(word)?.has('req'));

  for (const [at, word] of list.entries()) {
    const kinds = LEXICON.get(word);
    if (!kinds) return false; // one word that is not part of this request: the sentence is about something else
    if (first === null && ![...kinds].every((kind) => LITTLE.has(kind))) first = kinds;
    if (kinds.has('det')) determiner = 'det';
    if (kinds.has('indef')) determiner = 'indef';
    if (kinds.has('req')) req = true;
    if (kinds.has('see')) see = true;
    if (kinds.has('lead')) lead = true;
    if (kinds.has('pic')) pic = true;
    if (kinds.has('map')) pic = map = true;
    if (kinds.has('ask')) ask = true;
    if (kinds.has('look')) look = true;
    if (kinds.has('homeDet')) home = true;
    if (kinds.has('homePic')) home = pic = true;
    if (kinds.has('home')) {
      home = true;
      // "draw a house", "send me home": not this home. "house map" is one noun and needs none.
      if (determiner !== 'det' && !(showing && determiner === null) && !LEXICON.get(list[at + 1])?.has('pic') && !LEXICON.get(list[at + 1])?.has('map')) homeHasItsDet = false;
    }
  }

  const asks = req || (see && lead);
  if (home) return homeHasItsDet && (asks || pic || (look && ask && Boolean(first?.has('ask'))));
  return map && asks;
}

const GENERIC_NAMES = new Set(
  [...LEXICON].filter(([, kinds]) => kinds.has('home')).map(([word]) => word),
);

/**
 * Is one of the saved things (names) of a home named in the message? Whole words, letter case and accents ignored.
 * A thing whose name is only "house" or "home" does not count: it would switch the feature off for that home.
 * @param {unknown} text
 * @param {Iterable<string>} names
 */
export function namesSavedThing(text, names) {
  const said = ` ${words(text)} `;
  for (const name of names) {
    const folded = words(name);
    if (folded.length < 2 || GENERIC_NAMES.has(folded)) continue;
    if (said.includes(` ${folded} `)) return true;
  }
  return false;
}

/**
 * The question the chat asks: does the message ask for the picture of this home, and is it not about a thing saved in it?
 * The things are the ones the viewer may see (a member's own view in a private chat, nobody's in the family group).
 * @param {object} db
 * @param {string} homeId
 * @param {string | null} viewer a member id, or null for the group
 * @param {unknown} text
 * @param {number} [now]
 */
export function asksForHouseIn(db, homeId, viewer, text, now = Date.now()) {
  if (!asksForHouse(text)) return false;
  return !namesSavedThing(text, catalog(db, homeId, viewer, undefined, now).map((r) => r.name));
}
