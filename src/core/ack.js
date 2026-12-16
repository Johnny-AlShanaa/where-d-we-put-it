// "ok", "thanks", a thumbs up, a heart: a message that only closes the conversation. It needs no answer, and every
// answer is a wasted model call and a message the member did not want ("you're welcome" to a thumbs up is noise).
//
// The check is plain code: five languages (English, Arabic, German, Spanish, French), emoji, and small differences in
// spelling (letter case, accents, the Arabic marks and alef forms, stretched letters like "thaaanks" or "okkk", a few
// usual typos). It is a closed list on purpose, so that it can be proven by tests: only the WHOLE message counts.
// "ok the keys are in the drawer" is a normal message, and so is anything with a question mark.
//
// Words that can be an answer ("yes", "no", "sure") are not here: they may answer a question the bot asked, and
// "forget everything" is confirmed with them (src/agent.js). Whether a question is open is the caller's business
// (an open question makes even "ok" an ordinary message).

/** Letters of a word in one form: lower case, no accents, no Arabic marks, one alef, one yeh, one heh. */
export function fold(word) {
  return word
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '') // Latin accents
    .replace(/[ً-ٰٟـ]/g, '') // Arabic marks and the stretching line
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ئ/g, 'ي')
    .replace(/ة/g, 'ه')
    .toLowerCase();
}

