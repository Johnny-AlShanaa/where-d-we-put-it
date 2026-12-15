// Homes, members and invite codes. Every function takes the database first (openDb result),
// so tests can use an in-memory database.
import crypto from 'node:crypto';
import { transaction } from '../store.js';
import { seal } from './crypto.js';
import { SUPPORTED_LANGS } from '../lang.js';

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

/** Members of a home in the order they joined. */
export function listMembers(db, homeId) {
  return db
    .prepare('SELECT * FROM members WHERE home_id = ? ORDER BY joined_at, rowid')
    .all(homeId)
    .map(plain);
}

/**
 * A name for a member: the display name if there is one, else "Member N" (N = join order in the home).
 * Linq gives us no real names, so this is what the brain sees in `added_by_name`.
 */
export function memberName(db, member) {
  const row = typeof member === 'string' ? getMember(db, member) : member;
  if (!row) return 'Someone';
  if (row.display_name) return row.display_name;
  const rank = listMembers(db, row.home_id).findIndex((m) => m.id === row.id);
  return rank >= 0 ? `Member ${rank + 1}` : 'Someone';
}

/** id -> name for every member of a home. */
export function memberNames(db, homeId) {
  const names = new Map();
  listMembers(db, homeId).forEach((m, i) => names.set(m.id, m.display_name || `Member ${i + 1}`));
  return names;
}

export function setMemberName(db, memberId, name) {
  db.prepare('UPDATE members SET display_name = ? WHERE id = ?').run(seal(db, 'members.display_name', name || null), memberId);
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
      `INSERT INTO members (id, home_id, sender_hash, chat_id, display_name, role, lang, hint, joined_at)
       VALUES (?, ?, ?, ?, NULL, 'owner', ?, ?, ?)`,
    ).run(memberId, homeId, senderHash, seal(db, 'members.chat_id', chatId || null), lang, seal(db, 'members.hint', hint || null), now);
    return { home: getHome(db, homeId), member: getMember(db, memberId) };
  });
}

/** Remove a home and everything stored for it (members, join requests, dashboard tokens and sessions included). */
export function deleteHome(db, homeId) {
  transaction(db, () => {
    const memberIds = `SELECT id FROM members WHERE home_id = ?`;
    db.prepare(`DELETE FROM pending WHERE member_id IN (${memberIds})`).run(homeId);
    db.prepare(`DELETE FROM join_requests WHERE home_id = ? OR sender_hash IN (SELECT sender_hash FROM members WHERE home_id = ?)`).run(homeId, homeId);
    db.prepare('DELETE FROM dashboard_tokens WHERE home_id = ?').run(homeId);
    db.prepare('DELETE FROM dashboard_sessions WHERE home_id = ?').run(homeId);
    db.prepare(`DELETE FROM undo_log WHERE home_id = ?`).run(homeId);
    db.prepare(`DELETE FROM item_history WHERE item_id IN (SELECT id FROM items WHERE home_id = ?)`).run(homeId);
    db.prepare('DELETE FROM items WHERE home_id = ?').run(homeId);
    db.prepare('DELETE FROM photos WHERE home_id = ?').run(homeId);
    db.prepare('DELETE FROM invites WHERE home_id = ?').run(homeId);
    db.prepare('DELETE FROM members WHERE home_id = ?').run(homeId);
    db.prepare('DELETE FROM homes WHERE id = ?').run(homeId);
  });
}

/**
 * Take a member out of a home. The owner can not be removed. Their sender hash is free again (their next
 * message starts a home of their own), and their pending question, undo step, open join requests and
 * dashboard tokens go with them. Items they saved stay.
 * @returns {{ok: true} | {ok: false, reason: 'not_found' | 'cannot_remove_owner'}}
 */
export function removeMember(db, homeId, memberId) {
  const row = db.prepare('SELECT * FROM members WHERE id = ? AND home_id = ?').get(memberId, homeId);
  if (!row) return { ok: false, reason: 'not_found' };
  if (row.role === 'owner') return { ok: false, reason: 'cannot_remove_owner' };
  transaction(db, () => {
    db.prepare('DELETE FROM pending WHERE member_id = ?').run(row.id);
    db.prepare('DELETE FROM undo_log WHERE member_id = ?').run(row.id);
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
    db.prepare('DELETE FROM pending WHERE member_id = ?').run(current.id);
    db.prepare('DELETE FROM undo_log WHERE member_id = ?').run(current.id);
    // Dashboard access belonged to the old home.
    db.prepare('DELETE FROM dashboard_tokens WHERE member_id = ?').run(current.id);
    db.prepare('DELETE FROM dashboard_sessions WHERE member_id = ?').run(current.id);
    db.prepare(`UPDATE members SET home_id = ?, role = 'member', joined_at = ? WHERE id = ?`).run(
      target.id,
      now,
      current.id,
    );

    if (aloneAndEmpty) {
      deleteHome(db, oldHomeId);
    } else if (current.role === 'owner') {
      const heir = oldMembers.find((m) => m.id !== current.id);
      if (heir) db.prepare(`UPDATE members SET role = 'owner' WHERE id = ?`).run(heir.id);
    }
    return { ok: true, already: false, home: target, member: getMember(db, current.id), deletedHome: aloneAndEmpty };
  });
}
