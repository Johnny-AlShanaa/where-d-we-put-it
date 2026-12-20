// Homes, members and invite codes. Every function takes the database first (openDb result),
// so tests can use an in-memory database.
import crypto from 'node:crypto';
import { transaction } from '../store.js';
import { seal } from './crypto.js';
import { resolveLang, SUPPORTED_LANGS } from '../lang.js';
import { cleanPersonName } from './names.js';
import { unlinkHomeGroups } from './groups.js';
import { secretOf } from './secret.js';

/** About 100 short, easy English words for invite codes (WORD-NN). */
export const INVITE_WORDS = [
  'amber', 'apple', 'bamboo', 'beach', 'berry', 'bread', 'breeze', 'brick', 'candy', 'canyon',
  'cedar', 'cherry', 'cloud', 'clover', 'comet', 'coral', 'daisy', 'dune', 'dream', 'eagle',
  'ember', 'falcon', 'field', 'flame', 'forest', 'frost', 'garden', 'ginger', 'grape', 'green',
  'happy', 'harbor', 'honey', 'house', 'ivory', 'jelly', 'jungle', 'kite', 'koala', 'lake',
  'lemon', 'lilac', 'lotus', 'lucky', 'magic', 'mango', 'maple', 'meadow', 'melon', 'mint',
  'moon', 'mouse', 'noble', 'ocean', 'olive', 'orange', 'otter', 'panda', 'peach', 'pearl',
  'pepper', 'pilot', 'pine', 'plum', 'poppy', 'quiet', 'rabbit', 'rain', 'raven', 'river',
  'robin', 'rose', 'sandy', 'silver', 'sky', 'smile', 'snow', 'solar', 'spark', 'spice',
  'star', 'stone', 'sugar', 'summer', 'sunny', 'swift', 'tiger', 'tulip', 'velvet', 'violet',
  'walnut', 'water', 'whale', 'willow', 'winter', 'wolf', 'zebra', 'fable', 'ruby', 'tea',
];

const plain = (row) => (row ? { ...row } : null);

/** Normalise what a person typed as a code: "maple 42", "Maple42" and "maple-42" all become MAPLE-42. */
export function normalizeCode(input) {
  const s = String(input ?? '')
    .trim()
    .toUpperCase()
    .replace(/[\s_]+/g, '-');
  const m = /^([A-Z]+)-?(\d{2})$/.exec(s);
  return m ? `${m[1]}-${m[2]}` : s;
}

/** A fresh, unused WORD-NN code. */
export function generateInviteCode(db) {
  const exists = db.prepare('SELECT 1 FROM homes WHERE invite_code = ?');
  for (let i = 0; i < 200; i++) {
    const word = INVITE_WORDS[crypto.randomInt(INVITE_WORDS.length)].toUpperCase();
    const code = `${word}-${crypto.randomInt(10, 100)}`;
    if (!exists.get(code)) return code;
  }
  throw new Error('could not find a free invite code');
}

export function getMemberBySender(db, senderHash) {
  return plain(db.prepare('SELECT * FROM members WHERE sender_hash = ?').get(senderHash));
}

export function getMember(db, id) {
  return plain(db.prepare('SELECT * FROM members WHERE id = ?').get(id));
}

export function getHome(db, id) {
  return plain(db.prepare('SELECT * FROM homes WHERE id = ?').get(id));
}

export function findHomeByCode(db, code) {
  return plain(db.prepare('SELECT * FROM homes WHERE invite_code = ?').get(normalizeCode(code)));
}

/**
 * Members of a home in the order they joined. `number` is the member's number in the home: given when they joined and
 * never changed, so "Member 3" stays Member 3 when somebody else is removed. (A row stored without one, which only a
 * hand written insert does, is numbered after the others in join order, here and not in the database.)
 */
