// The family's iMessage group chat: which group belongs to which home, when a message calls the bot, and the little
// memory (never on disk) the conversation in a group needs. The conversation itself is src/group.js.
//
// What people say to each other in a group is none of the bot's business, so the bot only reacts when it is called:
// an iMessage mention of its line, or its name ("Tag") used the way you call somebody (callsTag below). Everything
// else is dropped before anything is stored, counted or logged (src/inbound.js).
//
// A group belongs to exactly one home. The table keeps the chat id sealed (like members.chat_id) and a keyed hash of it
// for the lookup (the hash is also the group's own key for the questions the bot asks there, see groupScope).
import { transaction } from '../store.js';
import { keyedHash } from './secrets.js';
import { seal } from './crypto.js';

/** After the bot asked somebody something in a group, their next message there within this time is the answer. */
export const ANSWER_WINDOW_MS = 2 * 60 * 1000;
/** A line like "the owner has to say hi here" is said once per hour per group. */
export const NUDGE_EVERY_MS = 60 * 60 * 1000;
const MAX_REMEMBERED = 5000; // people and groups remembered at the same time; the oldest goes first

// ---- the calling rule ----

// The name, as it is written in Latin and Arabic script (a different letter for the g sound). Arabic marks may follow.
const NAME = String.raw`(?:tag|تاغ|تاك|تاق|تاج)[ً-ٟ]*`;
// A word of greeting that may stand in front of the name: "hey Tag", "ok Tag", "hallo Tag", "hola Tag", "يا Tag".
const HELLO = String.raw`(?:hi|hello|hey|hiya|yo|ok|okay|hallo|moin|servus|hola|oye|vale|salut|bonjour|bonsoir|coucou|يا|هاي|هلا|اهلا|أهلا|مرحبا|سلام)[ً-ٟ]*`;
const NOT_A_LETTER = String.raw`(?![\p{L}\p{N}_]|['’]\p{L})`; // "Tag" and not "tagging", "Tage", "tag's"

const START = new RegExp(String.raw`^\s*(?:(${HELLO})[\s,!.:;\-،]+)?(@)?${NAME}${NOT_A_LETTER}([\s,:;!?.\-،؛؟]*)`, 'iu');
const END = new RegExp(String.raw`^([\s\S]*?)(?:(\s*[,:;،؛]\s*)|(\s+))(@)?${NAME}(\s*[?!.؟]*)\s*$`, 'iu');

// German "Tag" is the day: "Tag zusammen", "Tag allerseits", "Tag Leute" greet a group and call nobody.
const GERMAN_GREETING = new Set(['zusammen', 'allerseits', 'miteinander', 'ihr', 'euch', 'alle', 'leute', 'auch', 'du', 'liebe', 'lieben', 'herr', 'frau', 'noch']);
// Words that follow "tag" in other uses ("tag me", "tag along", "Tag der Arbeit") when no comma says it is a call.
const NOT_A_CALL_AFTER = new Set([
  'me', 'us', 'him', 'her', 'them', 'you', 'along', 'team', 'line', 'it', 'that', 'this', 'and', 'or', 'the', 'a', 'an', 'your', 'my', 'our', 'his', 'their', 'in', 'on', 'at', 'to', 'with', 'for',
  'everyone', 'everybody', 'all',
  'der', 'die', 'das', 'den', 'dem', 'des', 'ein', 'eine', 'einen', 'und', 'oder', 'fur', 'für', 'fuer', 'mit', 'nach', 'vor', 'im', 'am', 'an', 'zum', 'zur',
  'el', 'la', 'los', 'las', 'un', 'una', 'y', 'o', 'con', 'para', 'de', 'en', 'le', 'les', 'une', 'et', 'ou', 'avec', 'pour',
]);
// The word in front of a closing "Tag?" that shows it is a thing ("price tag?", "wie war dein Tag?", "guten Tag?"), not a call.
const A_THING_BEFORE = new Set([
  'the', 'a', 'an', 'this', 'that', 'your', 'my', 'his', 'her', 'our', 'their', 'its', 'any', 'no', 'new', 'another', 'each', 'every', 'one',
  'price', 'name', 'gift', 'luggage', 'dog', 'security', 'sale', 'id', 'key', 'hash', 'bag', 'tax', 'html', 'which', 'what',
  'der', 'die', 'das', 'den', 'dem', 'ein', 'eine', 'einen', 'einem', 'dein', 'deine', 'deinen', 'mein', 'meine', 'meinen', 'sein', 'ihr', 'unser', 'euer', 'jeden', 'jedem', 'jede',
  'welcher', 'welchen', 'welchem', 'guten', 'schonen', 'schönen', 'tollen', 'toller', 'lieber', 'ganzen', 'ersten', 'letzten', 'nachsten', 'nächsten', 'heutigen', 'an', 'am', 'pro',
  'el', 'la', 'un', 'una', 'tu', 'mi', 'su', 'ese', 'este', 'le', 'une', 'ton', 'ta', 'mon', 'ma', 'son', 'sa', 'ce', 'cet', 'cette',
]);

