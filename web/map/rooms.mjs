// Which room of the drawn house a place belongs to. Places are free text ("kitchen, jar on the fridge", "Keller, Regal 2"),
// so this looks for room words in the languages people use. The house has 11 rooms of its own; a room it does not have ("the
// kids' room", "second kitchen", "Mia's room") gets a new one, and what is no room at all hangs in "Elsewhere".
// `arabic`: the same words in Arabic, as escapes; they may stand inside a longer word (the article is written onto it).
export const ROOMS = [
  { id: 'attic', name: 'Attic', words: ['attic', 'loft', 'dachboden', 'speicher', 'desvan', 'altillo', 'grenier', 'combles'], arabic: 'علية|سقيفة|تتخيتة' },
  { id: 'bedroom', name: 'Bedroom', words: ['bedroom', 'nightstand', 'wardrobe', 'schlafzimmer', 'kleiderschrank', 'dormitorio', 'habitacion', 'chambre'], exact: ['bed', 'bett', 'cama', 'lit'], arabic: 'النوم|نوم|خزانة الملابس' },
  { id: 'bathroom', name: 'Bathroom', words: ['bathroom', 'badezimmer', 'toilet', 'medicine', 'washroom', 'bano', 'aseo', 'salle de bain'], exact: ['bad', 'wc', 'bath', 'gastebad'], arabic: 'حمام|تواليت' },
  { id: 'office', name: 'Office', words: ['office', 'desk', 'study', 'buro', 'arbeitszimmer', 'schreibtisch', 'oficina', 'despacho', 'escritorio', 'bureau'], arabic: 'مكتب' },
  { id: 'living', name: 'Living room', words: ['living', 'lounge', 'sofa', 'couch', 'bookshelf', 'bookcase', 'wohnzimmer', 'salon', 'sejour'], exact: ['tv'], arabic: 'صالون|جلوس|معيشة|كنباية' },
  { id: 'kitchen', name: 'Kitchen', words: ['kitchen', 'fridge', 'freezer', 'pantry', 'kuche', 'kuhlschrank', 'vorratskammer', 'cocina', 'nevera', 'despensa', 'cuisine', 'frigo'], exact: ['oven', 'sink'], arabic: 'مطبخ|براد|ثلاجة|فريزر' },
  { id: 'hall', name: 'Hall', words: ['hall', 'entrance', 'entry', 'corridor', 'closet', 'coat rack', 'flur', 'diele', 'garderobe', 'pasillo', 'entrada', 'recibidor', 'couloir', 'entree'], arabic: 'مدخل|ممر|كوريدور' },
  { id: 'basement', name: 'Basement', words: ['basement', 'cellar', 'keller', 'sotano', 'bodega', 'sous-sol'], exact: ['cave'], arabic: 'قبو' },
  { id: 'garage', name: 'Garage', words: ['garage', 'garaje', 'workshop', 'werkstatt'], arabic: 'كراج|جراج|مراب' },
  { id: 'car', name: 'Car', words: ['glove box', 'glove compartment', 'kofferraum', 'handschuhfach', 'maletero', 'guantera', 'voiture', 'coffre'], exact: ['car', 'van', 'truck', 'trunk', 'auto', 'wagen', 'coche', 'carro'], arabic: 'سيارة' },
  { id: 'garden', name: 'Garden', words: ['garden', 'backyard', 'greenhouse', 'balcony', 'terrace', 'patio', 'garten', 'schuppen', 'balkon', 'terrasse', 'jardin', 'balcon', 'cobertizo', 'remise'], exact: ['shed', 'yard'], arabic: 'حديقة|جنينة|بلكون|شرفة' },
];
export const ELSEWHERE = { id: 'elsewhere', name: 'Elsewhere' };
export const MAX_EXTRA = 6; // rooms the house can grow by (two storeys)