export function listMembers(db, homeId) {
  const rows = db
    .prepare('SELECT * FROM members WHERE home_id = ? ORDER BY joined_at, rowid')
    .all(homeId)
    .map(plain);
  let next = Math.max(0, ...rows.map((r) => r.number ?? 0)) + 1;
  for (const r of rows) if (r.number == null) r.number = next++;
  return rows;
}

/** The number a member joining this home gets: above every number given so far (a removed member's number is not reused unless it was the highest). */
export function nextMemberNumber(db, homeId) {
  return db.prepare('SELECT max(COALESCE(MAX(number), 0), COUNT(*)) + 1 AS n FROM members WHERE home_id = ?').get(homeId).n;
}

/**
 * What every member of a home is called, id -> label. The display name when there is one, else "Member N" (N =
 * the member's own number). Two members with the same name (letter case ignored) get their number added,
 * "Tom (#2)" and "Tom (#4)", so a list never shows two people alike; the word "Someone" is kept for a removed member.
 */
function labelsOf(rows) {
  const base = (m) => m.display_name || `Member ${m.number}`;
  const counts = new Map();
  for (const m of rows) counts.set(base(m).toLowerCase(), (counts.get(base(m).toLowerCase()) ?? 0) + 1);
  const used = new Set();
  const labels = new Map();
  for (const m of rows) {
    const key = base(m).toLowerCase();
    let label = counts.get(key) > 1 || key === 'someone' ? `${base(m)} (#${m.number})` : base(m);
    while (used.has(label.toLowerCase())) label += '+';
    used.add(label.toLowerCase());
    labels.set(m.id, label);
  }
  return labels;
}

/**
 * A name for a member: the display name if there is one, else "Member N". Linq gives us no real names, so this is
 * what the brain sees in `added_by_name`, and what the dashboard and the PDF show.
 */
export function memberName(db, member) {
  const row = typeof member === 'string' ? getMember(db, member) : member;
  if (!row) return 'Someone';
  return labelsOf(listMembers(db, row.home_id)).get(row.id) ?? 'Someone';
}

/** id -> name for every member of a home (see labelsOf: the names of two members are never equal). */
export function memberNames(db, homeId) {
  return labelsOf(listMembers(db, homeId));
}

/**
 * Set (or clear, with null) the name a member goes by. The name is checked here too (cleanPersonName), and sealed
 * like every personal text. A name that fails the check changes nothing.
 * @returns {{ok: true, name: string | null} | {ok: false, reason: 'invalid_name' | 'unknown_member'}}
 */
export function setMemberName(db, memberId, name) {
  const clean = name === null || name === undefined ? null : cleanPersonName(name);
  if (name !== null && name !== undefined && !clean) return { ok: false, reason: 'invalid_name' };
  const row = getMember(db, memberId);
  if (!row) return { ok: false, reason: 'unknown_member' };
  return transaction(db, () => {
    const before = memberNames(db, row.home_id);
    db.prepare('UPDATE members SET display_name = ? WHERE id = ?').run(seal(db, 'members.display_name', clean), memberId);
    renameHolders(db, row.home_id, before, memberNames(db, row.home_id));
    return { ok: true, name: clean };
  });
}

/**
 * "Who has it" (items.held_by) is kept as the name that was shown then ("Member 2"). When the names people go by
 * change, the marks follow, so a thing is never with somebody the home no longer knows by that name. (One member's new
 * name can change another's label too: the second Tom makes them "Tom (#2)" and "Tom (#4)".)
 * A place that names a member without a name ("Member 2's room", written for "my room") follows as well.
 */
