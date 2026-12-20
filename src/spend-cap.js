// A daily cap on the turns that reach the model, so a stranger (or a loop) cannot spend the API credit by texting.
// Two kinds of turn are counted apart, because a photo costs far more than a sentence: text turns and photo turns
// (a message with at least one picture). Each has a cap per sender and a cap for the whole app, per UTC day.
//
// Everything is in memory (like the other limiters in this app) and lost at a restart, which only ever gives a day's
// allowance again. A sender is counted by the keyed sender hash the app already uses, never by the number itself.
// The numbers of the operator (ADMIN_NUMBERS) and of the demo phone (MIRROR_NUMBERS) are exempt from the per sender cap
// (`isExempt`), but their turns still count for the whole app.
//
// Only a turn that really goes on to the model is counted (the commands that need no model never ask: HELP, the dashboard
// link, undo, JOIN, a yes or no, reminders, the moving day words, "show me the house", "thanks"). A turn that is turned
// away is not counted. The first turn turned away for a reason, for one sender, in one day is answered with one line;
// every later one that day is dropped without a reply and without a model call.

/** The defaults, per UTC day. Photos are the expensive turns, so their caps are far lower. */
export const DEFAULT_SPEND_LIMITS = Object.freeze({ textPerSender: 150, photoPerSender: 40, textPerDay: 2500, photoPerDay: 600 });

/** A cap from an env value: a whole number of 1 or more, else the fallback. (There is no 0: it would switch the bot off by accident.) */
export function parseCap(value, fallback) {
  const text = String(value ?? '').trim();
  return /^\d{1,7}$/.test(text) && Number(text) >= 1 ? Number(text) : fallback;
}

/**
 * The four caps from the environment. An empty value gives the default; a value that is not a number of 1 or more also
 * gives the default and `warn` is called once with a line that has no values.
 */
export function limitsFromEnv(env = process.env, warn = console.warn) {
  const names = {
    textPerSender: 'MODEL_TEXT_PER_SENDER_DAILY',
    photoPerSender: 'MODEL_PHOTO_PER_SENDER_DAILY',
    textPerDay: 'MODEL_TEXT_DAILY_CAP',
    photoPerDay: 'MODEL_PHOTO_DAILY_CAP',
  };
  const limits = {};
  const bad = [];
  for (const [key, name] of Object.entries(names)) {
    const value = parseCap(env[name], null);
    limits[key] = value ?? DEFAULT_SPEND_LIMITS[key];
    if (value === null && String(env[name] ?? '').trim() !== '') bad.push(name);
  }
  if (bad.length > 0) warn(`[config] ${bad.join(', ')}: not a whole number of 1 or more, the default is used`);
  return limits;
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const MAX_SENDERS_KEPT = 5_000;

/**
 * @param {{limits?: {textPerSender: number, photoPerSender: number, textPerDay: number, photoPerDay: number},
 *          isExempt?: (sender: string) => boolean, now?: () => number}} [opts]
 *   limits default to the environment (see limitsFromEnv). `isExempt(sender)` gets the raw handle of the sender and says
 *   whether the per sender cap does not apply to them.
 * @returns {{check: (turn: {sender?: string, senderHash: string, kind: 'text' | 'photo', now?: number}) =>
 *   {ok: true} | {ok: false, scope: 'sender' | 'app', tell: boolean}}, limits: object}}
 *   `tell` is true only the first time that sender is turned away for that scope on that UTC day.
 */
export function createSpendCap({ limits = limitsFromEnv(), isExempt = () => false, now = Date.now } = {}) {
  const app = { day: utcDay(now()), text: 0, photo: 0 };
  /** sender hash -> what that sender used on `day` and what they were already told */
  const senders = new Map();
  const perSender = { text: limits.textPerSender, photo: limits.photoPerSender };
  const perDay = { text: limits.textPerDay, photo: limits.photoPerDay };

  return {
    limits,
    check({ sender, senderHash, kind, now: at }) {
      if (kind !== 'text' && kind !== 'photo') throw new TypeError('kind must be "text" or "photo"');
      const t = Number.isFinite(at) ? at : now();
      const today = utcDay(t);
      if (today !== app.day) {
        app.day = today;
        app.text = 0;
        app.photo = 0;
      }
      const key = String(senderHash || 'unknown').slice(0, 80);
      let entry = senders.get(key);
      if (!entry || entry.day !== today) {
        entry = { day: today, text: 0, photo: 0, told: { sender: false, app: false } };
        senders.set(key, entry);
        if (senders.size > MAX_SENDERS_KEPT) for (const [k, v] of senders) if (v.day !== today) senders.delete(k);
      }

      const turnAway = (scope) => {
        const tell = !entry.told[scope];
        entry.told[scope] = true;
        return { ok: false, scope, tell };
      };
      if (entry[kind] >= perSender[kind] && !isExempt(sender)) return turnAway('sender');
      if (app[kind] >= perDay[kind]) return turnAway('app');
      entry[kind]++;
      app[kind]++;
      return { ok: true };
    },
  };
}
