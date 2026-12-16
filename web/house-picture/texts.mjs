// The few words of the house picture, in the five languages the bot answers in. Names of things and of rooms a home
// added itself are never translated: they are shown as the people of the home wrote them.
export const LANGS = ['en', 'ar', 'de', 'es', 'fr'];
const LOCALES = { en: 'en-GB', de: 'de-DE', es: 'es-ES', fr: 'fr-FR', ar: 'ar-u-nu-latn' };

/** One of LANGS; anything else is English. */
export const safeLang = (lang) => (LANGS.includes(lang) ? lang : 'en');
export const isRtl = (lang) => safeLang(lang) === 'ar';

// The signs of the rooms the drawn house always has (web/map/House.jsx draws them, web/map/rooms.mjs fills them).
const ROOMS = {
  en: { attic: 'Attic', bedroom: 'Bedroom', bathroom: 'Bathroom', office: 'Office', living: 'Living room', kitchen: 'Kitchen', hall: 'Hall', basement: 'Basement', garage: 'Garage', car: 'Car', garden: 'Garden', elsewhere: 'Elsewhere', door: 'Lent out' },
  ar: { attic: 'العلّية', bedroom: 'غرفة النوم', bathroom: 'الحمّام', office: 'المكتب', living: 'غرفة الجلوس', kitchen: 'المطبخ', hall: 'المدخل', basement: 'القبو', garage: 'المرآب', car: 'السيارة', garden: 'الحديقة', elsewhere: 'مكان آخر', door: 'مُعار' },
  de: { attic: 'Dachboden', bedroom: 'Schlafzimmer', bathroom: 'Bad', office: 'Büro', living: 'Wohnzimmer', kitchen: 'Küche', hall: 'Flur', basement: 'Keller', garage: 'Garage', car: 'Auto', garden: 'Garten', elsewhere: 'Woanders', door: 'Verliehen' },
  es: { attic: 'Desván', bedroom: 'Dormitorio', bathroom: 'Baño', office: 'Despacho', living: 'Salón', kitchen: 'Cocina', hall: 'Entrada', basement: 'Sótano', garage: 'Garaje', car: 'Coche', garden: 'Jardín', elsewhere: 'En otro lugar', door: 'Prestado' },
  fr: { attic: 'Grenier', bedroom: 'Chambre', bathroom: 'Salle de bain', office: 'Bureau', living: 'Salon', kitchen: 'Cuisine', hall: 'Entrée', basement: 'Cave', garage: 'Garage', car: 'Voiture', garden: 'Jardin', elsewhere: 'Ailleurs', door: 'Prêté' },
};

const COPY = {
  // the title of a home that has no name
  home: { en: 'Our home', ar: 'بيتنا', de: 'Unser Zuhause', es: 'Nuestro hogar', fr: 'Notre maison' },
  things: {
    en: (n) => `${n} ${n === 1 ? 'thing' : 'things'} saved`,
    ar: (n) => `${n} من الأغراض المحفوظة`,
    de: (n) => `${n} ${n === 1 ? 'Eintrag' : 'Einträge'} gespeichert`,
    es: (n) => `${n} ${n === 1 ? 'objeto guardado' : 'objetos guardados'}`,
    fr: (n) => `${n} ${n === 1 ? 'objet enregistré' : 'objets enregistrés'}`,
  },
  // how many there are, next to the name; a thing that has run out says so in words
  count: { en: 'none left', ar: 'نفد', de: 'leer', es: 'agotado', fr: 'fini' },
  // under the name of a thing somebody has
  with: { en: (who) => `with ${who}`, ar: (who) => `عند ${who}`, de: (who) => `bei ${who}`, es: (who) => `con ${who}`, fr: (who) => `chez ${who}` },
  // what a room has no space to show
  more: { en: (n) => `+${n} more`, ar: (n) => `+${n} أخرى`, de: (n) => `+${n} weitere`, es: (n) => `+${n} más`, fr: (n) => `+${n} autres` },
  // only on a picture the server made: it is true there, and nowhere else
  drawn: {
    en: 'Drawn by Chrome in a Luxor sandbox',
    ar: 'رسمها Chrome داخل بيئة Luxor معزولة',
    de: 'Von Chrome in einer Luxor-Sandbox gezeichnet',
    es: 'Dibujado por Chrome en un sandbox de Luxor',
    fr: 'Dessiné par Chrome dans un bac à sable Luxor',
  },
  // the page opened by hand, with the home that is built into it
  sample: { en: 'Sample home', ar: 'بيت تجريبي', de: 'Beispiel-Zuhause', es: 'Hogar de ejemplo', fr: "Maison d'exemple" },
};

/** "16 December 2026" for "2026-12-16", in the reader's language. '' for anything that is no real day: no date is better than a wrong one. */
export function longDate(day, lang) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(typeof day === 'string' ? day : '');
  if (!m) return '';
  const at = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (at.getUTCFullYear() !== +m[1] || at.getUTCMonth() !== +m[2] - 1 || at.getUTCDate() !== +m[3]) return '';
  try {
    return new Intl.DateTimeFormat(LOCALES[safeLang(lang)], { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(at);
  } catch {
    return day;
  }
}

/**
 * Every word the picture needs, for one language.
 * @param {string} lang
 * @returns {{lang: string, rtl: boolean, rooms: Record<string, string>, home: string, drawn: string, sample: string,
 *   things: (n: number) => string, count: (n: number) => string, with: (who: string) => string, more: (n: number) => string, date: (day: string) => string}}
 */
export function texts(lang) {
  const l = safeLang(lang);
  return {
    lang: l,
    rtl: isRtl(l),
    rooms: ROOMS[l],
    home: COPY.home[l],
    drawn: COPY.drawn[l],
    sample: COPY.sample[l],
    things: COPY.things[l],
    count: (n) => (n === 0 ? COPY.count[l] : `×${n}`),
    with: COPY.with[l],
    more: COPY.more[l],
    date: (day) => longDate(day, l),
  };
}
