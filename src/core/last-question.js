// The last question the bot asked somebody, so that a short answer makes sense: "move the charger to the office",
// "Which one, the phone charger or the laptop charger?", "the laptop one". Without it the last message means nothing.
// Questions with a state of their own (a photo without a place, "erase everything?", a join code) are rows in the
// database; this one is only a few words for the next message, so it lives in memory: never on the disk, gone with the
// next message, after 10 minutes, or when the server starts again (then the bot simply asks once more).
export const QUESTION_TTL_MS = 10 * 60 * 1000;
const MAX_SAID = 400;
const MAX_ASKED = 400;
const MAX_OPEN = 5000; // people with an open question at the same time; the oldest goes first

const open = new Map(); // member id -> { said, asked, at }

/** True when a reply asks something, in any of the scripts the bot answers in. */
export const asksSomething = (value) => /[?\u061F]/.test(String(value ?? ''));

/**
 * Keep what the member wrote and what the bot asked back. `before`: the question this message was already an answer to,
 * so a second question still knows what it was about in the first place.
 */
export function rememberQuestion(memberId, { said, asked, before = null }, now = Date.now()) {
  open.delete(memberId);
  if (open.size >= MAX_OPEN) open.delete(open.keys().next().value);
  open.set(memberId, { said: [before?.said, said].filter(Boolean).join(' / ').slice(-MAX_SAID), asked: String(asked).slice(0, MAX_ASKED), at: now });
}

/** The open question of this member, or null. Asking for it ends it: it counts for one message only. */
export function takeQuestion(memberId, now = Date.now()) {
  const q = open.get(memberId);
  open.delete(memberId);
  return q && now - q.at <= QUESTION_TTL_MS ? { said: q.said, asked: q.asked } : null;
}
