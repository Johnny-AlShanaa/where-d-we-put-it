// Reminders for things that are lent out (docs/ARCHITECTURE.md, "Reminders for lent things"). Two sides:
//  - `sendDueReminders` / `startReminders`: the timer in server.js. Every minute it sends what is due, to the
//    member's private chat, one message per member. A run with nothing due is one indexed query and no log line.
//  - `reminderCommand`: "remind me in 3 days", "no reminder", "remind me again", read in code in front of the model
//    (src/agent.js calls it). It returns the answer text, or null when the message is not one of those.
// The rows and the rules are in src/core/reminders.js, the words in src/core/remind-words.js, the texts in remind-copy.js.
//
// A reminder is checked again at the moment it is sent (the thing still exists, still lent, same date, the member is still
// in that home and has a chat, reminders are not off), else it is dropped without a word. It is taken in the database
// BEFORE it is sent, so two servers running side by side for a few seconds never send it twice. The message goes to
// the private chat only and is never written to the public turns feed; the log holds counts and a status code.
import { getMember } from './core/homes.js';
import {
  cancelLoan,
  claimReminder,
  dropReminder,
  dueReminders,
  LATE_MS,
  lentItems,
  MAX_LISTED,
  postponeReminder,
  recentLoan,
  releaseReminder,
  remindIn,
  RECENT_LEND_MS,
  remindersOff,
  scheduleSecond,
  setRemindersOff,
  setRemindersOn,
  stillLent,
  UNDO_LEND_MS,
} from './core/reminders.js';
import { namesTheSame, parseRemindIn, parseReminderSwitch } from './core/remind-words.js';
import { remindText } from './core/remind-copy.js';
import { resolveLang } from './lang.js';

export const REMINDERS_EVERY_MS = 60 * 1000;

// ---- the commands ----

/**
 * "remind me in 3 days", "in 2 hours", "in 10 minutes" (about the thing named, else the one lent in the last hour or asked about in the last 48), "no
 * reminder" (cancels the reminder of a lend from the last 10 minutes or of a reminder from the last 48 hours, else
 * switches this member's reminders off) and "remind me again". The answer is in the language the message was written in.
 * Not clear which thing is meant, nothing lent, or not one of these sentences: null, and the message goes on to the model.
 * @returns {string | null}
 */
export function reminderCommand(db, { home, member, text, now }) {
  const flip = parseReminderSwitch(text);
  if (flip?.switch === 'on') {
    setRemindersOn(db, member.id);
    return remindText('on', flip.lang);
  }
  if (flip?.switch === 'off') {
    const found = recentLoan(db, member.id, now, UNDO_LEND_MS);
    if (found) {
      cancelLoan(db, found.row);
      return remindText('cancelled', flip.lang, found.item.name);
    }
    setRemindersOff(db, member.id, now);
    return remindText('off', flip.lang);
  }

  const when = parseRemindIn(text);
  if (!when) return null;
  const item = when.about ? namedLoan(db, home.id, member.id, when.about, now) : (recentLoan(db, member.id, now, RECENT_LEND_MS)?.item ?? null);
  if (!item) return null;
  remindIn(db, { homeId: home.id, member, item, ms: when.ms, now });
  return remindText('scheduled', when.lang, item.name, when.ms);
}

/** The one lent thing whose name fits the words ("the drill"), or null when none or more than one does. */
function namedLoan(db, homeId, memberId, about, now) {
  const fits = lentItems(db, homeId, memberId, now).filter((item) => namesTheSame(about, item.name));
  return fits.length === 1 ? fits[0] : null;
}

// ---- sending ----

const retryable = (err) => err?.networkError === true || err?.status === 408 || err?.status === 429 || err?.status >= 500;
const statusOf = (err) => (err?.status ? `HTTP ${err.status}` : err?.networkError ? 'network' : err?.code || err?.name || 'Error');

/** One member's due reminders as the text to send (one thing, or a short list). */
function messageFor(member, entries, now) {
  const lang = resolveLang('', member);
  const things = entries.map(({ item }) => ({ who: item.held_by, name: item.name, ms: now - item.held_since })); // how long it has been lent
  return things.length === 1 ? remindText('one', lang, things[0].who, things[0].name, things[0].ms) : remindText('many', lang, things);
}

/**
 * Send what is due. `send(chatId, parts)` is the sender (server.js gives it the same one the replies use; it may throw an
 * error with `status` or `networkError`). Never throws.
 * @returns {Promise<{sent: number, dropped: number, moved: number, retry: number, failed: number}>} counts of reminders
 */
export async function sendDueReminders({ db, send, now = Date.now(), log = console.log }) {
  const t = typeof now === 'function' ? now() : now;
  const out = { sent: 0, dropped: 0, moved: 0, retry: 0, failed: 0 };
  const byMember = new Map(); // member id -> [{row, item}]
  for (const row of dueReminders(db, t)) {
    const member = getMember(db, row.member_id);
    const item = member && member.home_id === row.home_id && member.chat_id && !remindersOff(db, member.id) ? stillLent(db, row, t) : null;
    if (!item) {
      dropReminder(db, row.id); // returned, deleted, moved, undone, member gone or away, reminders off: nothing to say
      out.dropped++;
    } else if (t - row.due_at > LATE_MS) {
      postponeReminder(db, row, t); // missed by more than 2 hours: the same time of day, a later day
      out.moved++;
    } else {
      const list = byMember.get(row.member_id) ?? [];
      if (list.length < MAX_LISTED) list.push({ row, item });
      byMember.set(row.member_id, list);
    }
  }

  for (const [memberId, list] of byMember) {
    const mine = list.filter(({ row }) => claimReminder(db, row.id, t)); // one that another process took is theirs
    if (mine.length === 0) continue;
    const member = getMember(db, memberId);
    try {
      await send(member.chat_id, [{ type: 'text', value: messageFor(member, mine, t) }]);
    } catch (err) {
      if (err?.status === 403) {
        // The person opted out at Linq: nothing more goes to this chat.
        for (const { row } of mine) dropReminder(db, row.id);
        setRemindersOff(db, memberId, t);
        out.failed += mine.length;
      } else if (retryable(err)) {
        for (const { row } of mine) out[releaseReminder(db, row) ? 'retry' : 'failed']++;
      } else {
        for (const { row } of mine) dropReminder(db, row.id);
        out.failed += mine.length;
      }
      log(`[reminders] send failed: ${statusOf(err)}`);
      continue;
    }
    for (const { row } of mine) scheduleSecond(db, row, t);
    out.sent += mine.length;
  }
  if (out.sent + out.dropped + out.moved + out.retry + out.failed > 0) {
    log(`[reminders] sent ${out.sent}, dropped ${out.dropped}, moved ${out.moved}, will retry ${out.retry}, gave up ${out.failed}`);
  }
  return out;
}

/**
 * Send what is due now (not awaited) and every `everyMs` for as long as the process runs. The timer does not keep the
 * process alive. A run that is still going when the next one is due is not started twice. A failed run is one line with
 * an error code.
 * @returns {{stop: () => void, done: Promise<unknown>}} `done` ends when the first run has
 */
export function startReminders({ db, send, everyMs = REMINDERS_EVERY_MS, now = Date.now, log = console.log, setTimer = setInterval, clearTimer = clearInterval }) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await sendDueReminders({ db, send, now: now(), log });
    } catch (err) {
      log(`[reminders] run failed: ${err?.code || err?.name || 'Error'}`);
    } finally {
      running = false;
    }
  };
  const done = run();
  const timer = setTimer(run, everyMs);
  timer?.unref?.();
  return { stop: () => clearTimer(timer), done };
}