const plain = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ًͯ-ٟ]/g, '').replace(/ß/g, 'ss').replace(/[‘’`]/g, "'");
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// `words` may begin a longer one ("kitchens", "Kuchenschrank"); `exact` are short and must stand alone ("car", not "cardboard").
const PATTERNS = ROOMS.map(({ id, words, exact = [], arabic }) => ({
  id,
  re: new RegExp(`\\b(?:(?:${words.map(escape).join('|')})|(?:${exact.map(escape).join('|') || '(?!)'})\\b)|${arabic}`),
}));

/** The room of the house a text names first, or null. */
function baseOf(part) {
  let best = null;
  for (const { id, re } of PATTERNS) {
    const at = part.search(re);
    if (at >= 0 && (!best || at < best.at)) best = { id, at };
  }
  return best?.id ?? null;
}

// ---- rooms the drawn house does not have ----

// What kind of room it is (House.jsx draws each kind). The first that fits counts.
const KINDS = [
  ['dining', /\bdining|esszimmer|\bcomedor\b|salle a manger|سفرة|غرفة الطعام/],
  ['gym', /\bgym\b|\bfitness|\bworkout|\bgimnasio\b|salle de sport|\bsportraum/],
  ['laundry', /\blaundry|\butility room|\bwaschkuche|\bwaschraum|hauswirtschaftsraum|\blavadero\b|\bbuanderie\b|غرفة الغسيل/],
  ['storage', /\bstorage(?: room| closet)?$|\bstore ?room|\bbox room|\babstell(?:raum|kammer)|\btrastero\b|\bdebarras\b|مستودع/],
  ['kids', /\bkids?\b|\bchild|\bnursery|\bplay ?room|\bbaby|kinderzimmer|spielzimmer|babyzimmer|\bninos\b|\benfants?\b|salle de jeux|اطفال|اولاد/],
  ['guest', /\bguest|\bgaste|\binvitados\b|\bamis\b|ضيوف/],
];
const ROOM_WORD = /(?:room|zimmer|raum|kammer)s?$|\b(?:room|habitacion|cuarto|sala|piece|salle|chambre|library|studio|sauna|cinema|conservatory|bibliothek|biblioteca|bibliotheque)\b|غرفة/;
// "Mia's room", "Mias Zimmer", "cuarto de Mia", "chambre de Mia". Not "men's" or "the kids' room" (that is a kind).
const OWNER = [/^(\p{L}[\p{L}-]+)'s? (?:bed)?room$/u, /^(\p{L}[\p{L}-]+)s'? (?:schlaf)?zimmer$/u, /^(?:cuarto|habitacion|dormitorio|chambre|zimmer|room) (?:de |d'|von |of )(\p{L}[\p{L}-]+)$/u, /^غرفة (?!ال)(\p{L}+)$/u];
// What tells a second kitchen from the first one. "Big", "main" and "first" are the first one.
const WHICH = [
  ['2', /\b(?:second|2nd|2|two|zweite[rsn]?|segund[oa]|deuxieme|other|andere[rsn]?|otr[oa]|autre)\b|تاني|ثاني/],
  ['3', /\b(?:third|3rd|3|dritte[rsn]?|tercer[oa]?|troisieme)\b/],
  ['up', /\b(?:upstairs|upper|top floor|oben|obere[rsn]?|de arriba|du haut)\b/],
  ['down', /\b(?:downstairs|lower|unten|untere[rsn]?|de abajo|du bas)\b/],
  ['small', /\b(?:small|little|kleine[rsn]?|pequen[oa]|petite?)\b/],
];
// The same said the other way round, as the bot sometimes saves it: "kitchen, second", "bathroom, upstairs", "bedroom, kids",
// "bedroom, Mia's". Only when it is all there is after the comma, and never "oben" or "small": that is a spot in the room.
const TURNED = /^(?:the )?(?:second|2nd|third|3rd|other|upstairs|downstairs|zweite|dritte|andere|segund[oa]|tercer[oa]|otr[oa]|deuxieme|troisieme|autre|guests?|kids'?|children'?s?|\p{L}[\p{L}-]+'s)(?: one)?$/u;
const IN_HOUSE = new Set(['bedroom', 'bathroom', 'office', 'living', 'kitchen', 'hall']); // a second garden or car stays where the first is

/**
 * A room the house has to grow for, or null.
 * @param {string} place
 * @returns {{id: string, name: string, kind: string, owned: boolean} | null} `name` as the person wrote it; two ways to write one room give one id
 */
export function extraOf(place) {
  const [first, then = ''] = String(place ?? '').split(',').map((s) => s.trim());
  const turned = IN_HOUSE.has(baseOf(plain(first))) && TURNED.test(plain(then));
  const name = (turned ? `${then.replace(/^the | one$/gi, '')} ${first}` : first).replace(/^(?:the|der|die|das|den|dem|el|la|los|las|le|les)\s+|^l['’]/i, '');
  const said = plain(name);
  if (!said || said.split(/\s+/).length > 5) return null;
  const owner = OWNER.map((re) => said.match(re)?.[1]).find(Boolean);
  const kind = KINDS.find(([, re]) => re.test(said))?.[0] ?? null;
  if (owner && !kind) return { id: `x:${owner.replace(/s$/, '')} bedroom`, name, kind: 'bedroom', owned: true };
  const base = baseOf(said);
  const which = WHICH.filter(([, re]) => re.test(said)).map(([w]) => w);
  if (base && !(kind && base === 'bedroom') && kind !== 'dining' && kind !== 'gym' && kind !== 'laundry') {
    if (!IN_HOUSE.has(base) || FURNITURE.test(said.replace(/\b\d(?:nd|rd)?\b/g, ''))) return null; // "small desk" is no second office
    const of = [...which, ...(kind ? [kind] : []), ...(/^(\p{L}[\p{L}-]+)'s /u.exec(said)?.slice(1) ?? [])];
    return of.length ? { id: `x:${of.join(' ')} ${base}`, name, kind: base, owned: /^\p{L}[\p{L}-]+'s /u.test(said) } : null;
  }
  if (kind) return { id: `x:${[...which, kind].join(' ')}`, name, kind, owned: false };
  if (!base && ROOM_WORD.test(said) && /[ ]|room|raum|zimmer|^(?:library|studio|sauna|cinema|conservatory|bib)/.test(said) && !/^(?:room|zimmer|raum)$/.test(said)) return { id: `x:${said.replace(/[^\p{L}\p{N} ]/gu, '')}`, name, kind: 'room', owned: false };
  return null;
}

/** The id of the room: one of ROOMS, 'x:...' for one the house grows for, or 'elsewhere'. The first part of the place counts most ("garage, box from the kitchen" is in the garage). */
export function roomOf(place) {
  const extra = extraOf(place);
  if (extra) return extra.id;
  for (const part of plain(place).split(',')) {
    const base = baseOf(part);
    if (base) return base;
  }
  return ELSEWHERE.id;
}

/**
 * The rooms this home has besides the drawn ones (`name` for the sign on the wall, `said` as the person wrote it). The ones that are there already keep their spot, new ones come after them.
 * A room whose last thing was just carried out stays too (it is still a room, and the thing can come back): it only makes way
 * for a new one when there is no space left.
 * @param {{place: string}[]} items @param {{id: string}[]} [before] what this gave last time
 */
export function extraRooms(items, before = []) {
  const all = new Map();
  for (const { place } of items) {
    const room = extraOf(place);
    if (room && !all.has(room.id)) all.set(room.id, { ...room, said: room.name, name: room.name[0].toUpperCase() + room.name.slice(1) });
  }
  const known = new Set(before.map((r) => r.id));
  const fresh = [...all.values()].filter((r) => !known.has(r.id)).sort((a, b) => a.name.localeCompare(b.name));
  let spare = MAX_EXTRA - fresh.length - before.filter((r) => all.has(r.id)).length;
  return [...before.filter((r) => all.has(r.id) || spare-- > 0), ...fresh].slice(0, MAX_EXTRA);
}

export const roomName = (id) => (ROOMS.find((r) => r.id === id) ?? ELSEWHERE).name;

// Words that mean a room but name a piece of furniture in it: "fridge" is in the kitchen, yet a drill dropped on the kitchen
// is not in the fridge.
const FURNITURE = /drawer|cabinet|cupboard|shelf|shelv|schublade|cajon|tiroir|\u062F\u0631\u062C|\u062E\u0632\u0627\u0646\u0629|fridge|freezer|pantry|oven|sink|desk|closet|wardrobe|nightstand|sofa|couch|book|\btv\b|trunk|glove|rack|medicine|\bbed\b|toilet|jar|kuhl|vorrat|schreib|schrank|bett|regal|garderobe|koffer|nevera|despensa|cama|escritorio|guantera|maletero|frigo|bureau|\blit\b|coffre|\d/;

/**
 * The place a thing gets when its tag is dropped on a room: the word this home already uses for it ("Keller"), else our own.
 * @param {string} id @param {string[]} places the places of the home @param {{id: string, said: string}[]} [extra] the rooms it has grown by
 */
export function placeFor(id, places, extra = []) {
  const used = new Map();
  for (const place of places) {
    const first = String(place ?? '').split(',')[0].trim();
    if (!first || roomOf(first) !== id) continue;
    if (!id.startsWith('x:') && (FURNITURE.test(plain(first)) || first.split(/\s+/).length > 2)) continue;
    used.set(first, (used.get(first) ?? 0) + 1);
  }
  const best = [...used].sort((a, b) => b[1] - a[1])[0];
  if (best) return best[0];
  return extra.find((r) => r.id === id)?.said ?? roomName(id).toLowerCase(); // `said`: an extra room with nothing in it
}
