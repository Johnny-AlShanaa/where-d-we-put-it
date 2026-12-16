// Reminders for things that are lent out: the storage and the rules (src/reminders.js sends them, src/agent.js sets them).
//
// `reminders`: one row is one question to one member about one loan (an item and the `held_since` it was lent at).
// It holds ids and times only, no text and no contact, so there is nothing to seal: the chat to write to is read from
// `members` at the moment of sending. A row is only a wish. Before it is sent it is checked again (stillLent), so
// returning, deleting, undoing or moving a thing needs no code of its own here: the row finds out and goes quietly.
//
// No time zones: nobody told us where they live. A reminder is due exactly N x 24 hours after the message that set
// it, the time of day the person was texting ("in 2 hours" and "in 10 minutes" are plain durations: `due_at` is a time). A moment that was missed by more than LATE_MS (the server was down)
// waits for the same time of day on a later day (nextSlot).
//
// `reminders_off`: members who said "no reminder" (or whose Linq opt-out we met). One row each, ids and a time.
import { transaction } from '../store.js';
import { getItem } from './items.js';
import { memberName } from './homes.js';
import { canSee, lazyMembers } from './secret.js';

export const DAY_MS = 24 * 60 * 60 * 1000;
export const FIRST_AFTER_DAYS = 14; // a lend gets its first reminder this long after it was said
export const FIRST_AFTER_MS = FIRST_AFTER_DAYS * DAY_MS;
export const SECOND_AFTER_DAYS = 14; // and one more this long after the first, then never again for that loan (also for a reminder that was set in minutes or hours)
export const LATE_MS = 2 * 60 * 60 * 1000; // a reminder this long past its time is moved to the next day, same time
export const MAX_TRIES = 2; // a send that failed in a way that can pass is tried once more, then given up
export const MAX_LISTED = 5; // things in one message
export const OPEN_MS = 48 * 60 * 60 * 1000; // after a reminder: "yes it's back" and "no reminder" still mean it
export const UNDO_LEND_MS = 10 * 60 * 1000; // "no reminder" within this long after a lend cancels that reminder
export const RECENT_LEND_MS = 60 * 60 * 1000; // "remind me in 3 days" with no thing named means the one lent in this last hour

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim().toLowerCase();

// ---- switching off ----

export const remindersOff = (db, memberId) => Boolean(db.prepare('SELECT 1 FROM reminders_off WHERE member_id = ?').get(memberId));

export function setRemindersOff(db, memberId, now = Date.now()) {
  db.prepare('INSERT OR REPLACE INTO reminders_off (member_id, at) VALUES (?, ?)').run(memberId, now);
}

export function setRemindersOn(db, memberId) {
  db.prepare('DELETE FROM reminders_off WHERE member_id = ?').run(memberId);
}

// ---- rows ----

function insertRow(db, { homeId, itemId, memberId, heldSince, dueAt, setAt, kind = 1 }) {
  db.prepare('INSERT INTO reminders (home_id, item_id, member_id, held_since, due_at, set_at, kind) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    homeId,
    itemId,
    memberId,
    heldSince,
    dueAt,
    setAt,
    kind,
  );
}

/**
 * The thing a row is about, when it is still lent out to the person it was lent to at that time (else null). The row is
 * the member's own: a thing that has become a secret from that member is not theirs to be reminded of (null too).
 */
export function stillLent(db, row, now = Date.now()) {
  const item = getItem(db, row.home_id, row.item_id, row.member_id, now);
  return item && item.held_by && item.held_since === row.held_since ? item : null;
}

/** Every unsent reminder of this loan for this member goes (a new time replaces the old one; "no reminder" ends it). */
function clearLoan(db, row, { sentToo = false } = {}) {
  db.prepare(`DELETE FROM reminders WHERE member_id = ? AND item_id = ? AND held_since = ?${sentToo ? '' : ' AND sent_at IS NULL'}`).run(
    row.member_id,
    row.item_id,
    row.held_since,
  );
}

/**
 * A thing was lent in this message (`set_holder` with somebody else as the holder, dated `now`): the first reminder is set
 * for 14 days later, for the member who said it. Not for "I have it" (by_me), not when the holder is the member's own
 * name, not for a thing that already was lent before (its date is older than `now`: loans from before this feature
 * and "Sam has it" said twice get nothing), and not for a member who switched reminders off. `itemIds`: things that were saved
 * as lent in this message (an add_items with a holder, src/core/loan.js), which have no set_holder of their own.
 * @returns {number} how many reminders were set
 */
export function scheduleLoans(db, { homeId, member, actions, itemIds = [], now }) {
  if (remindersOff(db, member.id)) return 0;
  const me = norm(memberName(db, member));
  const ids = new Set(
    (Array.isArray(actions) ? actions : [])
      .filter((a) => a?.type === 'set_holder' && !a.by_me && typeof a.holder === 'string' && a.holder.trim())
      .map((a) => a.item_id)
      .concat(itemIds),
  );
  let set = 0;
  for (const id of ids) {
    const item = getItem(db, homeId, id, member.id, now);
    if (!item?.held_by || item.held_since !== now || norm(item.held_by) === me) continue;
    transaction(db, () => {
      const row = { member_id: member.id, item_id: item.id, held_since: now };
      clearLoan(db, row);
      insertRow(db, { homeId, itemId: item.id, memberId: member.id, heldSince: now, dueAt: now + FIRST_AFTER_MS, setAt: now });
    });
    set++;
  }
  return set;
}

