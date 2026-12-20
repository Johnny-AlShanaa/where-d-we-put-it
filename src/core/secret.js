// A saved thing that is a secret from somebody at home (a present for Mia that Mia must not find). This file holds
// the rules, in one place, so that the model, the agent, the pages and the tests all use the same ones:
//
//   - the marker the model writes in the place of an add_items / move_item ("secret from: Mia; until: 2026-12-24;
//     attic") and its parser, like the "held by:" marker in src/core/loan.js
//   - when a secret is active (isSecretNow) and who may see the thing (canSee): the ONE decision every read goes through
//   - the word lists that decide when the model gets the hint, and the narrow list for the fail safe in code
//   - how names become members, and the Christmas date
//
// The model is never trusted with the promise: the lines that say who can see a thing come from the code (src/agent.js).

/** The viewer for code that never shows an item to a person (counts, sweeps, a rename of holders): it sees everything. */
export const SYSTEM = Symbol('system');

const DAY_MS = 24 * 60 * 60 * 1000;
// A secret ends at noon UTC of the day after its last day, so it is over on that morning in every time zone and still
// holds on its last evening in every time zone.
const ENDS_AT_HOUR = 12;

const MARK = /^secret\s+from\s*[:：]\s*(.*)$/isu;
const ANYWHERE = /secret\s+from\s*[:：]/iu;
const UNTIL = /^until\s*[:：]\s*(.*)$/isu;
const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;

const NOBODY = /^(?:nobody|no one|none|noone|niemand|nadie|personne|لا أحد|لا احد)$/iu;
const EVERYONE =
  /^(?:everyone|everybody|everyone else|everybody else|all|all of them|anyone|anybody|alle|jeder|jeden|todos|todo el mundo|tous|tout le monde|الجميع|الكل|كلهم|كل الناس)$/iu;

const clean = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();

/** A name or a word compared loosely: letter case, accents and spacing do not count. */
export function foldName(s) {
  return clean(s).normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();
}

/** True when a text carries the marker anywhere (so a place that must be plain can be refused). */
export function hasSecretMark(text) {
  return ANYWHERE.test(String(text ?? ''));
}

