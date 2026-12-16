// A thing that is lent out (or taken along) before it was ever saved: "I lent my drill to Sam" when no drill is saved yet.
// The model saves it with an add_items at a place written "held by: Sam" (the hint in src/brain.js asks for exactly
// that, whatever the language of the message), and the brain turns the place into a holder. So the place column never
// holds "with Sam": the thing is saved with NO home place yet (an empty place, shown as "No place given" in the list and
// the dashboard and as "no home place yet" to the model) and who has it since now. A home place can follow the person
// ("held by: Sam, basement"), and a later answer ("in the basement") gives the thing its place and keeps the holder.

const MARK = /^held by\s*[:：]\s*(.*)$/isu;
// "held by: me" is the member themself: "I have it", "I took it on a trip", also the way a few other languages say it
const ME = /^(?:me|myself|i|we|us|mir|mich|moi|yo|conmigo|معي|أنا|انا)$/iu;

/**
 * "held by: Sam" or "held by: Sam, basement" (the home place after the first comma, the Arabic one too).
 * @returns {{holder: string | null, byMe: boolean, place: string} | null} null when the place is an ordinary place;
 *   `holder` is null for the member and for a mark that names nobody (then `byMe` is false: the caller refuses it)
 */
export function parseLoanPlace(place) {
  const m = MARK.exec(String(place ?? '').trim());
  if (!m) return null;
  const cut = m[1].search(/[,،]/);
  const clean = (s) => s.replace(/\s+/g, ' ').trim();
  const who = clean(cut < 0 ? m[1] : m[1].slice(0, cut));
  const home = cut < 0 ? '' : clean(m[1].slice(cut + 1));
  const byMe = ME.test(who);
  return { holder: byMe || !who ? null : who, byMe, place: home };
}
