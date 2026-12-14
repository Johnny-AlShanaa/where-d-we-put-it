// One-time codes and tokens: random values and the keyed hash that is stored in their place.
// Nothing that grants access (a 4-digit join code, a dashboard token, a session) is ever stored as it is.
import crypto from 'node:crypto';
import { getSecret } from '../store.js';

const keys = new WeakMap();

/** The server key: TURNS_SALT, else a random one kept in the database (same source as the sender hash). */
function keyFor(db) {
  let key = keys.get(db);
  if (!key) {
    key = process.env.TURNS_SALT || getSecret(db, 'sender_salt');
    keys.set(db, key);
  }
  return key;
}

/**
 * HMAC-SHA256 of `value` under the server key, separated by `purpose` so a hash made for one use is
 * useless for another (a session hash is never a valid token hash).
 */
export function keyedHash(db, purpose, value) {
  return crypto.createHmac('sha256', keyFor(db)).update(`${purpose}\u0000${value}`).digest('hex');
}

/** 32 random bytes as base64url (43 characters): magic link tokens and session values. */
export const newToken = () => crypto.randomBytes(32).toString('base64url');

/** What a well-formed token looks like (checked before anything is hashed or looked up). */
export const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

/** Constant-time comparison of two hex strings. */
export function sameHash(a, b) {
  const x = Buffer.from(String(a), 'utf8');
  const y = Buffer.from(String(b), 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
