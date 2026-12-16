// Encryption at rest for user data (docs/PRIVACY.md).
//
// DATA_KEY is 32 random bytes (base64 or base64url). It lives only in the server environment, never in
// the database or the repo. Two sub keys are derived from it with HKDF, one for database fields and one
// for photo files, so a value made for one use is useless for the other.
//
// A sealed field is `enc1:` + base64url(iv | tag | ciphertext): AES-256-GCM, a fresh random 12 byte IV
// per value, the 16 byte tag checked on every read. The AAD is `<table>.<column>`, so a value that is
// copied into another column does not open. A photo file is iv | tag | ciphertext as raw bytes with the
// photo id as AAD.
//
// Reading is transparent: when a database is opened with a key, its statements decrypt every result
// column that comes from one of ENCRYPTED_COLUMNS (the column is found from the statement itself, so
// aliases, joins and SELECT * all work). Writing is explicit: the code that writes one of these columns
// passes the value through `seal(db, 'table.column', value)`. A value that does not start with `enc1:`
// is read as plain text, so old rows and a server without a key keep working.
//
// Nothing in this file ever prints a key, a plain value or a sealed value.
import crypto from 'node:crypto';

export const SEALED_PREFIX = 'enc1:';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const FIELD_INFO = 'field-encryption-v1';
const PHOTO_INFO = 'photo-encryption-v1';

/**
 * Every column that holds something a person typed or a contact id, by table. The write sites seal these
 * and the read side opens them. (Photo files are separate: src/core/photo-files.js.)
 */
export const ENCRYPTED_COLUMNS = Object.freeze({
  items: Object.freeze(['name', 'description', 'place', 'tags', 'seasonal', 'held_by', 'secret']),
  item_history: Object.freeze(['from_place', 'to_place']),
  members: Object.freeze(['chat_id', 'display_name', 'hint']),
  invites: Object.freeze(['name', 'hint']),
  join_requests: Object.freeze(['chat_id', 'hint']),
  home_groups: Object.freeze(['chat_id']),
  homes: Object.freeze(['name']),
  pending: Object.freeze(['payload']),
  undo_log: Object.freeze(['inverse', 'summary']),
  turns: Object.freeze(['text']),
  move_boxes: Object.freeze(['name', 'room', 'back']),
});

/** The meta row that proves which key the data was sealed with (a known marker, sealed). */
export const KEY_CHECK_NAME = 'data_key_check';
export const KEY_CHECK_VALUE = 'wheres-it-data-key-check-v1';
/** Secrets kept in the meta table (the sender salt) are sealed too, with the row name in the AAD. */
export const metaAad = (name) => `meta.value.${name}`;
export const KEY_CHECK_AAD = 'meta.data_key_check';

/** Errors of this module carry a string `code` and a message that never holds a key or a value. */
export class DataKeyError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'DataKeyError';
    this.code = code;
  }
}

const KEY_SHAPE = /^[A-Za-z0-9+/_-]{43}=?$/;

/**
 * The key bytes from a DATA_KEY value: 32 random bytes as base64 (44 characters) or base64url (43).
 * Empty or missing is "no key" (null). Anything else is an error; the message never holds the value.
 * @param {unknown} value
 * @returns {Buffer | null}
 */
export function parseDataKey(value) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const bad = () =>
    new DataKeyError(
      'DATA_KEY_INVALID',
      'DATA_KEY is not valid: it must be 32 random bytes as base64 or base64url (44 or 43 characters). Make one with: node scripts/new-data-key.mjs',
    );
  if (!KEY_SHAPE.test(text)) throw bad();
  const bytes = Buffer.from(text.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
  if (bytes.length !== 32) throw bad();
  if (new Set(bytes).size < 8) {
    throw new DataKeyError('DATA_KEY_INVALID', 'DATA_KEY looks like a placeholder, not random bytes. Make one with: node scripts/new-data-key.mjs');
  }
  return bytes;
}

/** The key from the environment (null when DATA_KEY is empty or unset). Throws DataKeyError when malformed. */
export const dataKeyFromEnv = (env = process.env) => parseDataKey(env.DATA_KEY);

const derive = (root, info) => Buffer.from(crypto.hkdfSync('sha256', root, Buffer.alloc(0), info, 32));

function encryptBytes(key, aad, plain) {
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]);
}

function decryptBytes(key, aad, packed, what) {
  const fail = () => new DataKeyError('DECRYPT_FAILED', `could not decrypt ${what} (wrong key, or the stored data was changed)`);
  if (!Buffer.isBuffer(packed) || packed.length < IV_BYTES + TAG_BYTES) throw fail();
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, packed.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES });
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(packed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(packed.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]);
  } catch {
    throw fail();
  }
}

