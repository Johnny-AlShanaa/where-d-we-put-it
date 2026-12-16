// The owner's dashboard, data side: magic link tokens, sessions, the read model and the owner's changes.
// Every function takes the database first and is synchronous. Phone numbers and e-mails never appear
// here, only hints. Tokens and sessions are stored hashed and are never logged.
import { transaction } from '../store.js';
import { baseLang, languageOptions, SUPPORTED_LANGS } from '../lang.js';
import { canDelete, canErase, getHome, getMember, listMembers, memberNames, setMemberName, setMemberPreferredLang, setMemberRights } from './homes.js';
import { addInvite, listInvites, removeInvite } from './invites.js';
import { listJoinRequests } from './joins.js';
import { CATALOG_LIMIT, deleteItem, getItem, moveItem, photoShowsHidden, undoGroup } from './items.js';
import { canSee, lazyMembers, secretOf, stillSecret } from './secret.js';
import { keyedHash, newToken, TOKEN_RE } from './secrets.js';

export const TOKEN_TTL_MS = 15 * 60 * 1000;
export const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
export const MAX_OPEN_TOKENS = 5;
export const MAX_INVITES_PER_HOME = 50;

const tokenHash = (db, token) => keyedHash(db, 'dashboard-token', token);
const sessionHash = (db, value) => keyedHash(db, 'dashboard-session', value);

// ---- magic link tokens ----

/**
 * A one-time token for the owner's magic link, valid 15 minutes. Only its hash is stored. At most
 * MAX_OPEN_TOKENS unused ones are kept per member (the oldest go first). Only an owner gets one.
 * @returns {{ok: true, token: string, expires_at: number} | {ok: false, reason: 'owner_only'}}
 */
export function createDashboardToken(db, member, { now = Date.now() } = {}) {
  const row = getMember(db, typeof member === 'string' ? member : member.id);
  if (!row || row.role !== 'owner') return { ok: false, reason: 'owner_only' };
  const token = newToken();
  transaction(db, () => {
    db.prepare('DELETE FROM dashboard_tokens WHERE expires_at <= ? OR used_at IS NOT NULL').run(now);
    db.prepare('DELETE FROM dashboard_sessions WHERE expires_at <= ?').run(now);
    db.prepare(
      `DELETE FROM dashboard_tokens WHERE member_id = ? AND id NOT IN
         (SELECT id FROM dashboard_tokens WHERE member_id = ? ORDER BY id DESC LIMIT ?)`,
    ).run(row.id, row.id, MAX_OPEN_TOKENS - 1);
    db.prepare('INSERT INTO dashboard_tokens (home_id, member_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(
      row.home_id,
      row.id,
      tokenHash(db, token),
      now,
      now + TOKEN_TTL_MS,
    );
  });
  return { ok: true, token, expires_at: now + TOKEN_TTL_MS };
}

/**
 * Trade a magic link token for a session (once). A used, expired, unknown or malformed token all give
 * the same answer. The token is used up even when the member turns out not to be an owner any more.
 * @returns {{ok: true, session: string, expires_at: number} | {ok: false, reason: 'invalid_token'}}
 */
export function exchangeToken(db, token, { now = Date.now() } = {}) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return { ok: false, reason: 'invalid_token' };
  return transaction(db, () => {
    const row = db.prepare('SELECT * FROM dashboard_tokens WHERE token_hash = ?').get(tokenHash(db, token));
    if (!row || row.used_at !== null || row.expires_at <= now) return { ok: false, reason: 'invalid_token' };
    const used = db.prepare('UPDATE dashboard_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL').run(now, row.id);
    if (used.changes !== 1) return { ok: false, reason: 'invalid_token' };
    const member = getMember(db, row.member_id);
    if (!member || member.role !== 'owner' || member.home_id !== row.home_id) return { ok: false, reason: 'invalid_token' };

    const session = newToken();
    db.prepare('INSERT INTO dashboard_sessions (home_id, member_id, session_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(
      row.home_id,
      row.member_id,
      sessionHash(db, session),
      now,
      now + SESSION_TTL_MS,
    );
    return { ok: true, session, expires_at: now + SESSION_TTL_MS };
  });
}

/**
 * The owner behind a session value (the cookie), or why not. A session whose member left the home is
 * deleted; a member who is still there but no longer the owner is "owner_only".
 * @returns {{ok: true, member: object, home: object, expires_at: number} |
 *   {ok: false, reason: 'unauthorized' | 'owner_only'}}
 */
export function getSession(db, value, { now = Date.now() } = {}) {
  if (typeof value !== 'string' || !TOKEN_RE.test(value)) return { ok: false, reason: 'unauthorized' };
  const hash = sessionHash(db, value);
  const row = db.prepare('SELECT * FROM dashboard_sessions WHERE session_hash = ?').get(hash);
  if (!row) return { ok: false, reason: 'unauthorized' };
  if (row.expires_at <= now) {
    db.prepare('DELETE FROM dashboard_sessions WHERE id = ?').run(row.id);
    return { ok: false, reason: 'unauthorized' };
  }
  const member = getMember(db, row.member_id);
  const home = member ? getHome(db, row.home_id) : null;
  if (!member || !home || member.home_id !== row.home_id) {
    db.prepare('DELETE FROM dashboard_sessions WHERE id = ?').run(row.id);
    return { ok: false, reason: 'unauthorized' };
  }
  if (member.role !== 'owner') return { ok: false, reason: 'owner_only' };
  return { ok: true, member, home, expires_at: row.expires_at };
}

