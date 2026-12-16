// A secret thing (a present for Mia that Mia cannot see): what the page says about it. Pure, so it is tested without a browser.
// The server only sends the field to people who may see the thing: {from: ["Mia"], until: "2026-12-25" | null, mine: boolean}.
// from: who cannot see it ([] is everybody else in the home). until: the last secret day, so it opens the day after.
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** What the page keeps of a thing's `secret`: null when it is none, else exactly {from, until, mine}. */
export function readSecret(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const from = Array.isArray(raw.from) ? raw.from.filter((n) => typeof n === 'string' && n.trim()).map((n) => n.trim()) : [];
  return { from, until: typeof raw.until === 'string' ? raw.until : null, mine: raw.mine === true };
}

/** "December 26" for the day after "2026-12-25". The arithmetic is on the date alone, in UTC, so no time zone can move it. null: not a real day. */
export function dayAfter(until) {
  const m = DAY.exec(until ?? '');
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const probe = new Date(0);
  probe.setUTCFullYear(y, mo - 1, d);
  if (probe.getUTCFullYear() !== y || probe.getUTCMonth() !== mo - 1 || probe.getUTCDate() !== d) return null; // 2026-02-30 is no day
  probe.setUTCDate(d + 1);
  return `${MONTHS[probe.getUTCMonth()]} ${probe.getUTCDate()}`;
}

const names = (list) => (list.length < 3 ? list.join(' and ') : `${list.slice(0, -1).join(', ')} and ${list[list.length - 1]}`);

/** The one calm line about a secret thing, or '' when it is none. */
export function secretLine(raw) {
  const secret = readSecret(raw);
  if (!secret) return '';
  const who = secret.from.length ? `${names(secret.from)} can't see this` : 'Only you can see this';
  if (secret.until === null) return `${who} until ${secret.mine ? 'you say so' : 'it is told'}.`;
  const open = dayAfter(secret.until);
  if (open) return `${who} before ${open}.`;
  return secret.from.length ? `${who} yet.` : 'Only you can see this for now.'; // a date that is no day: never invent one
}
