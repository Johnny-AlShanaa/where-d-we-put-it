// The texts of the moving-day commands (src/move.js), in the five languages the fixed replies use (English, Arabic, German,
// Spanish, French). Every entry has all five. It is a file of its own, like remind-copy.js, and not part of COPY in
// src/agent.js, so the two do not meet there.
//
// A box is named by the people ("Box 3", "Christmas box"), so the sentences never agree with the name: they say
// "Box 3 is here" or put the name after a colon. The state of a box is never invented here: every sentence takes it from
// the row that was read (src/core/move.js).

export const MOVE_LANGS = ['en', 'ar', 'de', 'es', 'fr'];

/** The state of a box as a short word, for lists like "Box 3 (here)". */
const STATE_WORDS = {
  en: { planned: 'not packed yet', packed: 'packed', arrived: 'here', unpacked: 'unpacked' },
  ar: { planned: 'لم يُعبَّأ بعد', packed: 'معبأ', arrived: 'هنا', unpacked: 'مفرَّغ' },
  de: { planned: 'noch nicht gepackt', packed: 'gepackt', arrived: 'da', unpacked: 'ausgepackt' },
  es: { planned: 'sin empacar', packed: 'empacado', arrived: 'aquí', unpacked: 'desempacado' },
  fr: { planned: 'pas encore emballé', packed: 'emballé', arrived: 'là', unpacked: 'déballé' },
};

export const stateWord = (lang, state) => (STATE_WORDS[lang] ?? STATE_WORDS.en)[state];

