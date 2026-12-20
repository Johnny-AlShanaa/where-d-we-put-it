// Redaction and hashing so no phone number, e-mail or raw sender id leaves the server.
import crypto from 'node:crypto';

const SALT = process.env.TURNS_SALT || crypto.randomBytes(16).toString('hex');

/** Short, stable pseudonym for a sender (used in the public turns log). */
export function pseudonym(sender) {
  if (!sender) return 'unknown';
  return 'u_' + crypto.createHmac('sha256', SALT).update(String(sender)).digest('hex').slice(0, 10);
}

/**
 * The most text redact() ever looks at, in UTF-16 units. The e-mail pattern below is quadratic in the length of a
 * run of letters (100,000 characters held the event loop for about 7 seconds), so the text is cut BEFORE it is
 * masked. A real message we mirror is a few hundred characters, and the model never sees more than 2000 of one.
 */
export const REDACT_MAX_INPUT = 2000;

const GRAPHEMES = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/**
 * `text` cut to at most `max` characters, the way a person counts them: an emoji (even a family of people), a letter
 * with its accent marks or an Arabic letter with its vowel signs is one character and is never split. When the cut
 * falls inside a word the text is cut at the last blank before it, as long as that keeps at least half of `max`
 * (a long address or one endless word is cut hard instead). "..." follows the cut.
 * @param {unknown} text
 * @param {number} max
 * @returns {string}
 */
export function shorten(text, max) {
  const t = String(text ?? '');
  if (t.length <= max) return t; // fewer units than the cap: never more characters than the cap
  const cells = Array.from(GRAPHEMES.segment(t), (s) => s.segment);
  if (cells.length <= max) return t;
  let end = max;
  if (!/^\s/.test(cells[max])) {
    for (let i = max - 1; i >= Math.floor(max / 2); i--) {
      if (/^\s+$/.test(cells[i])) {
        end = i;
        break;
      }
    }
  }
  return cells.slice(0, end).join('').trimEnd() + '...';
}

/** The first REDACT_MAX_INPUT units of a text: no half of a surrogate pair is left at the end, and no half of a word. */
function cutInput(s) {
  let end = REDACT_MAX_INPUT;
  const last = s.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--; // the first half of a pair: the second half was cut off
  const head = s.slice(0, end);
  // A word cut in two (the start of an e-mail or a number) is dropped, so a half token never shows when the rest is short.
  const blank = head.search(/\s\S{0,64}$/);
  return blank > 0 ? head.slice(0, blank) : head;
}

/**
 * Mask e-mails, phone numbers and long digit runs, and a message that is only a join code; cap the length.
 * The text is cut to REDACT_MAX_INPUT first, and the result is cut to `max` characters at a word boundary (see `shorten`).
 */
export function redact(text, max = 200) {
  if (!text) return '';
  let t = String(text);
  const tooLong = t.length > REDACT_MAX_INPUT;
  if (tooLong) t = cutInput(t);
  t = t
    .replace(/^\s*(join[\s:]+)?\d{4}\s*[.!]?\s*$/i, '$1[code]')
    .replace(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g, '[email]')
    .replace(/\+?\d[\d\s().-]{6,}\d/g, '[number]')
    .replace(/\b\d{5,}\b/g, '[number]');
  t = shorten(t, max);
  if (tooLong && !t.endsWith('...')) t += '...'; // something was cut off, even when what is left is short
  return t;
}

const SAFE_WORD = /^[A-Za-z0-9_.-]{1,40}$/;

/**
 * A failure as its kind only: the error class and a short code (`Error ERR_SQLITE_ERROR`, `HTTP 500`), never its message,
 * which can quote a name, a place, a number or a piece of what somebody wrote. Anything that does not look like a plain
 * word is shown as `other`. This is what the log may say about a failure of the handling of a message.
 */
export function errorKind(err) {
  if (err?.status) return `HTTP ${Number(err.status) || 'error'}`;
  const word = (value) => (SAFE_WORD.test(String(value ?? '')) ? String(value) : 'other');
  return `${word(err?.name || 'Error')} ${err?.code ? word(err.code) : 'none'}`;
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
