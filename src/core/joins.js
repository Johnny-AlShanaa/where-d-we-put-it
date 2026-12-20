// Joining a home needs the owner's approval. A typed invite code alone never moves anyone.
//
//   JOIN <CODE>  ->  a join request (status "pending") and a one-time 4-digit code. The owner is told
//                    in their own chat; the requester is told to ask the owner for the code.
//   4 digits     ->  right and in time: the requester joins ("approved"). Wrong: attempts + 1, and the
//                    third wrong one locks the request ("locked", no new request for an hour).
//   late         ->  "expired". The owner can also approve or deny from the dashboard ("approved", "denied").
//
// Limits: 5 wrong home codes per sender per hour (then the code is not even looked up), 3 new requests per
// requester per hour (whatever home they ask), 10 owner notifications per home per hour (so one person cannot
// use up what the others need), one open request per sender and home.
// Every function takes the database first, is synchronous and never logs. Only the keyed hash of the
// 4-digit code is stored.
import crypto from 'node:crypto';
import { transaction } from '../store.js';
import { findHomeByCode, getHome, getMember, getMemberBySender, getOwner, leftBehind, moveMemberToHome } from './homes.js';
import { keyedHash, sameHash } from './secrets.js';
import { seal } from './crypto.js';

export const HOUR_MS = 60 * 60 * 1000;
export const JOIN_TTL_MS = 15 * 60 * 1000;
export const MAX_PIN_ATTEMPTS = 3;
export const LOCK_MS = HOUR_MS;
export const MAX_BAD_CODES_PER_HOUR = 5;
export const MAX_REQUESTS_PER_SENDER_PER_HOUR = 3;
export const MAX_OWNER_NOTICES_PER_HOUR = 10;
/** After a request ran out, a 4-digit message from that sender still gets the "expired" answer for this long. */
export const EXPIRED_ANSWER_MS = HOUR_MS;
/** The dashboard lists requests created within this time, and older rows are deleted. */
export const REQUEST_LIST_MS = 24 * HOUR_MS;
export const REQUEST_KEEP_MS = 7 * 24 * HOUR_MS;

/** A fresh one-time code: 4 digits, leading zeros kept. */
export const newPin = () => String(crypto.randomInt(0, 10000)).padStart(4, '0');

/** What is stored in place of a 4-digit code. The request id is part of it, so one code is useless on another request. */
export const pinHash = (db, requestId, pin) => keyedHash(db, 'join-pin', `${requestId}:${pin}`);

/** The status a person sees: a pending request past its expiry is "expired" even before anything wrote that down. */
export function effectiveStatus(row, now) {
  return row.status === 'pending' && now >= row.expires_at ? 'expired' : row.status;
}

/** A request as the dashboard shows it: never the code or its hash. Times are epoch milliseconds. */
export function publicRequest(row, now) {
  return { id: row.id, hint: row.hint || '', created_at: row.created_at, expires_at: row.expires_at, status: effectiveStatus(row, now) };
}