function renameHolders(db, homeId, before, after) {
  const changed = new Map([...before].filter(([id, name]) => after.get(id) !== name).map(([id, name]) => [name.toLowerCase(), after.get(id)]));
  if (changed.size === 0) return;
  const update = db.prepare('UPDATE items SET held_by = ? WHERE id = ?');
  for (const item of db.prepare('SELECT id, held_by FROM items WHERE home_id = ? AND held_by IS NOT NULL').all(homeId)) {
    const name = changed.get(String(item.held_by).toLowerCase());
    if (name) update.run(seal(db, 'items.held_by', name), item.id);
  }
  const numbered = [...changed].filter(([old]) => /^member \d+$/.test(old)).map(([old, name]) => [new RegExp(`${old}(?!\\d)`, 'gi'), name]);
  if (numbered.length === 0) return;
  const move = db.prepare('UPDATE items SET place = ? WHERE id = ?');
  for (const item of db.prepare('SELECT id, place FROM items WHERE home_id = ?').all(homeId)) {
    const place = numbered.reduce((p, [old, name]) => p.replace(old, () => name), String(item.place));
    if (place !== item.place) move.run(seal(db, 'items.place', place), item.id);
  }
}

// ---- what a member may do ----

/** True when the member may remove single things in chat: the owner always, others while can_delete is on (the default). */
export const canDelete = (member) => member?.role === 'owner' || (member?.can_delete ?? 1) !== 0;

/** True when the member may erase the whole home: the owner always, others only when the owner switched can_erase on. */
export const canErase = (member) => member?.role === 'owner' || member?.can_erase === 1;

/**
 * Set what a member may do. Only the given keys change. The owner's rights cannot be changed (they always have both).
 * @param {{canDelete?: boolean, canErase?: boolean}} rights
 * @returns {{ok: true} | {ok: false, reason: 'unknown_member' | 'cannot_change_owner'}}
 */
export function setMemberRights(db, memberId, { canDelete: del, canErase: erase } = {}) {
  const row = getMember(db, memberId);
  if (!row) return { ok: false, reason: 'unknown_member' };
  if (row.role === 'owner') return { ok: false, reason: 'cannot_change_owner' };
  if (typeof del === 'boolean') db.prepare('UPDATE members SET can_delete = ? WHERE id = ?').run(del ? 1 : 0, memberId);
  if (typeof erase === 'boolean') db.prepare('UPDATE members SET can_erase = ? WHERE id = ?').run(erase ? 1 : 0, memberId);
  return { ok: true };
}

// ---- asking a member for their name (once) ----
// members.name_ask: NULL = never asked, a time (ms) = asked then, 0 = over. The question stays open for 30 minutes and
// for one message: whatever the member writes next ends it, so it is never asked twice.

export const NAME_ASK_TTL_MS = 30 * 60 * 1000;

/** True while the bot is waiting for this member's name (asked less than 30 minutes ago, not answered, not ended). */
export const nameQuestionOpen = (member, now = Date.now()) => !member.display_name && member.name_ask > 0 && now - member.name_ask <= NAME_ASK_TTL_MS;

/** True for a member without a name who has never been asked. */
export const canAskName = (member) => !member.display_name && (member.name_ask ?? null) === null;

export function markNameAsked(db, memberId, now = Date.now()) {
  db.prepare('UPDATE members SET name_ask = ? WHERE id = ?').run(Math.max(1, now), memberId);
}

/** The question is over (answered or not): it is not asked again. */
export function closeNameQuestion(db, memberId) {
  db.prepare('UPDATE members SET name_ask = 0 WHERE id = ? AND name_ask > 0').run(memberId);
}

/** The language of a home: the owner's (the default the owner set, else the one they last wrote in, else English). */
export function homeLang(db, homeId) {
  return resolveLang('', getOwner(db, homeId));
}

export function setMemberLang(db, memberId, lang) {
  db.prepare('UPDATE members SET lang = ? WHERE id = ?').run(lang || null, memberId);
}

/**
 * Set (or clear, with null) the language a member is answered in when their message has no language
 * signal. Only the supported languages are accepted. members.lang stays "last detected".
 * @returns {{ok: true} | {ok: false, reason: 'invalid_lang' | 'unknown_member'}}
 */
export function setMemberPreferredLang(db, memberId, lang) {
  if (lang !== null && !SUPPORTED_LANGS.includes(lang)) return { ok: false, reason: 'invalid_lang' };
  const result = db.prepare('UPDATE members SET preferred_lang = ? WHERE id = ?').run(lang, memberId);
  return result.changes === 1 ? { ok: true } : { ok: false, reason: 'unknown_member' };
}

