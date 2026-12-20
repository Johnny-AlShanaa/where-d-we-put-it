// Contacts and invites: a home owner adds a family member's phone number or e-mail in advance, with
// that person's default language. The first message from that contact puts them into the home.
// Every function takes the database first (openDb result) and is synchronous.
//
// A contact is never stored: only its sender_hash (the same hash members get) and a short hint for display.
import crypto from 'node:crypto';
import { getSecret, transaction } from '../store.js';
import { SUPPORTED_LANGS } from '../lang.js';
import { getHome, keepFromReturning, nextMemberNumber } from './homes.js';
import { seal } from './crypto.js';

export { SUPPORTED_LANGS };

const EMAIL = /^[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+$/;
const MAX_EMAIL = 254;
const MAX_NAME = 60;

/**
 * A phone number or e-mail in the one form that gets hashed. Phone: E.164 ("+" and 8 to 15 digits),
 * after spaces, dots, hyphens and parentheses are removed and a leading "00" became "+". E-mail:
 * trimmed and lowercased. Anything else gives null. Inbound Linq senders already are E.164 or an
 * e-mail, so for them this returns the same string (an e-mail only gets lowercased).
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeContact(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s) return null;
  if (s.includes('@')) {
    const email = s.toLowerCase();
    return email.length <= MAX_EMAIL && EMAIL.test(email) ? email : null;
  }
  let phone = s.replace(/[\s.()\-\u2011]/g, '');
  if (phone.startsWith('00')) phone = `+${phone.slice(2)}`;
  return /^\+\d{8,15}$/.test(phone) ? phone : null;
}

/** What a list may show of a normalized contact: the last 2 digits of a phone, or first letter and domain of an e-mail. */
export function contactHint(contact) {
  const at = contact.indexOf('@');
  return at > 0 ? `${contact[0]}***${contact.slice(at)}` : `***${contact.slice(-2)}`;
}

const hashers = new WeakMap();
/** Default sender -> sender_hash: HMAC-SHA256 with TURNS_SALT (or a salt kept in the database if unset). */
export function senderHasher(db) {
  let h = hashers.get(db);
  if (!h) {
    const salt = process.env.TURNS_SALT || getSecret(db, 'sender_salt');
    h = (sender) => crypto.createHmac('sha256', salt).update(String(sender)).digest('hex');
    hashers.set(db, h);
  }
  return h;
}

/** The text a sender handle is hashed as: its normalized contact form, or the handle itself if it has none. */
export const senderKey = (sender) => normalizeContact(String(sender ?? '')) ?? String(sender ?? '');

const cleanName = (name) => {
  const t = String(name ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_NAME);
  return t || null;
};

/**
 * Add a contact to a home in advance, with the language that person is answered in by default.
 * A new invite for the same contact replaces the older one. Contacts that already are members (of any
 * home) are refused: nobody is moved between homes this way.
 * @param {object} db
 * @param {{homeId: string, contact: string, lang: string, name?: string | null, now?: number,
 *          hash?: (sender: string) => string}} opts  hash defaults to the server's sender hash
 * @returns {{ok: true, id: number} | {ok: false, reason: 'invalid_contact' | 'invalid_lang' | 'unknown_home' | 'already_member'}}
 */
export function addInvite(db, { homeId, contact, lang, name = null, canDelete = true, canErase = false, now = Date.now(), hash } = {}) {
  const normalized = normalizeContact(contact);
  if (!normalized) return { ok: false, reason: 'invalid_contact' };
  if (!SUPPORTED_LANGS.includes(lang)) return { ok: false, reason: 'invalid_lang' };
  if (!getHome(db, homeId)) return { ok: false, reason: 'unknown_home' };
  const senderHash = (hash ?? senderHasher(db))(normalized);
  return transaction(db, () => {
    if (db.prepare('SELECT 1 FROM members WHERE sender_hash = ?').get(senderHash)) {
      return { ok: false, reason: 'already_member' };
    }
    db.prepare('DELETE FROM invites WHERE sender_hash = ?').run(senderHash);
    const result = db
      .prepare('INSERT INTO invites (home_id, sender_hash, lang, name, hint, created_at, can_delete, can_erase) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(homeId, senderHash, lang, seal(db, 'invites.name', cleanName(name)), seal(db, 'invites.hint', contactHint(normalized)), now, canDelete === false ? 0 : 1, canErase === true ? 1 : 0);
    return { ok: true, id: Number(result.lastInsertRowid) };
  });
}

/** The open invites of a home, oldest first. The hash is never part of the rows. */
export function listInvites(db, homeId) {
  return db
    .prepare('SELECT id, lang, name, hint, created_at, can_delete, can_erase FROM invites WHERE home_id = ? ORDER BY id')
    .all(homeId)
    .map((row) => ({ ...row }));
}

/** Remove one invite, only if it belongs to that home. */
export function removeInvite(db, homeId, inviteId) {
  const result = db.prepare('DELETE FROM invites WHERE id = ? AND home_id = ?').run(inviteId, homeId);
  return result.changes === 1 ? { ok: true } : { ok: false, reason: 'not_found' };
}

/**
 * The first message of an invited contact: create the member in the invite's home (member role,
 * preferred language and name from the invite) and delete the invite, in one transaction. An invite
 * whose home is gone is deleted and ignored.
 * @returns {{home: object, member: object, invite: {lang: string, name: string | null}} | null}
 *   null when this sender has no invite
 */
export function claimInvite(db, senderHash, { chatId = null, lang = null, now = Date.now() } = {}) {
  return transaction(db, () => {
    const invite = db.prepare('SELECT * FROM invites WHERE sender_hash = ?').get(senderHash);
    if (!invite) return null;
    db.prepare('DELETE FROM invites WHERE id = ?').run(invite.id);
    const home = getHome(db, invite.home_id);
    if (!home) return null;
    const memberId = crypto.randomUUID();
    db.prepare(
      `INSERT INTO members (id, home_id, sender_hash, chat_id, display_name, role, lang, preferred_lang, hint, joined_at, number, can_delete, can_erase)
       VALUES (?, ?, ?, ?, ?, 'member', ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      memberId,
      home.id,
      senderHash,
      seal(db, 'members.chat_id', chatId || null),
      seal(db, 'members.display_name', invite.name),
      lang,
      invite.lang,
      seal(db, 'members.hint', invite.hint || null),
      now,
      nextMemberNumber(db, home.id),
      invite.can_delete === 0 ? 0 : 1, // what the owner chose when adding them (an invite from before the choice has the defaults)
      invite.can_erase === 1 ? 1 : 0,
    );
    const member = { ...db.prepare('SELECT * FROM members WHERE id = ?').get(memberId) };
    keepFromReturning(db, home.id, member); // somebody who was removed and comes back stays kept out of what was kept from them
    return { home, member, invite: { lang: invite.lang, name: invite.name } };
  });
}
