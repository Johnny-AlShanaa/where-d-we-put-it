// Which room of the drawn house a place belongs to. Places are free text ("kitchen, jar on the fridge", "Keller, Regal 2"),
// so this looks for room words in the languages people use; what it does not know hangs in "Elsewhere", never in a wrong room.
export const ROOMS = [
  { id: 'attic', name: 'Attic', words: ['attic', 'loft', 'dachboden', 'speicher', 'desvan', 'altillo', 'grenier', 'combles'] },
  { id: 'bedroom', name: 'Bedroom', words: ['bedroom', 'nursery', 'nightstand', 'wardrobe', 'schlafzimmer', 'kinderzimmer', 'kleiderschrank', 'dormitorio', 'habitacion', 'chambre'], exact: ['bed', 'bett', 'cama', 'lit'] },
  { id: 'bathroom', name: 'Bathroom', words: ['bathroom', 'badezimmer', 'toilet', 'medicine', 'washroom', 'bano', 'aseo', 'salle de bain'], exact: ['bad', 'wc', 'bath'] },
  { id: 'office', name: 'Office', words: ['office', 'desk', 'study', 'buro', 'arbeitszimmer', 'schreibtisch', 'oficina', 'despacho', 'escritorio', 'bureau'] },
  { id: 'living', name: 'Living room', words: ['living', 'lounge', 'sofa', 'couch', 'bookshelf', 'bookcase', 'wohnzimmer', 'salon', 'sejour'], exact: ['tv'] },
  { id: 'kitchen', name: 'Kitchen', words: ['kitchen', 'fridge', 'freezer', 'pantry', 'kuche', 'kuhlschrank', 'vorratskammer', 'cocina', 'nevera', 'despensa', 'cuisine', 'frigo'], exact: ['oven', 'sink'] },
  { id: 'hall', name: 'Hall', words: ['hall', 'entrance', 'entry', 'corridor', 'closet', 'coat rack', 'flur', 'diele', 'garderobe', 'pasillo', 'entrada', 'recibidor', 'couloir', 'entree'] },
  { id: 'basement', name: 'Basement', words: ['basement', 'cellar', 'laundry', 'keller', 'waschkuche', 'sotano', 'bodega', 'sous-sol'], exact: ['cave'] },
  { id: 'garage', name: 'Garage', words: ['garage', 'garaje', 'workshop', 'werkstatt'] },
  { id: 'car', name: 'Car', words: ['glove box', 'glove compartment', 'kofferraum', 'handschuhfach', 'maletero', 'guantera', 'voiture', 'coffre'], exact: ['car', 'van', 'truck', 'trunk', 'auto', 'wagen', 'coche', 'carro'] },
  { id: 'garden', name: 'Garden', words: ['garden', 'backyard', 'greenhouse', 'balcony', 'terrace', 'patio', 'garten', 'schuppen', 'balkon', 'terrasse', 'jardin', 'balcon', 'cobertizo', 'remise'], exact: ['shed', 'yard'] },
];
export const ELSEWHERE = { id: 'elsewhere', name: 'Elsewhere' };

const plain = (s) => String(s ?? '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ß/g, 'ss');
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// `words` may begin a longer one ("kitchens", "Kuchenschrank"); `exact` are short and must stand alone ("car", not "cardboard").
const PATTERNS = ROOMS.map(({ id, words, exact = [] }) => ({
  id,
  re: new RegExp(`\\b(?:(?:${words.map(escape).join('|')})|(?:${exact.map(escape).join('|') || '(?!)'})\\b)`),
}));

/** The id of the room. The first part of the place counts most ("garage, box from the kitchen" is in the garage). */
export function roomOf(place) {
  for (const part of plain(place).split(',')) {
    let best = null;
    for (const { id, re } of PATTERNS) {
      const at = part.search(re);
      if (at >= 0 && (!best || at < best.at)) best = { id, at };
    }
    if (best) return best.id;
  }
  return ELSEWHERE.id;
}

export const roomName = (id) => (ROOMS.find((r) => r.id === id) ?? ELSEWHERE).name;

// Words that mean a room but name a piece of furniture in it: "fridge" is in the kitchen, yet a drill dropped on the kitchen
// is not in the fridge.
const FURNITURE = /fridge|freezer|pantry|oven|sink|desk|closet|wardrobe|nightstand|sofa|couch|book|\btv\b|trunk|glove|rack|medicine|\bbed\b|toilet|jar|kuhl|vorrat|schreib|schrank|bett|regal|garderobe|koffer|nevera|despensa|cama|escritorio|guantera|maletero|frigo|bureau|\blit\b|coffre|\d/;

/**
 * The place a thing gets when its tag is dropped on a room: the word this home already uses for it ("Keller"), else our own.
 * @param {string} id @param {string[]} places the places of the home
 */
export function placeFor(id, places) {
  const used = new Map();
  for (const place of places) {
    const first = String(place ?? '').split(',')[0].trim();
    if (!first || roomOf(first) !== id || FURNITURE.test(plain(first)) || first.split(/\s+/).length > 2) continue;
    used.set(first, (used.get(first) ?? 0) + 1);
  }
  const best = [...used].sort((a, b) => b[1] - a[1])[0];
  return best ? best[0] : roomName(id).toLowerCase();
}