export function setMemberChat(db, memberId, chatId) {
  db.prepare('UPDATE members SET chat_id = ? WHERE id = ?').run(seal(db, 'members.chat_id', chatId || null), memberId);
}

/** Remember the short display hint of a member's contact (never the contact itself). */
export function setMemberHint(db, memberId, hint) {
  db.prepare('UPDATE members SET hint = ? WHERE id = ?').run(seal(db, 'members.hint', hint || null), memberId);
}

/** The owner of a home (there is one), or null. */
export function getOwner(db, homeId) {
  return plain(db.prepare(`SELECT * FROM members WHERE home_id = ? AND role = 'owner' ORDER BY joined_at, rowid LIMIT 1`).get(homeId));
}

/** A new home with this sender as its owner. */
export function createHomeFor(db, { senderHash, chatId = null, lang = null, hint = null, now = Date.now() }) {
  if (!senderHash) throw new Error('senderHash is required');
  return transaction(db, () => {
    const homeId = crypto.randomUUID();
    const memberId = crypto.randomUUID();
    db.prepare('INSERT INTO homes (id, name, invite_code, created_at) VALUES (?, ?, ?, ?)').run(
      homeId,
      null,
      generateInviteCode(db),
      now,
    );
    db.prepare(
      `INSERT INTO members (id, home_id, sender_hash, chat_id, display_name, role, lang, hint, joined_at, number)
       VALUES (?, ?, ?, ?, NULL, 'owner', ?, ?, ?, 1)`,
    ).run(memberId, homeId, senderHash, seal(db, 'members.chat_id', chatId || null), lang, seal(db, 'members.hint', hint || null), now);
    return { home: getHome(db, homeId), member: getMember(db, memberId) };
  });
}

/** Remove a home and everything stored for it (members, join requests, dashboard tokens and sessions included). */
export function deleteHome(db, homeId) {
  transaction(db, () => {
    const memberIds = `SELECT id FROM members WHERE home_id = ?`;
    // substr: the questions a member was asked in a group chat are kept as "<member id>|<group>" (src/agent.js, pendingKey)
    db.prepare(`DELETE FROM pending WHERE substr(member_id, 1, 36) IN (${memberIds})`).run(homeId);
    db.prepare(`DELETE FROM join_requests WHERE home_id = ? OR sender_hash IN (SELECT sender_hash FROM members WHERE home_id = ?)`).run(homeId, homeId);
    db.prepare('DELETE FROM dashboard_tokens WHERE home_id = ?').run(homeId);
    db.prepare('DELETE FROM dashboard_sessions WHERE home_id = ?').run(homeId);
    db.prepare(`DELETE FROM undo_log WHERE home_id = ?`).run(homeId);
    db.prepare(`DELETE FROM reminders WHERE home_id = ?`).run(homeId);
    db.prepare(`DELETE FROM reminders_off WHERE member_id IN (${memberIds})`).run(homeId);
    db.prepare(`DELETE FROM item_history WHERE item_id IN (SELECT id FROM items WHERE home_id = ?)`).run(homeId);
    db.prepare('DELETE FROM items WHERE home_id = ?').run(homeId);
    db.prepare('DELETE FROM move_boxes WHERE home_id = ?').run(homeId);
    db.prepare('DELETE FROM photos WHERE home_id = ?').run(homeId);
    db.prepare('DELETE FROM invites WHERE home_id = ?').run(homeId);
    unlinkHomeGroups(db, homeId);
    db.prepare('DELETE FROM members WHERE home_id = ?').run(homeId);
    db.prepare('DELETE FROM homes WHERE id = ?').run(homeId);
  });
}

