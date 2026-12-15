// The name a person gives themselves ("call me Tom"). One rule for every way in: the model's set_my_name action
// (src/brain.js) and the owner's edit in the dashboard (src/home-api.js). Pure: no database, no network.

export const MAX_NAME_CHARS = 40;

/**
 * A usable display name, or null. The text is trimmed, set on one line (a line break inside is refused), stripped of
 * control and invisible characters and of quotes or a full stop around it, and must keep 1 to 40 characters with at
 * least one letter. A number is not a name: five digits or more (a phone number), an e-mail address, a link and
 * characters that would break a list line are refused.
 * @param {unknown} raw
 * @returns {string | null}
 */
export function cleanPersonName(raw) {
  if (typeof raw !== 'string') return null;
  const lines = raw.trim();
  if (/[\r\n\u0085\u2028\u2029]/.test(lines)) return null;
  const t = lines
    .normalize('NFC')
    .replace(/\p{Cf}/gu, '') // zero width marks, bidi controls
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^["'“”‘’«»\s]+|["'“”‘’«».,!;:\s]+$/gu, '');
  if (!t || [...t].length > MAX_NAME_CHARS) return null;
  if (!/\p{L}/u.test(t)) return null; // digits and signs only
  if ((t.match(/\p{N}/gu) ?? []).length >= 5) return null; // phone-like
  if (/@|:\/\/|www\./i.test(t) || /[<>|\\`]/.test(t)) return null;
  return t;
}