/** Add a request row. Used for real requests and for the web sandbox's sample ones. */
export function insertRequest(db, { id = crypto.randomUUID(), homeId, senderHash, chatId = null, hint = '', pin, createdAt, status = 'pending', attempts = 0, expiresAt, cooldownUntil = null, resolvedAt = null }) {
  db.prepare(
    `INSERT INTO join_requests (id, home_id, sender_hash, chat_id, hint, code_hash, created_at, expires_at, attempts, status, cooldown_until, resolved_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(id, homeId, senderHash, seal(db, 'join_requests.chat_id', chatId || null), seal(db, 'join_requests.hint', hint), pinHash(db, id, pin), createdAt, expiresAt ?? createdAt + JOIN_TTL_MS, attempts, status, cooldownUntil, resolvedAt);
  return id;
}

/**
 * The first step: someone typed `JOIN <code>`. Never moves anyone.
 * @param {object} db
 * @param {{member: {id: string}, code: string, hint?: string, chatId?: string | null, now?: number, leaveBehindOk?: boolean}} opts
 *   `leaveBehindOk`: the member has been told what they leave behind and said yes (see `confirm_leave` below).
 * @returns {{status: 'throttled'} | {status: 'not_found'} | {status: 'already', home: object} |
 *   {status: 'cooldown', reason: 'locked' | 'denied', home: object} | {status: 'pending', home: object} |
 *   {status: 'owner_unreachable', home: object} | {status: 'requester_busy', home: object} |
 *   {status: 'owner_busy', home: object} |
 *   {status: 'confirm_leave', home: object, left: number} |
 *   {status: 'created', home: object, owner: object, requester: object, request: object, pin: string}}
 *   `confirm_leave`: the member is the only one in a home with `left` saved things, and moving would leave them
 *   where nobody can reach them. Nothing was written: the caller asks, and calls again with `leaveBehindOk` on a yes.
 *   `requester` is the member who asked (the owner's notice names them when they have a name).
 *   `pin` (the plain 4 digits) is only ever in this return value, for the message to the owner.
 */
export function requestJoin(db, { member, code, hint = '', chatId = null, now = Date.now(), leaveBehindOk = false }) {
  return transaction(db, () => {
    const current = getMember(db, typeof member === 'string' ? member : member.id);
    if (!current) throw new Error('unknown member');
    const hourAgo = now - HOUR_MS;

    // Guessing protection first: a sender with too many wrong codes does not get a lookup at all.
    const failures = db.prepare('SELECT COUNT(*) AS n FROM join_failures WHERE sender_hash = ? AND at > ?').get(current.sender_hash, hourAgo).n;
    if (failures >= MAX_BAD_CODES_PER_HOUR) return { status: 'throttled' };

    const home = findHomeByCode(db, code);
    if (!home) {
      db.prepare('DELETE FROM join_failures WHERE at <= ?').run(hourAgo);
      db.prepare('INSERT INTO join_failures (sender_hash, at) VALUES (?, ?)').run(current.sender_hash, now);
      return { status: 'not_found' };
    }
    if (home.id === current.home_id) return { status: 'already', home };

    // A locked or denied sender waits an hour before asking this home again.
    const cooling = db
      .prepare(
        `SELECT status FROM join_requests WHERE sender_hash = ? AND home_id = ? AND cooldown_until > ?
         ORDER BY cooldown_until DESC LIMIT 1`,
      )
      .get(current.sender_hash, home.id, now);
    if (cooling) return { status: 'cooldown', reason: cooling.status === 'locked' ? 'locked' : 'denied', home };

    // One open request per sender and home: a repeat only reminds the requester.
    const open = db.prepare(`SELECT * FROM join_requests WHERE sender_hash = ? AND home_id = ? AND status = 'pending'`).get(current.sender_hash, home.id);
    if (open) {
      if (open.expires_at > now) return { status: 'pending', home };
      db.prepare(`UPDATE join_requests SET status = 'expired', resolved_at = ? WHERE id = ?`).run(now, open.id);
    }

    const owner = getOwner(db, home.id);
    if (!owner?.chat_id) return { status: 'owner_unreachable', home };

    // A person who keeps asking is stopped first, by their own count; the higher count of the home only matters
    // when many different people ask, and never because of one.
    const own = db.prepare('SELECT COUNT(*) AS n FROM join_requests WHERE sender_hash = ? AND created_at > ?').get(current.sender_hash, hourAgo).n;
    if (own >= MAX_REQUESTS_PER_SENDER_PER_HOUR) return { status: 'requester_busy', home };
    const notices = db.prepare('SELECT COUNT(*) AS n FROM join_requests WHERE home_id = ? AND created_at > ?').get(home.id, hourAgo).n;
    if (notices >= MAX_OWNER_NOTICES_PER_HOUR) return { status: 'owner_busy', home };

    // Last, once nothing else refuses: a person who is alone in a home with saved things is told what they leave behind first.
    if (!leaveBehindOk) {
      const left = leftBehind(db, current);
      if (left > 0) return { status: 'confirm_leave', home, left };
    }

    // A sender has one open request at a time: asking another home replaces the older question.
    db.prepare(`UPDATE join_requests SET status = 'expired', resolved_at = ? WHERE sender_hash = ? AND status = 'pending'`).run(now, current.sender_hash);
    db.prepare('DELETE FROM join_requests WHERE created_at < ?').run(now - REQUEST_KEEP_MS);

    const pin = newPin();
    const id = insertRequest(db, { homeId: home.id, senderHash: current.sender_hash, chatId, hint, pin, createdAt: now });
    return { status: 'created', home, owner, requester: current, request: db.prepare('SELECT * FROM join_requests WHERE id = ?').get(id), pin };
  });
}

/** Mark a request approved and move the requester into its home. Runs inside the caller's transaction. */
function completeApproval(db, request, now) {
  const requester = getMemberBySender(db, request.sender_hash);
  const home = getHome(db, request.home_id);
  if (!requester || !home) {
    db.prepare(`UPDATE join_requests SET status = 'expired', resolved_at = ? WHERE id = ?`).run(now, request.id);
    return { ok: false, reason: 'gone' };
  }
  // Things saved after the request was made were never part of the question "leave them behind?": the request ends
  // and the person asks again (and is asked then). This covers the code and the dashboard.
  if (leftBehind(db, requester, { since: request.created_at }) > 0) {
    db.prepare(`UPDATE join_requests SET status = 'expired', resolved_at = ? WHERE id = ?`).run(now, request.id);
    return { ok: false, reason: 'left_behind' };
  }
  const moved = moveMemberToHome(db, requester, home, { now });
  db.prepare(`UPDATE join_requests SET status = 'approved', resolved_at = ? WHERE id = ?`).run(now, request.id);
  return { ok: true, member: moved.member, home, owner: getOwner(db, home.id), hint: request.hint, name: moved.member?.display_name ?? null, already: moved.already };
}

/**
 * The second step: a message that is 4 digits (or `JOIN 1234`). Only a sender with a relevant request
 * is affected; for everyone else this returns null and the message goes the normal way.
 * @returns {null | {status: 'joined', member: object, home: object, owner: object | null, hint: string, name: string | null} |
 *   {status: 'wrong', left: number} | {status: 'locked'} | {status: 'expired'}}
 */
export function verifyJoinPin(db, { member, pin, now = Date.now() }) {
  return transaction(db, () => {
    const current = getMember(db, typeof member === 'string' ? member : member.id);
    if (!current) return null;
    const request = db.prepare('SELECT * FROM join_requests WHERE sender_hash = ? ORDER BY created_at DESC, rowid DESC LIMIT 1').get(current.sender_hash);
    if (!request) return null;

    if (request.status === 'pending') {
      if (now >= request.expires_at) {
        db.prepare(`UPDATE join_requests SET status = 'expired', resolved_at = ? WHERE id = ?`).run(now, request.id);
        return now - request.expires_at <= EXPIRED_ANSWER_MS ? { status: 'expired' } : null;
      }
      if (sameHash(pinHash(db, request.id, pin), request.code_hash)) {
        const done = completeApproval(db, request, now);
        return done.ok ? { status: 'joined', member: done.member, home: done.home, owner: done.owner, hint: done.hint, name: done.name } : { status: 'expired' };
      }
      const attempts = request.attempts + 1;
      if (attempts >= MAX_PIN_ATTEMPTS) {
        db.prepare(`UPDATE join_requests SET attempts = ?, status = 'locked', cooldown_until = ?, resolved_at = ? WHERE id = ?`).run(attempts, now + LOCK_MS, now, request.id);
        return { status: 'locked' };
      }
      db.prepare('UPDATE join_requests SET attempts = ? WHERE id = ?').run(attempts, request.id);
      return { status: 'wrong', left: MAX_PIN_ATTEMPTS - attempts };
    }
    if (request.status === 'locked' && request.cooldown_until > now) return { status: 'locked' };
    if (request.status === 'expired' && request.expires_at <= now && now - request.expires_at <= EXPIRED_ANSWER_MS) return { status: 'expired' };
    return null;
  });
}

/** True while this member has a join request that waits for its code and has not run out. */
export function hasOpenJoinRequest(db, member, now = Date.now()) {
  const current = getMember(db, typeof member === 'string' ? member : member.id);
  if (!current) return false;
  return Boolean(db.prepare(`SELECT 1 FROM join_requests WHERE sender_hash = ? AND status = 'pending' AND expires_at > ?`).get(current.sender_hash, now));
}

// ---- the owner's side (dashboard) ----

/** The requests of a home created in the last 24 hours, newest first, as the dashboard shows them. */
export function listJoinRequests(db, homeId, now = Date.now()) {
  return db
    .prepare('SELECT * FROM join_requests WHERE home_id = ? AND created_at > ? ORDER BY created_at DESC, rowid DESC')
    .all(homeId, now - REQUEST_LIST_MS)
    .map((row) => publicRequest(row, now));
}

function ownRequest(db, homeId, requestId) {
  if (typeof requestId !== 'string') return null;
  return db.prepare('SELECT * FROM join_requests WHERE id = ? AND home_id = ?').get(requestId, homeId) ?? null;
}

/**
 * The owner approves a request from the dashboard: the requester joins now.
 * @returns {{ok: false, reason: 'not_found'} | {ok: false, reason: 'not_pending', status: string} |
 *   {ok: true, request: object, member: object, home: object, owner: object | null, hint: string, name: string | null}}
 */
export function approveJoinRequest(db, { homeId, requestId, now = Date.now() }) {
  return transaction(db, () => {
    const request = ownRequest(db, homeId, requestId);
    if (!request) return { ok: false, reason: 'not_found' };
    const status = effectiveStatus(request, now);
    if (status !== 'pending') return { ok: false, reason: 'not_pending', status };
    const done = completeApproval(db, request, now);
    if (!done.ok) return { ok: false, reason: 'not_pending', status: 'expired' };
    return { ok: true, request: publicRequest({ ...request, status: 'approved' }, now), member: done.member, home: done.home, owner: done.owner, hint: done.hint, name: done.name };
  });
}

/**
 * The owner denies a request from the dashboard. The sender may not ask this home again for an hour.
 * @returns {{ok: false, reason: 'not_found'} | {ok: false, reason: 'not_pending', status: string} |
 *   {ok: true, request: object, requester: object | null}}
 */
export function denyJoinRequest(db, { homeId, requestId, now = Date.now() }) {
  return transaction(db, () => {
    const request = ownRequest(db, homeId, requestId);
    if (!request) return { ok: false, reason: 'not_found' };
    const status = effectiveStatus(request, now);
    if (status !== 'pending') return { ok: false, reason: 'not_pending', status };
    db.prepare(`UPDATE join_requests SET status = 'denied', cooldown_until = ?, resolved_at = ? WHERE id = ?`).run(now + LOCK_MS, now, request.id);
    return { ok: true, request: publicRequest({ ...request, status: 'denied' }, now), requester: getMemberBySender(db, request.sender_hash) };
  });
}

/**
 * Change the state of a pending request without moving anyone and without any message. Only the web
 * sandbox uses this, for its sample requests (nobody real is behind them).
 * @param {'approved' | 'denied'} status
 */
export function settleSampleRequest(db, { homeId, requestId, status, now = Date.now() }) {
  return transaction(db, () => {
    const request = ownRequest(db, homeId, requestId);
    if (!request) return { ok: false, reason: 'not_found' };
    const current = effectiveStatus(request, now);
    if (current !== 'pending') return { ok: false, reason: 'not_pending', status: current };
    db.prepare('UPDATE join_requests SET status = ?, resolved_at = ? WHERE id = ?').run(status, now, request.id);
    return { ok: true, request: publicRequest({ ...request, status }, now) };
  });
}