// ---- secrets and the people who were removed ----
// A secret names the members it is kept from by member id. A member id is random, and a person who is removed and comes
// back (a new invite, or JOIN) gets a NEW one, so the old id alone would not name them any more. When a member who is named
// in a secret is removed, the secret keeps a short list `gone` with their sender hash (the hash their contact has again when
// they come back), and the new member with that hash is added to the people it is kept from the moment they arrive.

const MAX_GONE = 20;

/** The items of a home that carry a secret (deleted ones too: an undo can bring them back), each with its parsed secret. */
function secretRows(db, homeId) {
  return db
    .prepare("SELECT id, secret FROM items WHERE home_id = ? AND COALESCE(secret, '') <> ''")
    .all(homeId)
    .map((r) => ({ id: r.id, secret: secretOf(r) }))
    .filter((r) => r.secret);
}

function writeSecret(db, homeId, itemId, secret) {
  db.prepare('UPDATE items SET secret = ? WHERE id = ? AND home_id = ?').run(seal(db, 'items.secret', JSON.stringify(secret)), itemId, homeId);
}

/** A member who is named in a secret leaves the home: remember the contact they would come back with. Inside the caller's transaction. */
function rememberGone(db, homeId, member) {
  for (const { id, secret } of secretRows(db, homeId)) {
    if (!Array.isArray(secret.from) || !secret.from.includes(member.id)) continue;
    const gone = [...new Set([...(Array.isArray(secret.gone) ? secret.gone : []), member.sender_hash])].slice(-MAX_GONE);
    writeSecret(db, homeId, id, { ...secret, gone });
  }
}

/**
 * A member has just arrived in a home (an invite was claimed, or JOIN was approved): what was kept from the same contact
 * before they were removed stays kept from them. Inside the caller's transaction.
 */
export function keepFromReturning(db, homeId, member) {
  for (const { id, secret } of secretRows(db, homeId)) {
    if (!Array.isArray(secret.gone) || !secret.gone.includes(member.sender_hash)) continue;
    if (!Array.isArray(secret.from) || secret.from.includes(member.id)) continue;
    writeSecret(db, homeId, id, { ...secret, from: [...secret.from, member.id] });
  }
}

/**
 * Take a member out of a home. The owner can not be removed. Their sender hash is free again (their next
 * message starts a home of their own), and their pending question, undo step, open join requests and
 * dashboard tokens go with them. Items they saved stay. A secret that was kept from them stays kept from them
 * if they come back (keepFromReturning).
 * @returns {{ok: true} | {ok: false, reason: 'not_found' | 'cannot_remove_owner'}}
 */
export function removeMember(db, homeId, memberId) {
  const row = db.prepare('SELECT * FROM members WHERE id = ? AND home_id = ?').get(memberId, homeId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.role === 'owner') return { ok: false, reason: 'cannot_remove_owner' };
  transaction(db, () => {
    rememberGone(db, homeId, row);
    db.prepare('DELETE FROM pending WHERE substr(member_id, 1, 36) = ?').run(row.id);
    db.prepare('DELETE FROM undo_log WHERE member_id = ?').run(row.id);
    db.prepare('DELETE FROM reminders WHERE member_id = ?').run(row.id);
    db.prepare('DELETE FROM reminders_off WHERE member_id = ?').run(row.id);
    db.prepare('DELETE FROM join_requests WHERE sender_hash = ?').run(row.sender_hash);
    db.prepare('DELETE FROM dashboard_tokens WHERE member_id = ?').run(row.id);
    db.prepare('DELETE FROM dashboard_sessions WHERE member_id = ?').run(row.id);
    db.prepare('DELETE FROM members WHERE id = ?').run(row.id);
  });
  return { ok: true };
}

/**
 * Move a member into the home that has this invite code (case-insensitive), with no approval step.
 * Only trusted code calls this directly (tests, tools). Joining by a typed code goes through
 * src/core/joins.js, which needs the owner's approval first.
 * @returns {{ok: false, reason: 'not_found'} |
 *           {ok: true, already: boolean, home: object, member: object, deletedHome: boolean}}
 */