/** One entry of a list as the words it is made of. */
const tokens = (entry) => (fold(entry).replace(/[’‘]/g, "'").match(/[\p{L}\p{N}']+/gu) ?? []);
const wordSet = (list) => new Set(list.map((entry) => tokens(entry).join(' ')));

// Words that close a conversation on their own (exported so a test can check every entry, in every language).
export const ACK_WORD_ENTRIES = [
  // English
  'ok', 'okay', 'okey', 'okie', 'oke', 'okk', 'okidoki', 'okeydokey', 'k', 'kk', 'kay', 'alright', 'aight', 'thanks', 'thank', 'thankyou', 'thanku', 'thx', 'thnx',
  'thnks', 'thanx', 'tks', 'tnx', 'ty', 'tysm', 'thankss', 'cheers', 'great', 'perfect', 'cool', 'nice', 'awesome', 'super', 'good',
  'excellent', 'wonderful', 'noted', 'understood', 'gotcha', 'np', 'lovely', 'brilliant', 'fab', 'sweet',
  // German
  'danke', 'dank', 'dankeschon', 'dankesehr', 'prima', 'perfekt', 'klasse', 'toll', 'gut', 'verstanden', 'passt', 'top', 'super', 'genial',
  'merci', 'ok', 'wunderbar', 'bestens',
  // Spanish
  'gracias', 'grasias', 'vale', 'genial', 'perfecto', 'estupendo', 'excelente', 'bien', 'entendido', 'listo', 'guay', 'buenisimo', 'chevere', 'gracia',
  // French
  'parfait', 'nickel', 'entendu', 'compris', 'impeccable', 'daccord', "d'accord", 'dac', 'mercii', 'mrc',
  // Arabic
  'شكرا', 'شكر', 'شكرن', 'مشكور', 'مشكوره', 'تسلم', 'تسلمي', 'يسلمو', 'يسلموا', 'تمام', 'اوكي', 'اوك', 'اوكيه', 'ماشي', 'حاضر', 'طيب', 'حسنا',
  'ممتاز', 'جميل', 'رائع', 'عافاك', 'ميرسي', 'اشكرك', 'مشكورين',
];
const ACK_WORDS = wordSet(ACK_WORD_ENTRIES);

// Phrases that only mean "ok, thanks" together.
export const ACK_PHRASE_ENTRIES = [
  'got it', 'all right', 'sounds good', 'sounds great', 'no problem', 'no worries', 'will do', 'thank you', 'thanks a lot',
  'alles klar', 'alles gut', 'in ordnung', 'geht klar', 'mach ich', 'vielen dank', 'besten dank', 'danke schon', 'danke sehr',
  'de acuerdo', 'muy bien', 'muchas gracias', 'mil gracias', 'muchisimas gracias', 'esta bien', 'todo bien',
  'tres bien', "c'est bon", "c'est note", 'bien recu', 'merci beaucoup', 'merci bien', 'bien sur',
  'الف شكرا', 'شكرا جزيلا', 'شكرا كتير', 'شكرا كثير', 'يعطيك العافيه', 'الله يعطيك العافيه', 'الله يعطيك العافية', 'كتر خيرك', 'الله يخليك',
  'بارك الله فيك', 'جزاك الله خيرا', 'تسلم ايدك', 'تسلم ايديك', 'ما قصرت',
];
const ACK_PHRASES = [...wordSet(ACK_PHRASE_ENTRIES)].map((p) => p.split(' ')).sort((a, b) => b.length - a.length);

// Words that may stand next to them without changing the meaning ("thanks a lot", "danke dir", "gracias amigo").
const FILLER = wordSet([
  'you', 'u', 'so', 'much', 'very', 'a', 'lot', 'lots', 'really', 'many', 'again', 'too', 'all', 'bro', 'man', 'mate', 'dude', 'buddy', 'guys',
  'friend', 'sir', 'it', 'that', 'got', 'now', 'then', 'dir', 'euch', 'ihnen', 'sehr', 'vielen', 'viel', 'herzlich', 'schon', 'amigo', 'amiga',
  'muchas', 'mil', 'muy', 'beaucoup', 'toi', 'vous', 'bien', 'lo', 'de', 'nuevo', 'لك', 'ليك', 'لكم', 'جزيلا', 'كتير', 'كثير', 'يا', 'حبيبي',
  'صديقي', 'جدا', 'كثيرا', 'الف', 'مره', 'الله',
]);

// Emoji that close a conversation: thumbs up, ok hand, folded hands, hearts, smiles, clapping, check marks.
const ACK_EMOJI = new Set(
  [
    0x1f44d, 0x1f44c, 0x1f64f, 0x2764, 0x2665, 0x1f499, 0x1f49a, 0x1f49b, 0x1f9e1, 0x1f49c, 0x1f5a4, 0x1f90d, 0x1f90e, 0x1f495, 0x1f496,
    0x1f497, 0x1f49e, 0x1f49d, 0x1f60a, 0x1f642, 0x1f600, 0x1f603, 0x1f604, 0x1f601, 0x1f60d, 0x1f970, 0x1f618, 0x1f609, 0x1f64c, 0x1f44f,
    0x2705, 0x2714, 0x1f4af, 0x1f602, 0x1f923, 0x1f973, 0x1f389, 0x1f4aa, 0x1faf6, 0x263a, 0x1f60e, 0x1f917, 0x1f607,
  ].map((c) => String.fromCodePoint(c)),
);
// One emoji: a pictograph with its skin tone, variation selector and joiners.
const EMOJI_RE = /\p{Extended_Pictographic}(?:[\u{1F3FB}-\u{1F3FF}️⃣]|‍\p{Extended_Pictographic})*/gu;
const SKIN_AND_SELECTOR = /[\u{1F3FB}-\u{1F3FF}️⃣]/gu;

/** A word as it may have been typed with stretched letters: itself, runs of 3 or more cut to 2, and cut to 1. */
function spellings(word) {
  const out = [word];
  if (/(.)\1\1/u.test(word)) out.push(word.replace(/(.)\1{2,}/gu, '$1$1'), word.replace(/(.)\1{2,}/gu, '$1'));
  return out;
}

/**
 * True when the whole message is an acknowledgement in one of the five languages: ok, thanks, thank you very much,
 * danke, gracias, merci, the Arabic words for thanks, a thumbs up or a heart, alone or together ("ok thanks 👍"). False for anything else,
 * and always false for a message with a question mark or with anything in it that is not on the lists.
 * @param {string} text
 */
export function isAcknowledgement(text) {
  const raw = String(text ?? '').trim();
  if (!raw || raw.length > 60 || /[?؟？]/u.test(raw)) return false;

  const emojis = raw.match(EMOJI_RE) ?? [];
  for (const e of emojis) {
    if (!ACK_EMOJI.has(e.replace(SKIN_AND_SELECTOR, ''))) return false; // a box, a face we do not know: not ours to judge
  }
  const rest = raw.replace(EMOJI_RE, ' ');
  const words = (fold(rest).replace(/[’‘]/g, "'").replace(/\bo\.k\b\.?/g, 'ok').match(/[\p{L}\p{N}']+/gu) ?? []).map((w) => w.replace(/^'+|'+$/g, ''));
  if (words.length === 0) return emojis.length > 0;
  if (words.length > 8) return false;

  let acks = 0;
  for (let i = 0; i < words.length; ) {
    const phrase = ACK_PHRASES.find((p) => p.every((w, k) => words[i + k] !== undefined && spellings(words[i + k]).includes(w)));
    if (phrase) {
      acks++;
      i += phrase.length;
      continue;
    }
    const forms = spellings(words[i]);
    if (forms.some((f) => ACK_WORDS.has(f))) acks++;
    else if (!forms.some((f) => FILLER.has(f))) return false;
    i++;
  }
  return acks > 0;
}

// ---- the tapback that stands in for a reply ----
// An acknowledgement gets no written answer, but a silent bot feels broken. It gets a tapback instead: a heart for thanks,
// a thumbs up for the rest ("ok", "great", a thumbs up). Which words mean thanks is listed here, next to the lists above.

// Words and phrases that say thanks (a subset of the lists above: a test checks that).
export const THANKS_WORD_ENTRIES = [
  'thanks', 'thank', 'thankyou', 'thanku', 'thx', 'thnx', 'thnks', 'thanx', 'tks', 'tnx', 'ty', 'tysm', 'thankss', 'cheers',
  'danke', 'dank', 'dankeschon', 'dankesehr', 'merci', 'mercii', 'mrc',
  'gracias', 'grasias', 'gracia',
  'شكرا', 'شكر', 'شكرن', 'مشكور', 'مشكوره', 'تسلم', 'تسلمي', 'يسلمو', 'يسلموا', 'عافاك', 'ميرسي', 'اشكرك', 'مشكورين',
];
export const THANKS_PHRASE_ENTRIES = [
  'thank you', 'thanks a lot',
  'vielen dank', 'besten dank', 'danke schon', 'danke sehr',
  'muchas gracias', 'mil gracias', 'muchisimas gracias',
  'merci beaucoup', 'merci bien',
  'الف شكرا', 'شكرا جزيلا', 'شكرا كتير', 'شكرا كثير', 'يعطيك العافيه', 'الله يعطيك العافيه', 'الله يعطيك العافية', 'كتر خيرك', 'الله يخليك',
  'بارك الله فيك', 'جزاك الله خيرا', 'تسلم ايدك', 'تسلم ايديك', 'ما قصرت',
];
const THANKS_WORDS = wordSet(THANKS_WORD_ENTRIES);
const THANKS_PHRASES = [...wordSet(THANKS_PHRASE_ENTRIES)].map((p) => p.split(' '));
// Folded hands and the hearts: they say thanks without a word.
const THANKS_EMOJI = new Set([0x1f64f, 0x2764, 0x1f499, 0x1f49a, 0x1f49b, 0x1f9e1, 0x1f49c, 0x1f5a4, 0x1f90d, 0x1f90e, 0x1f495, 0x1f496, 0x1f497, 0x1f49e, 0x1f49d, 0x1f970].map((c) => String.fromCodePoint(c)));

/**
 * The tapback for a message that is only an acknowledgement: 'love' when it says thanks, else 'like'. null for any other
 * message. Only the text is looked at, so the caller must know the member is known and nothing is waiting for an answer
 * (that is exactly when the agent gives no reply, see handleInbound).
 * @param {string} text
 * @returns {'love' | 'like' | null}
 */
export function ackTapback(text) {
  if (!isAcknowledgement(text)) return null;
  const raw = String(text);
  if ((raw.match(EMOJI_RE) ?? []).some((e) => THANKS_EMOJI.has(e.replace(SKIN_AND_SELECTOR, '')))) return 'love';
  const words = (fold(raw.replace(EMOJI_RE, ' ')).replace(/[’‘]/g, "'").replace(/\bo\.k\b\.?/g, 'ok').match(/[\p{L}\p{N}']+/gu) ?? []).map((w) => w.replace(/^'+|'+$/g, ''));
  for (let i = 0; i < words.length; i++) {
    if (spellings(words[i]).some((f) => THANKS_WORDS.has(f))) return 'love';
    if (THANKS_PHRASES.some((p) => p.every((w, k) => words[i + k] !== undefined && spellings(words[i + k]).includes(w)))) return 'love';
  }
  return 'like';
}
