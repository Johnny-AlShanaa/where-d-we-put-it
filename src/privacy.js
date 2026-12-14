// Redaction and hashing so no phone number, e-mail or raw sender id leaves the server.
import crypto from 'node:crypto';

const SALT = process.env.TURNS_SALT || crypto.randomBytes(16).toString('hex');

/** Short, stable pseudonym for a sender (used in the public turns log). */
export function pseudonym(sender) {
  if (!sender) return 'unknown';
  return 'u_' + crypto.createHmac('sha256', SALT).update(String(sender)).digest('hex').slice(0, 10);
}

/** Mask e-mails, phone numbers and long digit runs, and a message that is only a join code; cap the length. */
export function redact(text, max = 200) {
  if (!text) return '';
  let t = String(text)
    .replace(/^\s*(join[\s:]+)?\d{4}\s*[.!]?\s*$/i, '$1[code]')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]')
    .replace(/\+?\d[\d\s().-]{6,}\d/g, '[number]')
    .replace(/\b\d{5,}\b/g, '[number]');
  if (t.length > max) t = t.slice(0, max) + '...';
  return t;
}

// A script name for \p{Script=...}: letters, with single underscores between words (Old_Italic).
const SCRIPT_NAME = /^[A-Za-z]+(?:_[A-Za-z]+)*$/;

/** The \p{Script=...} source for one script name, or null when it is not a safe, real Unicode script name. */
function scriptPattern(name) {
  if (name.length > 30 || !SCRIPT_NAME.test(name)) return null;
  const titled = name.split('_').map((w) => w[0].toUpperCase() + w.slice(1).toLowerCase()).join('_');
  for (const candidate of new Set([name, titled])) {
    const source = `\\p{Script=${candidate}}`;
    try {
      new RegExp(source, 'u');
      return source;
    } catch {
      // not a Unicode script name; try the next spelling
    }
  }
  return null;
}

/**
 * A check for "is this text written in one of these Unicode scripts". `list` is a comma separated
 * string such as "Hebrew" or "Cyrillic,Hebrew" (an array of names also works). Names are validated
 * (letters only) and compiled once into one regex. Empty or missing means nothing matches. A name
 * that is not a script is ignored, and `warn` is called once with a line that has no names or text.
 * @returns {(text: unknown) => boolean} false for empty and non-text input
 */
export function hiddenScriptMatcher(list, warn = console.warn) {
  const names = (Array.isArray(list) ? list : String(list ?? '').split(',')).map((n) => String(n).trim()).filter(Boolean);
  const patterns = names.map(scriptPattern);
  const ignored = patterns.filter((p) => p === null).length;
  if (ignored > 0) warn(`[config] MIRROR_HIDDEN_SCRIPTS: ${ignored} name(s) ignored, not Unicode script names`);
  const valid = patterns.filter((p) => p !== null);
  if (valid.length === 0) return () => false;
  const re = new RegExp(valid.join('|'), 'u');
  return (text) => typeof text === 'string' && text !== '' && re.test(text);
}