/** End a session (logout). Unknown values are ignored. */
export function endSession(db, value) {
  if (typeof value !== 'string' || !TOKEN_RE.test(value)) return;
  db.prepare('DELETE FROM dashboard_sessions WHERE session_hash = ?').run(sessionHash(db, value));
}

// ---- the read model ----

/** Language codes someone in the home already uses: members (last detected and preferred) and invites. */
export function languagesInUse(db, homeId) {
  const used = new Set();
  for (const m of listMembers(db, homeId)) for (const code of [baseLang(m.lang), baseLang(m.preferred_lang)]) if (code) used.add(code);
  for (const i of listInvites(db, homeId)) if (i.lang) used.add(i.lang);
  return used;
}

/**
 * Everything the dashboard shows, in one object. Times are epoch milliseconds. Contacts are never part
 * of it, only hints.
 * @param {{homeId: string, memberId: string, now?: number, hiddenLangs?: string[], alwaysHide?: boolean}} opts
 */
export function homeSnapshot(db, { homeId, memberId, now = Date.now(), hiddenLangs = [], alwaysHide = false }) {
  const home = getHome(db, homeId);
  const me = getMember(db, memberId);
  const names = memberNames(db, homeId);
  const members = listMembers(db, homeId).map((m) => ({
    id: m.id,
    display_name: names.get(m.id), // what to show: the name, or "Member N"; two equal names carry the member's number
    name: m.display_name ?? null, // the name itself, as it was given (null when there is none), for the edit field
    number: m.number,
    hint: m.hint ?? null,
    role: m.role,
    lang: m.lang ?? null,
    preferred_lang: m.preferred_lang ?? null,
    joined_at: m.joined_at,
    can_delete: canDelete(m), // what this person may do (the owner always may both); only the owner's session ever reads this
    can_erase: canErase(m),
  }));
  const invites = listInvites(db, homeId).map(inviteView);
  // Only the things this member may see: a present kept secret from them is not in the list at all, and has no photo.
  const kept = lazyMembers(db, homeId);
  const items = db
    .prepare(
      `SELECT i.id, i.home_id, i.name, i.place, i.description, i.added_by, i.updated_at, i.held_by, i.held_since, i.count,
              i.secret, i.secret_until, i.photo_id, (p.id IS NOT NULL) AS has_photo
       FROM items i LEFT JOIN photos p ON p.id = i.photo_id AND p.home_id = i.home_id
       WHERE i.home_id = ? AND i.deleted_at IS NULL ORDER BY i.updated_at DESC, i.rowid DESC`,
    )
    .all(homeId)
    .filter((r) => canSee(kept, r, memberId, now))
    .slice(0, CATALOG_LIMIT)
    .map((r) => ({
      id: r.id,
      name: r.name,
      place: r.place,
      description: r.description,
      has_photo: Boolean(r.has_photo) && !photoShowsHidden(db, homeId, r.photo_id, memberId, now, kept),
      saved_by: names.get(r.added_by) || 'Someone',
      updated_at: r.updated_at,
      held_by: r.held_by ?? null,
      held_since: r.held_by ? (r.held_since ?? r.updated_at) : null,
      count: r.count ?? null,
      secret: stillSecret(kept, r, now) ? secretView(r, memberId, names) : null,
    }));
  return {
    home: { name: home.name ?? null, invite_code: home.invite_code },
    members,
    invites,
    requests: listJoinRequests(db, homeId, now),
    items,
    languages: languageOptions({ hidden: hiddenLangs, inUse: languagesInUse(db, homeId), alwaysHide }),
    me: { member_id: me.id, role: me.role },
  };
}

/**
 * What a page shows of a secret: who it is kept from (display names, empty = everyone else), the last secret day, and
 * whether the member who asks is the one who keeps it. Only ever built for a thing the member may see.
 */
function secretView(row, memberId, names) {
  const s = secretOf(row);
  return {
    from: Array.isArray(s.from) ? s.from.map((id) => names.get(id) || 'Someone') : [],
    until: row.secret_until ?? null,
    mine: s.by === memberId,
  };
}

/** An invite as the dashboard shows it. */
const inviteView = (i) => ({
  id: i.id,
  hint: i.hint,
  name: i.name ?? null,
  lang: i.lang,
  created_at: i.created_at,
  can_delete: i.can_delete !== 0,
  can_erase: i.can_erase === 1,
});

// ---- the owner's changes ----