/**
 * The loan a short message is about when the member did not name one: of the member's own reminders, the one set in the
 * last `freshMs` (a lend, or "remind me in 3 days"), or sent in the last 48 hours, whichever is the latest, and only
 * while the thing is still lent. The second reminder that was made by itself is not "a lend".
 * @returns {{row: object, item: object} | null}
 */
export function recentLoan(db, memberId, now, freshMs) {
  const rows = db
    .prepare('SELECT * FROM reminders WHERE member_id = ? ORDER BY id DESC')
    .all(memberId)
    .filter((r) => (r.sent_at ? now - r.sent_at <= OPEN_MS : r.kind === 1 && now - r.set_at <= freshMs));
  rows.sort((a, b) => (b.sent_at ?? b.set_at) - (a.sent_at ?? a.set_at) || b.id - a.id);
  for (const row of rows) {
    const item = stillLent(db, row, now);
    if (item) return { row, item };
  }
  return null;
}

/** The things somebody has right now in this home (live, with a holder) that this viewer may see. */
export function lentItems(db, homeId, viewer, now = Date.now()) {
  if (viewer === undefined) throw new TypeError('a viewer is required: a member id, null (group chat) or SYSTEM');
  const members = lazyMembers(db, homeId);
  return db
    .prepare('SELECT * FROM items WHERE home_id = ? AND deleted_at IS NULL AND held_by IS NOT NULL ORDER BY rowid')
    .all(homeId)
    .filter((r) => canSee(members, r, viewer, now))
    .map((r) => ({ id: r.id, name: r.name, held_by: r.held_by, held_since: r.held_since }));
}

/** "Remind me in `ms` milliseconds" (1 minute to 183 days) about a thing: the new time replaces any waiting one, counted from `now`. Reminders go back on. */
export function remindIn(db, { homeId, member, item, ms, now }) {
  transaction(db, () => {
    setRemindersOn(db, member.id);
    clearLoan(db, { member_id: member.id, item_id: item.id, held_since: item.held_since });
    insertRow(db, { homeId, itemId: item.id, memberId: member.id, heldSince: item.held_since, dueAt: now + ms, setAt: now });
  });
}

/** "No reminder" for the loan of this row: nothing waits for it any more, and no second one is made. */
export function cancelLoan(db, row) {
  clearLoan(db, row, { sentToo: true });
}

// ---- sending (src/reminders.js) ----

/** Reminders that are due and not sent, oldest first. */
export function dueReminders(db, now) {
  return db
    .prepare('SELECT * FROM reminders WHERE sent_at IS NULL AND due_at <= ? ORDER BY due_at, id')
    .all(now)
    .map((r) => ({ ...r }));
}

/**
 * Take a reminder before sending it: only the one process whose update changes the row may send it, so two servers at
 * the same time (a deploy) never send it twice. A reminder that is taken counts as sent from now on.
 * @returns {boolean} true when this caller got it
 */
export function claimReminder(db, id, now) {
  return db.prepare('UPDATE reminders SET sent_at = ?, tries = tries + 1 WHERE id = ? AND sent_at IS NULL').run(now, id).changes === 1;
}

/**
 * The send failed in a way that can pass: the row waits for the next run, or is given up after MAX_TRIES (`row` is as it
 * was read before it was taken, so its tries are one less than now).
 * @returns {boolean} true when it will be tried again
 */
export function releaseReminder(db, row) {
  if (row.tries + 1 >= MAX_TRIES) {
    dropReminder(db, row.id);
    return false;
  }
  db.prepare('UPDATE reminders SET sent_at = NULL WHERE id = ?').run(row.id);
  return true;
}

export const dropReminder = (db, id) => db.prepare('DELETE FROM reminders WHERE id = ?').run(id);

/** The next time of day this reminder fits that is not in the past: its time plus whole days. */
export const nextSlot = (dueAt, now) => dueAt + Math.ceil((now - dueAt) / DAY_MS) * DAY_MS;

export function postponeReminder(db, row, now) {
  db.prepare('UPDATE reminders SET due_at = ? WHERE id = ? AND sent_at IS NULL').run(nextSlot(row.due_at, now), row.id);
}

/** A first reminder went out: one more is due 14 days after it (same time of day). A second one is the last. */
export function scheduleSecond(db, row, now) {
  if (row.kind !== 1) return;
  insertRow(db, {
    homeId: row.home_id,
    itemId: row.item_id,
    memberId: row.member_id,
    heldSince: row.held_since,
    dueAt: row.due_at + SECOND_AFTER_DAYS * DAY_MS,
    setAt: now,
    kind: 2,
  });
}

/**
 * What the model should know after a reminder went out: the things it asked about (sent in the last 48 hours and still
 * lent), in the same shape as the last question the bot asked (src/core/last-question.js), so "yes" and "it's back"
 * mean something hours later. English, because only the model reads it. Null when nothing is open.
 * @returns {{said: string, asked: string} | null}
 */
export function openReminderQuestion(db, memberId, now) {
  const rows = db
    .prepare('SELECT * FROM reminders WHERE member_id = ? AND sent_at IS NOT NULL ORDER BY sent_at DESC, id DESC')
    .all(memberId)
    .filter((r) => now - r.sent_at <= OPEN_MS);
  const named = new Map();
  for (const row of rows) {
    const item = stillLent(db, row, now);
    if (item && !named.has(item.id) && named.size < MAX_LISTED) named.set(item.id, `${item.name} (with ${item.held_by})`);
  }
  if (named.size === 0) return null;
  return { said: '', asked: `I reminded the member about lent things and asked whether they are back: ${[...named.values()].join('; ')}. Is it back?` };
}