const ENTRIES = {
  // one box moved: what is now true
  arrived: {
    en: (name, room) => `${name} is here. Room: ${room}.`,
    ar: (name, room) => `وصل ${name}. الغرفة: ${room}.`,
    de: (name, room) => `${name} ist da. Raum: ${room}.`,
    es: (name, room) => `Llegó ${name}. Habitación: ${room}.`,
    fr: (name, room) => `${name} est là. Pièce : ${room}.`,
  },
  packed: {
    en: (name) => `${name} is packed.`,
    ar: (name) => `تمت تعبئة ${name}.`,
    de: (name) => `${name} ist gepackt.`,
    es: (name) => `Se empacó ${name}.`,
    fr: (name) => `On a emballé ${name}.`,
  },
  unpacked: {
    en: (name) => `${name} is unpacked.`,
    ar: (name) => `تم تفريغ ${name}.`,
    de: (name) => `${name} ist ausgepackt.`,
    es: (name) => `Se desempacó ${name}.`,
    fr: (name) => `On a déballé ${name}.`,
  },
  // several boxes moved to the same state (list: "Box 3 (Bedroom), Box 5 (Kitchen)" or just the names)
  arrivedMany: {
    en: (list) => `Here now: ${list}.`,
    ar: (list) => `وصلت الآن: ${list}.`,
    de: (list) => `Jetzt da: ${list}.`,
    es: (list) => `Han llegado: ${list}.`,
    fr: (list) => `Sont là : ${list}.`,
  },
  packedMany: {
    en: (list) => `Packed: ${list}.`,
    ar: (list) => `تمت تعبئة: ${list}.`,
    de: (list) => `Gepackt: ${list}.`,
    es: (list) => `Se empacaron: ${list}.`,
    fr: (list) => `On a emballé : ${list}.`,
  },
  unpackedMany: {
    en: (list) => `Unpacked: ${list}.`,
    ar: (list) => `تم تفريغ: ${list}.`,
    de: (list) => `Ausgepackt: ${list}.`,
    es: (list) => `Se desempacaron: ${list}.`,
    fr: (list) => `On a déballé : ${list}.`,
  },
  // boxes that were already in that state (word: the state as a short word)
  same: {
    en: (word, list) => `Already marked as ${word}: ${list}.`,
    ar: (word, list) => `سبق تسجيله (${word}): ${list}.`,
    de: (word, list) => `Schon so vermerkt (${word}): ${list}.`,
    es: (word, list) => `Ya estaba así (${word}): ${list}.`,
    fr: (word, list) => `Déjà noté ainsi (${word}) : ${list}.`,
  },
  // boxes that are further along than what was said: they stay as they are (list: "Box 3 (unpacked)")
  past: {
    en: (list) => `Already past that step, nothing changed: ${list}.`,
    ar: (list) => `الحالة أبعد من ذلك، لم أغيّر شيئاً: ${list}.`,
    de: (list) => `Das ist schon weiter, ich ändere nichts: ${list}.`,
    es: (list) => `No cambio nada, ya pasó ese paso: ${list}.`,
    fr: (list) => `Déjà au-delà de cette étape, je ne change rien : ${list}.`,
  },
  // "did box 3 arrive?", "box 3 has not arrived": the true state of one box
  factPlanned: {
    en: (name, room) => `${name} is not packed yet. Room: ${room}.`,
    ar: (name, room) => `${name} لم يُعبَّأ بعد. الغرفة: ${room}.`,
    de: (name, room) => `${name} ist noch nicht gepackt. Raum: ${room}.`,
    es: (name, room) => `${name} todavía no se empacó. Habitación: ${room}.`,
    fr: (name, room) => `${name} n'est pas encore emballé. Pièce : ${room}.`,
  },
  factPacked: {
    en: (name, room) => `${name} is packed, not here yet. Room: ${room}.`,
    ar: (name, room) => `${name} معبأ ولم يصل بعد. الغرفة: ${room}.`,
    de: (name, room) => `${name} ist gepackt, aber noch nicht da. Raum: ${room}.`,
    es: (name, room) => `${name} ya se empacó, todavía no llegó. Habitación: ${room}.`,
    fr: (name, room) => `${name} est emballé, pas encore là. Pièce : ${room}.`,
  },
  factArrived: {
    en: (name, room) => `${name} is here. Room: ${room}.`,
    ar: (name, room) => `${name} هنا. الغرفة: ${room}.`,
    de: (name, room) => `${name} ist da. Raum: ${room}.`,
    es: (name, room) => `${name} ya llegó. Habitación: ${room}.`,
    fr: (name, room) => `${name} est là. Pièce : ${room}.`,
  },
  factUnpacked: {
    en: (name, room) => `${name} is here and unpacked. Room: ${room}.`,
    ar: (name, room) => `${name} هنا وتم تفريغه. الغرفة: ${room}.`,
    de: (name, room) => `${name} ist da und ausgepackt. Raum: ${room}.`,
    es: (name, room) => `${name} ya llegó y se desempacó. Habitación: ${room}.`,
    fr: (name, room) => `${name} est là et déballé. Pièce : ${room}.`,
  },
  // the whole move: how many are here, which are missing (packed, not here), which are not packed yet
  progress: {
    en: (here, total) => `Arrived so far: ${here} of ${total} boxes.`,
    ar: (here, total) => `وصل حتى الآن: ${here} من ${total} صناديق.`,
    de: (here, total) => `Bisher da: ${here} von ${total} Kisten.`,
    es: (here, total) => `Llegadas hasta ahora: ${here} de ${total} cajas.`,
    fr: (here, total) => `Arrivés jusqu'ici : ${here} cartons sur ${total}.`,
  },
  allHere: {
    en: (total) => `All ${total} boxes are here.`,
    ar: (total) => `وصلت كل الصناديق (${total}).`,
    de: (total) => `Alle ${total} Kisten sind da.`,
    es: (total) => `Las ${total} cajas están aquí.`,
    fr: (total) => `Les ${total} cartons sont tous là.`,
  },
  oneHere: {
    en: 'The only box is here.',
    ar: 'الصندوق الوحيد وصل.',
    de: 'Die einzige Kiste ist da.',
    es: 'La única caja está aquí.',
    fr: 'Le seul carton est là.',
  },
  missing: {
    en: (list) => `Missing: ${list}.`,
    ar: (list) => `الناقص: ${list}.`,
    de: (list) => `Es fehlen: ${list}.`,
    es: (list) => `Faltan: ${list}.`,
    fr: (list) => `Manquent : ${list}.`,
  },
  notPacked: {
    en: (list) => `Not packed yet: ${list}.`,
    ar: (list) => `لم تُعبَّأ بعد: ${list}.`,
    de: (list) => `Noch nicht gepackt: ${list}.`,
    es: (list) => `Sin empacar todavía: ${list}.`,
    fr: (list) => `Pas encore emballés : ${list}.`,
  },
  more: {
    en: (n) => `and ${n} more`,
    ar: (n) => `و${n} أخرى`,
    de: (n) => `und ${n} weitere`,
    es: (n) => `y ${n} más`,
    fr: (n) => `et ${n} de plus`,
  },
};

/** One text by name, in a language (English when the language has no copy). */
export function moveText(name, lang, ...args) {
  const entry = ENTRIES[name];
  const v = entry[lang] ?? entry.en;
  return typeof v === 'function' ? v(...args) : v;
}

/** The entries, so a test can check that each one has all five languages. */
export const MOVE_ENTRIES = ENTRIES;