/**
 * Add a contact in advance (see addInvite). Reasons: invalid_contact, invalid_lang, already_member,
 * too_many_invites.
 * @returns {{ok: true, invite: object} | {ok: false, reason: string}}
 */
export function addHomeInvite(db, { homeId, contact, lang, name = null, canDelete: del = true, canErase: erase = false, now = Date.now(), hash }) {
  if (!SUPPORTED_LANGS.includes(lang)) return { ok: false, reason: 'invalid_lang' };
  if (listInvites(db, homeId).length >= MAX_INVITES_PER_HOME) return { ok: false, reason: 'too_many_invites' };
  const added = addInvite(db, { homeId, contact, lang, name, canDelete: del, canErase: erase, now, hash });
  if (!added.ok) return added;
  const row = listInvites(db, homeId).find((i) => i.id === added.id);
  return { ok: true, invite: inviteView(row) };
}

export { removeInvite };

/** Set (or clear, with null) a member's default language. The member must be in this home. */
export function setHomeMemberLang(db, { homeId, memberId, lang }) {
  const row = db.prepare('SELECT id FROM members WHERE id = ? AND home_id = ?').get(memberId, homeId);
  if (!row) return { ok: false, reason: 'not_found' };
  return setMemberPreferredLang(db, memberId, lang);
}

/**
 * Set what a member of this home may do: `canDelete` (remove single things) and/or `canErase` (erase the whole
 * home). Reasons: `not_found`, `cannot_change_owner` (the owner always has both).
 */
export function setHomeMemberRights(db, { homeId, memberId, canDelete: del, canErase: erase }) {
  const row = db.prepare('SELECT id FROM members WHERE id = ? AND home_id = ?').get(memberId, homeId);
  if (!row) return { ok: false, reason: 'not_found' };
  const done = setMemberRights(db, memberId, { canDelete: del, canErase: erase });
  return done.ok ? { ok: true } : { ok: false, reason: done.reason === 'cannot_change_owner' ? 'cannot_change_owner' : 'not_found' };
}

/**
 * Set (or clear, with null) the name of a member of this home. The same rules as a name given in chat (one line, at
 * most 40 characters, not a number): reasons `invalid_name`, `not_found`.
 */
export function setHomeMemberName(db, { homeId, memberId, name }) {
  const row = db.prepare('SELECT id FROM members WHERE id = ? AND home_id = ?').get(memberId, homeId);
  if (!row) return { ok: false, reason: 'not_found' };
  const done = setMemberName(db, memberId, name);
  return done.ok ? { ok: true } : { ok: false, reason: done.reason === 'invalid_name' ? 'invalid_name' : 'not_found' };
}

/**
 * Delete an item of this home from the dashboard. It is a soft delete like the one in chat, but it is
 * not an undo step of the owner (their own last chat action stays undoable).
 */
export function deleteHomeItem(db, { homeId, ownerId, itemId, now = Date.now() }) {
  const done = deleteItem(db, { home: homeId, member: ownerId, viewer: ownerId, itemId, undo: undoGroup(), now });
  return done ? { ok: true } : { ok: false, reason: 'not_found' };
}

/**
 * Move an item from the live map. It is an ordinary move by the owner, so "undo" takes it back, here and in chat.
 * `from` is the place the page showed. When somebody moved the thing in the meantime nothing is changed and the answer
 * names where it is now: the last person to look must not silently win over the last person to carry it.
 * @returns {{ok: true, place: string} | {ok: false, reason: 'not_found'} | {ok: false, reason: 'place_changed', place: string}}
 */
export function moveHomeItem(db, { homeId, ownerId, itemId, place, from, now = Date.now() }) {
  return transaction(db, () => {
    const item = getItem(db, homeId, itemId, ownerId, now); // a secret kept from this member answers like an id that does not exist
    if (!item) return { ok: false, reason: 'not_found' };
    if (from !== undefined && from !== item.place) return { ok: false, reason: 'place_changed', place: item.place };
    const moved = moveItem(db, { home: homeId, member: ownerId, viewer: ownerId, itemId, newPlace: place, back: true, now });
    return moved ? { ok: true, place: moved.place } : { ok: false, reason: 'not_found' };
  });
}

/**
 * The stored photo of an item of this home, or null: `{id, path, mime}` (read it with readPhotoBytes from photo-files.js).
 * Null too when the viewer may not see the item, or when the photo is also the photo of a thing they may not see.
 */
export function photoOfItem(db, homeId, itemId, viewer, now = Date.now()) {
  const item = getItem(db, homeId, itemId, viewer, now);
  if (!item || !item.photo_id || photoShowsHidden(db, homeId, item.photo_id, viewer, now)) return null;
  const row = db
    .prepare(
      `SELECT p.id AS id, p.path AS path, p.mime AS mime FROM items i JOIN photos p ON p.id = i.photo_id AND p.home_id = i.home_id
       WHERE i.id = ? AND i.home_id = ? AND i.deleted_at IS NULL`,
    )
    .get(itemId, homeId);
  return row ? { id: row.id, path: row.path, mime: row.mime } : null;
}