export function joinHome(db, member, code, { now = Date.now() } = {}) {
  const current = getMember(db, typeof member === 'string' ? member : member.id);
  if (!current) throw new Error('unknown member');
  const target = findHomeByCode(db, code);
  if (!target) return { ok: false, reason: 'not_found' };
  return moveMemberToHome(db, current, target, { now });
}

/**
 * How many saved things (items and boxes of a move that are not deleted) a member would leave behind for good by moving
 * to another home: the things of their home when they are its only member, because nobody else can reach them after
 * that. A member of a home with other people, or a home with nothing saved, leaves nothing behind (0).
 * `since` (epoch ms) counts only the things created after that moment.
 * @returns {number}
 */
export function leftBehind(db, member, { since = null } = {}) {
  const current = getMember(db, typeof member === 'string' ? member : member.id);
  if (!current) return 0;
  const homeId = current.home_id;
  if (db.prepare('SELECT COUNT(*) AS n FROM members WHERE home_id = ?').get(homeId).n !== 1) return 0;
  const after = since ?? -1;
  const items = db.prepare('SELECT COUNT(*) AS n FROM items WHERE home_id = ? AND deleted_at IS NULL AND created_at > ?').get(homeId, after).n;
  const boxes = db.prepare('SELECT COUNT(*) AS n FROM move_boxes WHERE home_id = ? AND created_at > ?').get(homeId, after).n;
  return items + boxes;
}

/**
 * Move a member into a home. If the member was alone in a home with no items at all, that empty home is
 * deleted. If they were the owner of a home with other people, the longest-standing member becomes owner.
 * @returns {{ok: true, already: boolean, home: object, member: object, deletedHome: boolean}}
 */
export function moveMemberToHome(db, member, target, { now = Date.now() } = {}) {
  const current = getMember(db, typeof member === 'string' ? member : member.id);
  if (!current) throw new Error('unknown member');
  if (target.id === current.home_id) return { ok: true, already: true, home: target, member: current, deletedHome: false };

  return transaction(db, () => {
    const oldHomeId = current.home_id;
    const oldMembers = listMembers(db, oldHomeId);
    const itemRows = db.prepare('SELECT COUNT(*) AS n FROM items WHERE home_id = ?').get(oldHomeId).n;
    const photoRows = db.prepare('SELECT COUNT(*) AS n FROM photos WHERE home_id = ?').get(oldHomeId).n;
    const aloneAndEmpty = oldMembers.length === 1 && itemRows === 0 && photoRows === 0;

    // The member's pending question and undo belong to the old home.
    db.prepare('DELETE FROM pending WHERE substr(member_id, 1, 36) = ?').run(current.id);
    db.prepare('DELETE FROM undo_log WHERE member_id = ?').run(current.id);
    db.prepare('DELETE FROM reminders WHERE member_id = ?').run(current.id); // they were about things of the old home
    // Dashboard access belonged to the old home.
    db.prepare('DELETE FROM dashboard_tokens WHERE member_id = ?').run(current.id);
    db.prepare('DELETE FROM dashboard_sessions WHERE member_id = ?').run(current.id);
    // A new number in the new home: the old one belonged to the old home. The rights start over at the defaults too.
    db.prepare(`UPDATE members SET home_id = ?, role = 'member', joined_at = ?, number = ?, can_delete = 1, can_erase = 0 WHERE id = ?`).run(
      target.id,
      now,
      nextMemberNumber(db, target.id),
      current.id,
    );

    keepFromReturning(db, target.id, current); // somebody who was removed from the target and comes back stays kept out
    if (aloneAndEmpty) {
      deleteHome(db, oldHomeId);
    } else if (current.role === 'owner') {
      const heir = oldMembers.find((m) => m.id !== current.id);
      if (heir) db.prepare(`UPDATE members SET role = 'owner' WHERE id = ?`).run(heir.id);
    }
    return { ok: true, already: false, home: target, member: getMember(db, current.id), deletedHome: aloneAndEmpty };
  });
}