const firstWord = (text) => (/^[\p{L}\p{N}']+/u.exec(text.toLowerCase())?.[0] ?? '');
const lastWord = (text) => (/([\p{L}\p{N}']+)[^\p{L}\p{N}']*$/u.exec(text.toLowerCase())?.[1] ?? '');

/** The call at the start: "Tag, ...", "tag where ...", "Hey Tag ...", "@Tag ...", "hi Tag". The rest, or null. */
function callAtStart(text) {
  const m = START.exec(text);
  if (!m) return null;
  const [head, hello, at, divider] = m;
  const rest = text.slice(head.length).trim();
  const addressed = Boolean(hello || at);
  if (rest === '') return addressed || /[?؟]/.test(divider) ? '' : null; // a lone "Tag" or "Tag!" is a German hello
  if (addressed) return rest;
  const word = firstWord(rest);
  if (GERMAN_GREETING.has(word)) return null;
  const comma = /[,:;،؛]/.test(divider); // "Tag, ..." is clearly somebody being spoken to
  if (!comma && (NOT_A_CALL_AFTER.has(word) || /^\d/.test(rest))) return null;
  return rest;
}

/** The call at the end: "where is the charger, Tag?", "where is the charger Tag?". The rest, or null. */
function callAtEnd(text) {
  const m = END.exec(text);
  if (!m) return null;
  const [, before, comma, , at, tail] = m;
  const rest = before.trim();
  if (comma || at) return rest;
  if (!/[?؟]/.test(tail)) return null; // "see you tag" is no call, "where is it Tag?" is
  if (!/[.!?؟]$/.test(rest) && A_THING_BEFORE.has(lastWord(rest))) return null; // "the price tag?", "wie war dein Tag?"
  return rest;
}

/**
 * Whether a group message uses the bot's name to call it, and what is left of the message without the call.
 * Calls: the name at the start ("Tag, where is the charger?", "tag where is ...", "Hey Tag ...", "@Tag ...", "hi Tag"), or
 * at the end after a comma or before a question mark ("..., Tag" / "... Tag?"). The same in German, Spanish, French and
 * Arabic script. Not calls: "tag" inside a sentence ("price tag", "can you tag me"), the German day ("Guten Tag",
 * "Tag zusammen", "jeden Tag", "Wie war dein Tag?"), a lone "Tag".
 * The rest may be the empty string (a call with nothing asked), so test the result with `!== null`.
 * @param {unknown} text
 * @returns {string | null} the text without the call, or null when the message does not call the bot
 */
export function callsTag(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  return callAtStart(t) ?? callAtEnd(t);
}

// ---- words that mean one whole message ----

/** Lower case, no accents, no Arabic marks, one alef, one yeh, one heh, words only. */
const fold = (text) =>
  String(text ?? '')
    .normalize('NFKD')
    .replace(/[̀-ًͯ-ٰٟـ]/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ى/g, 'ي')
    .replace(/ة/g, 'ه')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}']+/gu, ' ')
    .trim();
const POLITE = new Set(['please', 'pls', 'bitte', 'por', 'favor', "s'il", 'il', 'vous', 'te', 'plait', 'jetzt', 'ahora', 'maintenant', 'now', 'من', 'فضلك', 'لو', 'سمحت', 'الان']);
/** A message as its words, the polite ones taken out ("leave please", "bitte geh"). */
const canon = (text) => fold(text).split(' ').filter((w) => w && !POLITE.has(w)).join(' ');
const phrases = (list) => new Set(list.map(canon));
/** The whole message is one of these phrases. */
const isOneOf = (set, text) => set.has(canon(text));

const LEAVE = phrases([
  'leave', 'leave the group', 'leave this group', 'leave group', 'stop', 'stop it', 'quit', 'go away', 'bye', 'bye bye', 'goodbye',
  'geh', 'geh weg', 'verlass', 'verlass die gruppe', 'verlasse die gruppe', 'gruppe verlassen', 'stopp', 'halt', 'hor auf', 'tschuss', 'tschus', 'tschuess', 'auf wiedersehen',
  'salir', 'sal', 'sal del grupo', 'vete', 'abandona el grupo', 'deja el grupo', 'para', 'parar', 'basta', 'adios', 'chao',
  'quitte', 'quitte le groupe', 'quitter', 'quitter le groupe', 'pars', 'arrete', 'arreter', 'au revoir', 'adieu',
  'غادر', 'غادر المجموعة', 'اخرج', 'اخرج من المجموعة', 'اترك المجموعة',
  'توقف', 'وقف', 'مع السلامة', 'وداعا', 'باي', 'اطلع',
]);

const OPEN_GROUP = phrases([
  'group', 'group chat', 'family group', 'family group chat', 'a group chat', 'open a group chat', 'open a group', 'open group chat', 'open the group chat',
  'make a group', 'make a group chat', 'create a group', 'create a group chat', 'open a family group', 'open a family group chat', 'make a family group', 'create a family group',
  'gruppe', 'gruppenchat', 'familiengruppe', 'gruppe offnen', 'gruppenchat offnen', 'offne einen gruppenchat', 'offne eine gruppe', 'gruppe erstellen', 'gruppenchat erstellen',
  'erstelle eine gruppe', 'mach eine gruppe', 'familiengruppe erstellen', 'familiengruppe offnen', 'eine gruppe machen', 'einen gruppenchat erstellen', 'einen gruppenchat offnen', 'gruppenchat machen',
  'grupo', 'chat de grupo', 'grupo familiar', 'grupo de la familia', 'abre un grupo', 'abrir un grupo', 'abre un chat de grupo', 'abrir un chat de grupo', 'crea un grupo', 'crear un grupo', 'hacer un grupo', 'crea un chat de grupo', 'crear un chat de grupo', 'hacer un chat de grupo',
  'groupe', 'groupe de discussion', 'groupe familial', 'groupe de famille', 'discussion de groupe', 'ouvre un groupe', 'ouvrir un groupe', 'ouvre un groupe de discussion', 'cree un groupe', 'creer un groupe', 'faire un groupe', 'ouvre une discussion de groupe', 'ouvrir une discussion de groupe', 'creer une discussion de groupe',
  'مجموعة', 'مجموعة محادثة', 'مجموعة عائلية', 'قروب', 'جروب', 'كروب',
  'قروب العائلة', 'جروب العائلة', 'افتح مجموعة', 'افتح قروب', 'افتح جروب',
  'سو قروب', 'سوي قروب', 'سوي مجموعة', 'اعمل قروب', 'اعمل مجموعة', 'انشئ مجموعة', 'افتح مجموعة محادثة',
]);

/** "leave", "stop", "bye" and their words in the other four languages: the whole message (the call taken out), polite words allowed. */
export const isLeaveCommand = (text) => isOneOf(LEAVE, text);
/** "group", "group chat", "open a group chat", "make a group" ...: the whole message, in five languages. The owner asks the bot to open the group. */
export const isOpenGroupCommand = (text) => isOneOf(OPEN_GROUP, text);

// ---- groups and homes ----

/** The keyed hash a group is looked up by. It is not the chat id, which only exists sealed in the table. */
const chatHash = (db, chatId) => keyedHash(db, 'home-group-chat', String(chatId));

/** A short key of one group, for the things that belong to it only (the questions asked there): see pendingKey in src/agent.js. */
export const groupScope = (db, chatId) => chatHash(db, chatId).slice(0, 16);

/**
 * Make a group the home's group. A group belongs to exactly one home: linking it again (the same home, or another one)
 * only changes the home. Never from a message of somebody who is not the owner (src/group.js decides).
 */
export function linkGroup(db, { chatId, homeId, linkedBy = null, now = Date.now() }) {
  if (!chatId || !homeId) throw new Error('chatId and homeId are required');
  db.prepare('INSERT OR REPLACE INTO home_groups (chat_hash, chat_id, home_id, linked_by, created_at) VALUES (?, ?, ?, ?, ?)').run(
    chatHash(db, chatId),
    seal(db, 'home_groups.chat_id', String(chatId)),
    homeId,
    linkedBy,
    now,
  );
}

/** The home a group belongs to: `{homeId, linkedBy, createdAt}`, or null when nobody linked it. */
export function groupHome(db, chatId) {
  const row = db.prepare('SELECT home_id, linked_by, created_at FROM home_groups WHERE chat_hash = ?').get(chatHash(db, chatId));
  return row ? { homeId: row.home_id, linkedBy: row.linked_by, createdAt: row.created_at } : null;
}

/** The bot goes silent in this group. Its open questions go with it. @returns {boolean} true when it was linked */
export function unlinkGroup(db, chatId) {
  return transaction(db, () => {
    const hash = chatHash(db, chatId);
    db.prepare('DELETE FROM pending WHERE member_id LIKE ?').run(`%|${hash.slice(0, 16)}`);
    return db.prepare('DELETE FROM home_groups WHERE chat_hash = ?').run(hash).changes > 0;
  });
}

/** A home is gone (or erased): its groups go silent. The open questions of the group go with the members' own (src/core/homes.js). */
export function unlinkHomeGroups(db, homeId) {
  db.prepare('DELETE FROM home_groups WHERE home_id = ?').run(homeId);
}

// ---- what the bot remembers about a group for a while (memory only) ----

const answers = new Map(); // chat + sender -> until when their next message is the answer
const said = new Map(); // chat + kind of line -> when it was said last

const remember = (map, key, value) => {
  map.delete(key);
  if (map.size >= MAX_REMEMBERED) map.delete(map.keys().next().value);
  map.set(key, value);
};

/** The bot just asked this person something in this group: their next message there is the answer, even without the name. */
export function expectAnswer(chatId, sender, now = Date.now()) {
  remember(answers, `${chatId}\u0000${sender}`, now + ANSWER_WINDOW_MS);
}

/** True once for the next message of a person the bot asked something (within two minutes). Asking ends it: one message only. */
export function takeAnswer(chatId, sender, now = Date.now()) {
  const key = `${chatId}\u0000${sender}`;
  const until = answers.get(key);
  answers.delete(key);
  return until !== undefined && now <= until;
}

/** True when this kind of line may be said in this group now (once per hour per group and kind), and counts as said. */
export function sayOnce(chatId, kind, now = Date.now()) {
  const key = `${chatId}\u0000${kind}`;
  const last = said.get(key);
  if (last !== undefined && now - last < NUDGE_EVERY_MS) return false;
  remember(said, key, now);
  return true;
}