/**
 * The sealing functions for one key.
 * @param {Buffer} rootKey 32 bytes from parseDataKey
 */
export function createFieldCrypto(rootKey) {
  const fieldKey = derive(rootKey, FIELD_INFO);
  const photoKey = derive(rootKey, PHOTO_INFO);
  return Object.freeze({
    /** Text to `enc1:...`. `aad` is `<table>.<column>`. */
    seal: (aad, text) => SEALED_PREFIX + encryptBytes(fieldKey, aad, Buffer.from(String(text), 'utf8')).toString('base64url'),
    /** `enc1:...` back to the text. Throws DataKeyError DECRYPT_FAILED for a wrong key, another column or a changed byte. */
    open(aad, sealed) {
      const packed = Buffer.from(String(sealed).slice(SEALED_PREFIX.length), 'base64url');
      return decryptBytes(fieldKey, aad, packed, `a value of ${aad}`).toString('utf8');
    },
    /** A photo file: iv | tag | ciphertext, the photo id as AAD. */
    sealBytes: (photoId, bytes) => encryptBytes(photoKey, String(photoId), Buffer.from(bytes)),
    openBytes: (photoId, packed) => decryptBytes(photoKey, String(photoId), packed, 'a photo'),
  });
}

export const isSealed = (value) => typeof value === 'string' && value.startsWith(SEALED_PREFIX);

// ---- the crypto context of a database ----

const CTX = Symbol.for('wheres-it.db-crypto');

/** Attach the context made by store.openDb: `{fc, prepare}` (`fc` is null without a key, `prepare` is the raw one). */
export function attachCrypto(db, ctx) {
  db[CTX] = ctx;
}

/** The context of a database, or null for one that was not opened by openDb. Works through the default db proxy too. */
export const cryptoOf = (db) => (db && db[CTX]) || null;

/** True when this database seals its fields (a key was given when it was opened). */
export const isEncrypted = (db) => Boolean(cryptoOf(db)?.fc);

/**
 * The value to store for one of the encrypted columns. Without a key, or for null and the empty string
 * (nothing to protect), the value is returned as it is.
 * @param {object} db
 * @param {string} column `<table>.<column>` as in ENCRYPTED_COLUMNS
 */
export function seal(db, column, value) {
  const fc = cryptoOf(db)?.fc;
  if (!fc || value === null || value === undefined || value === '') return value;
  return fc.seal(column, value);
}

/** The reverse of seal for a value read from the meta table: `enc1:` values are opened, anything else is returned as it is. */
export function open(db, column, value) {
  if (!isSealed(value)) return value;
  const fc = cryptoOf(db)?.fc;
  if (!fc) throw new DataKeyError('DATA_KEY_MISSING', 'a stored value is encrypted but DATA_KEY is not set');
  return fc.open(column, value);
}

// ---- transparent reading ----

/** For one statement: result column name -> `<table>.<column>`, only for columns that come from ENCRYPTED_COLUMNS. */
function openPlan(statement) {
  const plan = new Map();
  for (const c of statement.columns()) {
    if (c.database === 'main' && c.table && ENCRYPTED_COLUMNS[c.table]?.includes(c.column)) plan.set(c.name, `${c.table}.${c.column}`);
  }
  return plan;
}

function decryptingStatement(statement, fc) {
  let plan = null;
  const fix = (row) => {
    if (!row) return row;
    plan ??= openPlan(statement);
    for (const [name, aad] of plan) if (isSealed(row[name])) row[name] = fc.open(aad, row[name]);
    return row;
  };
  return new Proxy(statement, {
    get(target, prop) {
      if (prop === 'get') return (...args) => fix(target.get(...args));
      if (prop === 'all') return (...args) => target.all(...args).map(fix);
      if (prop === 'iterate') {
        return function* (...args) {
          for (const row of target.iterate(...args)) yield fix(row);
        };
      }
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Make every statement of this database decrypt the sealed values it returns. Needs `StatementSync.columns()`
 * (Node 22.16 or newer); an older Node is refused with a clear message instead of running half protected.
 */
export function installReadDecryption(db, fc) {
  const rawPrepare = db.prepare.bind(db);
  if (typeof rawPrepare('SELECT 1').columns !== 'function') {
    throw new DataKeyError('NODE_TOO_OLD', 'DATA_KEY needs Node 22.16 or newer (statement.columns() is missing in this Node).');
  }
  db.prepare = (sql) => decryptingStatement(rawPrepare(sql), fc);
  return rawPrepare;
}