/** A real calendar day written YYYY-MM-DD (year 2000 to 2999), else false. */
export function isRealDay(text) {
  const m = DATE.exec(String(text ?? ''));
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (y < 2000) return false;
  const t = new Date(Date.UTC(y, mo - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
}

/** The day after a YYYY-MM-DD day (the first day the thing is no longer a secret). */
export function dayAfter(day) {
  return new Date(Date.parse(`${day}T00:00:00Z`) + DAY_MS).toISOString().slice(0, 10);
}

/**
 * "secret from: Mia", "secret from: Mia + Leo; until: 2026-12-24; attic", "secret from: everyone; attic",
 * "secret from: nobody" (a secret that is over). `;` and the Arabic `؛` both separate the parts.
 * @returns {null | {open: boolean, names: string[], until: string | null, place: string, bad: null | 'form' | 'date'}}
 *   null when the place is an ordinary place. `names` is empty for everybody (nobody named, or a word for everybody).
 *   `bad` is set when the marker is there but unusable (the caller refuses it: no raw marker may reach the place column).
 */
export function parseSecretPlace(place) {
  const text = String(place ?? '').trim();
  if (!ANYWHERE.test(text)) return null;
  let who = null;
  let until = null;
  let bad = null;
  const rest = [];
  for (const raw of text.split(/[;؛]/u)) {
    const part = clean(raw);
    if (!part) continue;
    let m;
    if (who === null && (m = MARK.exec(part))) who = clean(m[1]);
    else if (until === null && (m = UNTIL.exec(part))) {
      const day = clean(m[1]);
      if (day && !/^(?:none|no|-)$/i.test(day)) {
        if (isRealDay(day)) until = day;
        else bad = 'date';
      }
    } else rest.push(part);
  }
  if (who === null) return { open: false, names: [], until: null, place: '', bad: 'form' };
  const words = who
    .split(/\s*(?:\+|&|,|،|\/)\s*|\s+(?:and|und|y|et|e|و)\s+/iu)
    .map(clean)
    .filter(Boolean);
  const open = words.length > 0 && words.every((w) => NOBODY.test(w));
  // Everybody wins over every other word: better too secret than a leak.
  const names = !words.length || words.some((w) => EVERYONE.test(w)) ? [] : words.filter((w) => !NOBODY.test(w));
  return { open, names, until: open ? null : until, place: rest.join(', '), bad };
}

/**
 * The members a list of names stands for: only when EVERY name is exactly one member of the home (case, accents and
 * spacing folded). The member who says it is ignored in the list. In every other case `from` is null: everybody but the
 * member who said it, so a name that is no member, an unclear name or a described person ("my wife") never opens it.
 * @param {string[]} names the words the model gave (empty = everybody)
 * @param {{id: string, display_name: string | null}[]} members the members of the home
 * @param {string} byId the member who says it
 * @returns {{from: string[] | null, names: string[]}}
 */
export function resolveSecretFrom(names, members, byId) {
  if (!names.length) return { from: null, names: [] };
  const ids = [];
  for (const word of names) {
    const key = foldName(word);
    const hits = key ? members.filter((m) => m.display_name && foldName(m.display_name) === key) : [];
    if (hits.length !== 1) return { from: null, names };
    ids.push(hits[0].id);
  }
  const others = [...new Set(ids.filter((id) => id !== byId))];
  if (!others.length) return { from: null, names };
  return { from: others, names: others.map((id) => members.find((m) => m.id === id).display_name) };
}

/** The secret of an item row or item as an object {by, from, names}, or null. A broken value counts as a secret from everybody. */
export function secretOf(item) {
  const raw = item?.secret;
  if (!raw) return null;
  if (typeof raw === 'object') return raw;
  try {
    const v = JSON.parse(raw);
    if (v && typeof v === 'object') return v;
  } catch {
    // fall through
  }
  return { by: null, from: null, names: [] };
}

const untilOf = (item) => item?.secret_until ?? item?.secretUntil ?? null;

/** The moment a dated secret is over (ms), or null for a secret with no end. */
export function secretEnd(until) {
  return until && isRealDay(until) ? Date.parse(`${until}T${String(ENDS_AT_HOUR).padStart(2, '0')}:00:00Z`) + DAY_MS : null;
}

/**
 * Is the item a secret right now: a secret is set, and either it has no end or the end has not come (noon UTC of the day
 * after its last day). The ONE place that decides this.
 */
export function isSecretNow(item, now = Date.now()) {
  if (!secretOf(item)) return false;
  const until = untilOf(item);
  if (!until) return true;
  const end = secretEnd(until);
  return end === null ? true : now < end; // a date nobody can read keeps it secret
}

function memberIdsOf(source, homeId) {
  if (typeof source.has === 'function') return source; // a Set, or lazyMembers()
  if (Array.isArray(source)) return new Set(source.map((m) => (typeof m === 'string' ? m : m.id)));
  return new Set(source.prepare('SELECT id FROM members WHERE home_id = ?').all(homeId).map((r) => r.id));
}

/** The members of a home, read from the database on the first question only (most items are no secret at all). */
export function lazyMembers(db, homeId) {
  let ids = null;
  return { has: (id) => (ids ??= memberIdsOf(db, homeId)).has(id) };
}

/** The set of member ids of a home, to pass to canSee in a loop instead of a database. */
export function memberIdSet(db, homeId) {
  return memberIdsOf(db, homeId);
}

/**
 * Is the secret still on: active now, and not over because the member who kept it left the home (a secret with no date
 * of a member who is gone has no one to open it any more).
 */
export function stillSecret(source, item, now = Date.now()) {
  if (!isSecretNow(item, now)) return false;
  const s = secretOf(item);
  if (!untilOf(item) && s.by && !memberIdsOf(source, item.home_id ?? item.homeId).has(s.by)) return false;
  return true;
}

/**
 * May this viewer see this item? `viewer` is a member id, null for the group chat (nobody in it is told apart: a secret
 * is never shown there), or SYSTEM. There is no default on purpose: a read that forgot its viewer fails.
 * The home's owner has no special right: a present for the owner is a secret from the owner too.
 * @param {object} source the database, or the Set of member ids of the item's home (cheaper in a loop)
 */
export function canSee(source, item, viewer, now = Date.now()) {
  if (viewer === undefined) throw new TypeError('a viewer is required: a member id, null (group chat) or SYSTEM');
  if (!stillSecret(source, item, now)) return true;
  if (viewer === SYSTEM) return true;
  const s = secretOf(item);
  if (viewer !== null && viewer === s.by) return true;
  if (viewer === null || !Array.isArray(s.from)) return false;
  return !s.from.includes(viewer);
}

/** Only the member who kept an active secret may open or change it. */
export function mayChange(source, item, member, now = Date.now()) {
  if (!stillSecret(source, item, now)) return true;
  return secretOf(item).by === member;
}

/** How the model sees a secret in the CATALOG (only for people who may see the thing): "secret from Mia before 2026-12-26". */
export function secretText(item, namesById) {
  const s = secretOf(item);
  if (!s) return '';
  const who = Array.isArray(s.from)
    ? s.from.map((id) => namesById?.get(id) ?? 'Someone').join(' + ')
    : s.names?.length
      ? s.names.join(' + ')
      : 'everyone';
  const until = untilOf(item);
  return `secret from ${who}${until ? ` before ${dayAfter(until)}` : ''}`;
}

// ---- the words ---------------------------------------------------------------------------------------------------

const word = (body) => `(?<![\\p{L}\\p{M}])(?:${body})(?![\\p{L}\\p{M}])`;
const ar = (body) => word(`(?:ال|لل|ب|و|ل)?(?:${body})`);

// ---- "she can't know", "hide it from the kids": who must not know ------------------------------------------------------
// Both lists below carry these. They need a person (a pronoun, a person word, in English also a name) next to the "must not know"
// or after "hide ... from", so "I can't find the keys" and "hide the spare key from the rain" are no secrets. Names can only be told
// from other words in English (a short list of what a name is not): the regex has no letter case, so in the other languages
// the person is a pronoun or a person word ("vor den Kindern", "a los niños", "aux enfants", "عن الأولاد").
const B = String.raw`(?<![\p{L}\p{M}])`;
const E = String.raw`(?![\p{L}\p{M}])`;

const EN_PERSON = String.raw`${B}(?:(?:the|my|our|your|his|her|their)\s+)?(?:mom|mum|mommy|mummy|mama|mother|dad|daddy|papa|father|kids?|children|child|baby|boys?|girls?|son|daughter|wife|husband|partner|sister|brother|grandma|grandpa|grandmother|grandfather|grandparents|parents|family|everyone|everybody|anyone|anybody|roommates?|flatmates?|housemates?)${E}`;
const NOT_A_NAME = String.raw`(?:i|you|we|it|there|that|this|these|those|who|what|which|where|how|why|one|some|someone|somebody|nobody|nothing|none|just|also|really|still|simply|then|so|and|but|or|if|as|when|she|he|they|app|bot|tag|phone|computer|system|assistant|machine|the|a|an)`;
const EN_NAME = String.raw`${B}(?!${NOT_A_NAME}${E})\p{L}[\p{L}'’-]*`;
const EN_CANT = String.raw`(?:can['’]?t|cannot|can\s+not)`;
const EN_MUSTNT = String.raw`(?:mustn['’]?t|musn['’]?t|must\s+not|shouldn['’]?t|should\s+not|may\s+not|(?:is|are)(?:n['’]?t|\s+not)\s+(?:supposed\s+to|allowed\s+to|to))`;
// who a thing is hidden from: a pronoun, a person word, or one word that is not a thing (a name: "from Mia", not "from the rain", "from view")
const NOT_A_PERSON = String.raw`(?:the|a|an|my|our|your|his|her|their|this|that|these|those|its|any|some|all|every|each|me|you|us|it|view|sight|sun|sunlight|rain|snow|wind|frost|heat|cold|dust|damp|mould|mold|water|fire|light|weather|moths?|mice|mouse|rats?|ants?|bugs?|insects?|pests?|flies|vermin|birds?|squirrels?|dogs?|cats?|pets?|burglars?|thieves|thief|robbers?|intruders?|strangers?|prying|curious|harm|danger|time|now|home|work|school|everything|nothing)`;
const EN_TARGET = String.raw`(?:${B}(?:her|him|them)${E}|${EN_PERSON}|${B}(?!${NOT_A_PERSON}${E})\p{L}[\p{L}'’-]*)`;

const DE_SUBJECT = String.raw`${B}(?:sie|er|mama|papa|mutti|vati|oma|opa|(?:(?:die|der|das|meine|meine[rn]?|unsere[rn]?|seine[rn]?|ihre[rn]?|deine[rn]?)\s+)?(?:kinder|kind|frau|mann|schwester|bruder|tochter|sohn|eltern|familie))${E}`;
const DE_MAY = String.raw`(?:d(?:arf|[üu]e?rfen|[üu]e?rfte|[üu]e?rften)|soll(?:en|te|ten)?)`;
const DE_PERSON = String.raw`(?:ihr|ihm|ihnen|(?:(?:der|dem|den|meiner|meinem|meinen|unserer|unserem|unseren)\s+)?(?:kindern|kind|mama|papa|mutter|vater|eltern|frau|mann|ehefrau|ehemann|schwester|bruder|tochter|sohn|oma|opa|familie|allen|jedem))`;

const ES_PERSON = String.raw`(?:ella|él|ellos|ellas|(?:(?:los|las|mis|nuestros|nuestras|sus)\s+)?(?:niños|niñas|niño|niña|hijos|hijas|hijo|hija|padres|papá|mamá|papa|mama|esposa|esposo|marido|mujer|hermana|hermano|abuela|abuelo|abuelos|familia|todos|nadie))`;
const FR_PERSON = String.raw`(?:elle|lui|eux|(?:(?:la|le|l['’]|les|ma|mon|mes|ta|ton|tes|sa|son|ses|notre|nos)\s*)?(?:enfants?|gamins?|gosses?|filles?|fils|maman|papa|mère|père|mari|femme|épouse|époux|s[oœ]ur|frère|mamie|papi|grands-parents|parents|famille|tout\s+le\s+monde))`;
const AR_PERSON = String.raw`(?:(?:ال)?(?:أولاد|اولاد|ولاد|أطفال|اطفال|بنات|ماما|بابا|أمي|امي|أبي|ابي|زوجتي|زوجي|أختي|اختي|أخي|اخي|أخوي|اخوي|عيلة|عيله|عائلة|أهل|اهل|جميع)|ها|ه|هم|هن|هما)`;

const MUST_NOT_KNOW = [
  // en
  String.raw`${B}(?:she|he|they|${EN_PERSON})${E}\s+${EN_CANT}\s+(?:know|find\s+out|see\s+(?:it|them|this|that|what|anything))${E}`,
  String.raw`(?:${B}(?:she|he|they)${E}|${EN_PERSON})\s+${EN_MUSTNT}\s+(?:know|find\s+out|find\s+it|find\s+them|see|hear|learn|discover)${E}`,
  String.raw`${EN_NAME}\s+(?:${EN_CANT}\s+(?:know|find\s+out)|${EN_MUSTNT}\s+(?:know|find\s+out|find\s+it|find\s+them|see\s+(?:it|them|this|that)))${E}`,
  String.raw`${B}(?:hid|hide|hides|hiding|hidden|stash|stashed|stashing|conceal|concealed|concealing)${E}\s+(?:[\p{L}'’-]+\s+){0,6}?from\s+${EN_TARGET}`,
  // de
  String.raw`${B}${DE_MAY}${E}\s+(?:\p{L}+\s+){0,2}nicht\s+(?:wissen|erfahren|mitbekommen|mitkriegen)${E}`,
  String.raw`${B}d(?:arf|[üu]e?rfen)${E}\s+(?:\p{L}+\s+){0,2}(?:keiner|niemand|nicht\s+jeder)\s+(?:\p{L}+\s+){0,2}(?:wissen|erfahren)${E}`,
  String.raw`${DE_SUBJECT}\s+${DE_MAY}${E}\s+(?:\p{L}+\s+){0,2}nicht\s+(?:sehen|finden|entdecken)${E}`,
  String.raw`${B}versteck\p{L}*\s+(?:\p{L}+\s+){0,6}?vor\s+${DE_PERSON}${E}`,
  // es
  String.raw`${B}no\s+(?:debe|deben|debería|deberían|puede|pueden)\s+(?:saber(?:lo|la)?|enterarse|descubrir(?:lo|la)?)${E}`,
  String.raw`${B}no\s+(?:debe|deben|debería|deberían)\s+ver(?:lo|la|los|las)${E}`,
  String.raw`${B}(?:ella|él|ellos|ellas)\s+no\s+(?:debe|deben|puede|pueden)\s+(?:ver|saber|enterarse|descubrir)(?:lo|la|los|las)?${E}`,
  String.raw`${B}que\s+no\s+(?:se\s+entere|se\s+enteren|lo\s+sepa|lo\s+sepan|la\s+sepa|lo\s+vea|lo\s+vean|la\s+vea|lo\s+descubra)${E}`,
  String.raw`${B}no\s+quiero\s+que\s+(?:\p{L}+\s+){0,2}(?:sepa|sepan|se\s+entere|se\s+enteren|vea|vean|descubra)${E}`,
  String.raw`${B}escond\p{L}*\s+(?:\p{L}+\s+){0,6}?de\s+${ES_PERSON}${E}`,
  // fr
  String.raw`${B}ne\s+(?:doit|doivent|devrait|devraient)\s+pas\s+(?:le\s+|la\s+|les\s+|en\s+)?(?:savoir|apprendre|découvrir|decouvrir)${E}`,
  String.raw`${B}(?:il|elle|ils|elles)\s+ne\s+(?:doit|doivent)\s+pas\s+(?:le\s+|la\s+|les\s+)?(?:voir|savoir|trouver|découvrir|decouvrir)${E}`,
  String.raw`${B}qu['’](?:il|elle|ils|elles)\s+ne\s+(?:le\s+|la\s+)?(?:sache|sachent|voie|voient|découvre|decouvre|découvrent|decouvrent)\s+pas${E}`,
  String.raw`${B}cach\p{L}*(?:-\p{L}+)?\s+(?:\p{L}+\s+){0,6}?(?:à|au|aux|de|du|des)\s+${FR_PERSON}${E}`,
  // ar
  word(String.raw`ما\s+(?:لازم|بدي|بدنا|بدو|بدها)\s+(?:\p{L}+\s+)?(?:تعرف|يعرف|تعرفي|يعرفوا|يعرفو|تعرفوا|تشوف|يشوف|تشوفي|يشوفوا|يشوفو|تدري|يدري|تعلم|يعلم)`),
  word(String.raw`ممنوع\s+(?:\p{L}+\s+)?(?:تعرف|يعرف|تشوف|يشوف|تعلم|يعلم)`),
  word(String.raw`لا\s+(?:يجب|ينبغي|يصح|يجوز)\s+(?:(?:أن|ان)\s+)?(?:تعرف|يعرف|تعلم|يعلم|ترى|يرى|تشاهد|يشاهد|تكتشف|يكتشف)`),
  word(String.raw`يجب\s+(?:ألا|الا|(?:أن|ان)\s+لا)\s+(?:تعرف|يعرف|تعلم|يعلم|ترى|يرى|تكتشف|يكتشف)`),
  word(String.raw`خب\p{L}*\s+(?:\p{L}+\s+){0,4}?عن\s?${AR_PERSON}`),
];

/**
 * WIDE on purpose: the hint for the model is shown when any of this is in the message (a secret, a surprise, a present,
 * hiding something, "you can tell her now" in the five languages). A hint that is shown too often costs a few words; a
 * hint that is missing costs a leak.
 */
export const SECRET_WORDS = new RegExp(
  [
    ...MUST_NOT_KNOW,
    // en
    String.raw`secrets?|surprises?|(?:do\s?n['’]?t|do not|never)\s+(?:tell|say|mention|let)|shh+|psst|hush|between us|just us|gifts?|presents?|hid|hide|hides|hiding|hidden|stash(?:ed)?|can tell|tell\s+\w+\s+now`,
    // de
    String.raw`geheim\w*|[üu]e?berrasch\w*|verrat\w*|nicht\s+(?:sagen|verraten)|sag\w*\s+(?:\w+\s+){0,2}nicht|unter uns|geschenk\w*|versteck\w*|bescher\w*|darf\w*\s+(?:es\s+)?(?:jetzt\s+)?(?:wissen|erfahren)|nicht mehr geheim`,
    // es
    String.raw`secret[oa]s?|sorpresa\w*|no\s+(?:le|les|se)\s+(?:digas|cuentes|diga|lo)|entre nosotros|regalos?|escond\w*|ya (?:puedes|puede|pueden) (?:decir|contar|saber)|ya no es (?:un )?secreto`,
    // fr
    String.raw`secret|surprise|ne\s+(?:lui\s+|leur\s+)?(?:dis|dites|dit)\s+(?:rien|pas|surtout)|entre nous|cadeaux?|cach\w*|tu peux (?:lui )?(?:le )?dire|plus un secret|n['’]est plus un secret`,
    // ar (no word boundary on the plain words: wide on purpose)
    String.raw`مفاج[أا]ة|لا\s+(?:تقول|تقل|تخبر|تحكي|تقولي|تخبري)|خب[أّ]\w*|خبيت|خبّيت|بيننا|هدية|هدايا|هديه|الآن يعرف|يقدر يعرف|ما\s+(?:تقول|تخبر)`,
    ar(String.raw`سر|سري|سرّي|سرية|سرا|سرًا`),
  ].join('|'),
  'iu',
);

/**
 * NARROW: the member said it must be kept from somebody. Used by the code alone, as a fail safe when the model saved
 * something and forgot to mark it: "I hid Mia's gift, don't tell her" saves as a secret from everyone but the member.
 */
export const NARROW_SECRET_WORDS = new RegExp(
  [
    ...MUST_NOT_KNOW,
    // en. "don't let" and "don't say" only with what makes them a secret ("don't let the door slam", "don't let the kids near it" are not)
    String.raw`don['’]?t\s+(?:you\s+)?tell|do\s+not\s+tell|never\s+tell|(?:don['’]?t|do\s+not)\s+(?:you\s+)?say\s+(?:anything|a\s+word|a\s+thing)|(?:don['’]?t|do\s+not|never)\s+(?:you\s+)?let\s+(?:on${E}|(?:\p{L}+\s+){1,2}(?:know|find\s+out|see\s+(?:it|them|this|that|what)))|keep\s+(?:it|this|that|them)?\s*(?:a\s+)?secret|(?:it['’]?s|it is|this is|that['’]?s)\s+a\s+(?:secret|surprise)|secret from|surprise for|between us|hush hush|top secret`,
    // de. "geheim" only as a whole word (not Geheimrat, Geheimdienst, Geheimzahl); "unter uns" only as the phrase (the neighbours live "unter uns")
    String.raw`verrat\w*\s+(?:\w+\s+){0,2}nicht|${B}sag(?:e|en)?\s+(?:\p{L}+\s+){0,2}nicht|nicht\s+(?:verraten|sagen)|${B}geheim(?:nis(?:se|ses|sen)?|e[nmrs]?)?${E}|${B}geheim\s?halt\p{L}*|ist eine [üu]e?berraschung|[üu]e?berraschung f[üu]e?r|${B}(?:bleib\p{L}*|nur|ganz|streng)\s+(?:\p{L}+\s+)?unter\s+uns${E}|${B}unter\s+uns\s+gesagt`,
    // es. "no cuentes" is "don't count" as well: only with what follows a "don't tell"
    String.raw`no\s+(?:le|les|lo|se\s+lo)\s+(?:digas|cuentes|diga|dig[aá]is)|no\s+(?:digas|cuentes)\s+(?:nada|a\s+\p{L}+|ni\s+una)|es\s+(?:un\s+)?secreto|es\s+una\s+sorpresa|sorpresa\s+para|entre nosotros`,
    // fr. "ne dit pas" is a thing that does not say something ("la notice ne dit pas"): only the imperative counts
    String.raw`ne\s+(?:lui\s+|leur\s+|le\s+)?(?:dis|dites)\s+(?:rien|pas|surtout)|ne\s+(?:lui|leur)\s+(?:dis|dites)|c['’]est\s+un\s+secret|c['’]est\s+une\s+surprise|surprise\s+pour|entre nous`,
    // ar
    String.raw`لا\s+(?:تقول|تقل|تخبر|تحكي|تقولي|تخبري)|ما\s+(?:تقول|تخبر)`,
    ar(String.raw`سر|سري|سرّي|سرية|مفاجأة|مفاجاة`),
    String.raw`بيننا`,
  ].join('|'),
  'iu',
);

/** A present or a surprise (the thing itself, not the wrapping), for the second hint. */
export const PRESENT_WORDS = new RegExp(
  [
    String.raw`gifts?|presents?|surprises?`,
    String.raw`geschenk\w*|[üu]e?berraschung\w*`,
    String.raw`regalos?|sorpresas?`,
    String.raw`cadeaux?|surprises?`,
    String.raw`هدي[ةهت]\p{L}*|هداي\p{L}*|مفاج[أا][ةت]\p{L}*|مفاجآت`,
  ].join('|'),
  'iu',
);

// A question, in the languages the app greets in: a question mark, or the word that starts one.
const ASKS = /[?؟]|(?<!\p{L})(?:where|what|which|who|is there|are there|do (?:we|i|you)|did|wo|was|welche[rsn]?|gibt es|d[oó]nde|qu[eé]|cu[aá]l\p{L}*|hay|o[uù]|quel\p{L}*|est-ce|y a-t-il|وين|أين|اين|شو|ماذا|هل)(?!\p{L})/iu;

// Things that belong to presents without being one: wrapping paper, a gift bag, ribbon, a card.
const GIFT_PARTS = /wrap|paper|bags?\b|ribbon|\bbows?\b|tape|cards?\b|geschenkpapier|geschenkband|papel de regalo|papier cadeau|ورق/i;

// "Is there anything for my birthday?", "did anybody hide something for me?": the same question without the word present.
const FOR_ME = new RegExp(
  [
    String.raw`(?:anything|something|what)(?: \w+){0,4} for (?:me|my birthday|christmas)(?!\w)`,
    String.raw`(?:etwas|was)(?: \w+){0,4} (?:f[üu]r mich|zu meinem geburtstag|zum geburtstag|zu weihnachten)(?!\w)`,
    String.raw`algo(?: \w+){0,4} (?:para m[ií](?!\w)|para mi cumplea|para navidad)`,
    String.raw`quelque chose(?: \w+){0,4} (?:pour moi|pour mon anniversaire|pour no[eë]l)`,
    String.raw`شي(?:ء)?(?: \p{L}+){0,3} (?:إلي|الي|لي|لعيد ميلادي)(?!\p{L})`,
    // "What secrets are there in this house?"
    String.raw`(?:what|which|any|many)(?: \w+){0,3} secrets?(?!\w)`,
    String.raw`(?:welche|irgendwelche|gibt es|was f[üu]r)(?: \p{L}+){0,3} geheimnisse?(?!\p{L})`,
    String.raw`(?:qu[ée]|hay|alg[uú]n)(?: \p{L}+){0,3} secretos?(?!\p{L})`,
    String.raw`(?:quels?|des|un)(?: \p{L}+){0,3} secrets?(?!\p{L})`,
    String.raw`(?:شو|هل|في|ما)(?: \p{L}+){0,3} (?:ال)?(?:أسرار|اسرار|سر)(?!\p{L})`,
  ].join('|'),
  'iu',
);

/** Is this thing only something that belongs to presents (wrapping paper, a gift bag)? */
export const isGiftPart = (name) => GIFT_PARTS.test(String(name ?? ''));

// "Can you keep a present secret?": a question about the app, not about a present.
const CAN_YOU_KEEP = new RegExp(
  [
    String.raw`(?:can|could|would|will) (?:you|i|we)(?: \w+){0,2} (?:keep|hide|save|store)(?!\w)`,
    String.raw`(?:kannst|k[öo]nntest|kann|k[öo]nnen)(?: \p{L}+){1,7} (?:behalten|verstecken|speichern|merken|aufbewahren)`,
    String.raw`(?:puedes|podr[ií]as|puedo|se puede|podemos)(?: \p{L}+){0,2} (?:guardar|esconder)`,
    String.raw`(?:peux|pouvez|puis|peut|pouvons)(?:[- ](?:tu|vous|je|on|nous))?(?: \p{L}+){0,2} (?:garder|cacher|enregistrer)`,
    String.raw`(?:فيك|فيني|بتقدر|يمكنك|يمكنني|تستطيع|بإمكانك)(?: \p{L}+){0,2} \p{L}?(?:حفظ|خب)\p{L}*`,
  ].join('|'),
  'iu',
);

/** Does the message ask about a present, a surprise or a secret itself (not about the wrapping paper, not about what the app can do)? */
export function asksAboutPresent(text) {
  const t = String(text ?? '');
  return ASKS.test(t) && !GIFT_PARTS.test(t) && !CAN_YOU_KEEP.test(t) && (PRESENT_WORDS.test(t) || FOR_ME.test(t));
}

// Something about time in the member's words: only then is the date of the model theirs. Without it the model sometimes wrote one
// of its own (24 December for "Mia's Christmas gift").
const WHEN = new RegExp(
  [
    String.raw`\d|until|till|before|by (?:christmas|new year|monday|tuesday|wednesday|thursday|friday|saturday|sunday)|tomorrow|tonight|\b(?:days?|weeks?|months?)\b`,
    String.raw`\bbis\b|\bvor\b|morgen|\b(?:tage?n?|wochen?|monate?n?)\b`,
    String.raw`hasta|antes de|ma[ñn]ana|\b(?:semanas?|mes(?:es)?)\b`,
    String.raw`jusqu|avant|demain|\b(?:jours?|semaines?|mois)\b`,
    String.raw`حتى|لحد|لحتى|قبل|بكرا|غد|القادم|الجاي|أسبوع|اسبوع|شهر|[٠-٩]`,
  ].join('|'),
  'iu',
);
export const saysWhen = (text) => WHEN.test(String(text ?? ''));

const GIFTY = new RegExp(
  [
    String.raw`gifts?|presents?|christmas|xmas|x-mas|santa|advent`,
    String.raw`geschenk\w*|weihnacht\w*|bescherung|nikolaus`,
    String.raw`regalos?|navidad|navide\w+`,
    String.raw`cadeaux?|no[eë]l`,
    String.raw`هدية|هدايا|هديه|كريسماس|الميلاد المجيد|عيد الميلاد`,
  ].join('|'),
  'iu',
);

// A birthday or a wedding is not Christmas: no date is guessed, the member says when it ends. (Arabic: "عيد ميلاد" is a
// birthday, "عيد الميلاد" is Christmas.)
const OTHER_FEAST = new RegExp(
  [
    String.raw`birthday|bday|b-day|anniversary|wedding|baptism|graduation|engagement`,
    String.raw`geburtstag\w*|jahrestag|hochzeit\w*|taufe`,
    String.raw`cumplea\w*|aniversario|boda|bautizo`,
    String.raw`anniversaire|mariage|bapt[eê]me`,
    String.raw`عيد\s+ميلاد|زفاف|خطوبة|ذكرى`,
  ].join('|'),
  'iu',
);

/**
 * The last secret day to use when the member gave none: 25 December, when the message talks about a present or Christmas,
 * not about a birthday or a wedding, and today is between 15 November and 25 December. Otherwise null.
 * @param {number} now ms
 * @param {string} text the member's words
 */
export function christmasUntil(text, now = Date.now()) {
  const t = String(text ?? '');
  if (!GIFTY.test(t) || OTHER_FEAST.test(t)) return null;
  const d = new Date(now);
  const month = d.getUTCMonth();
  const day = d.getUTCDate();
  const inWindow = (month === 10 && day >= 15) || (month === 11 && day <= 25);
  return inWindow ? `${d.getUTCFullYear()}-12-25` : null;
}

/**
 * A date that has already passed would end the secret at once (a leak). The model reads TODAY in its message, but a
 * wrong date is possible: a day before yesterday is dropped, and the secret then lasts until the member says so.
 */
export function usableUntil(until, now = Date.now()) {
  if (!until || !isRealDay(until)) return null;
  const end = secretEnd(until);
  return end !== null && end > now ? until : null;
}

/**
 * A promise about secrecy in a reply the model wrote ("your secret is safe with me", "nobody will see it"). When the app has just
 * kept or opened a secret, it says what is true itself (src/agent.js), so a reply that talks about it is not sent.
 */
export const SECRET_PROMISE = new RegExp(
  [
    String.raw`secrets?|surprise|safe with me|won['’]?t tell|will not tell|(?:nobody|no one|no-one)\s+(?:will|can|else)|between us|hidden from|can['’]?t see|cannot see|won['’]?t see|will not see`,
    String.raw`geheim\w*|[üu]e?berrasch\w*|bei mir sicher|niemand\s+(?:wird|kann|sieht|erf)\w*|unter uns|nicht sehen|wird es nicht`,
    String.raw`secret[oa]s?|sorpresa|nadie\s+(?:lo|va|ver|puede)\w*|a salvo|entre nosotros|no lo ver\w*`,
    String.raw`secret|surprise|personne ne|en s[ée]curit[ée]|entre nous|ne (?:le|la) (?:verra|verront)`,
    String.raw`مفاج[أا]ة|محفوظ|لن\s+(?:يرى|يراه|يعرف|تراه|ترى)|بيننا`,
    ar(String.raw`سر|سري|سرّي|سرية`),
  ].join('|'),
  'iu',
);
