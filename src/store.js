// SQLite storage (node:sqlite, built into Node 22). Linq deletes message content after 24 h,
// so everything we need later is kept here.
//
// `openDb(path)` creates or migrates the whole schema (docs/ARCHITECTURE.md, "Data model").
// `db` is the default database at DATA_DIR/app.db. It opens lazily on first use, so importing
// this module (for example from tests that only need `openDb(':memory:')`) never touches the disk.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { hiddenScriptMatcher } from './privacy.js';
import { attachCrypto, createFieldCrypto, dataKeyFromEnv, installReadDecryption, metaAad, open, parseDataKey, seal } from './core/crypto.js';
import { protectDatabase, verifyKey } from './core/protect.js';

export const DATA_DIR = path.resolve(process.env.DATA_DIR || './data');

// How many of the newest turns the public mirror looks through to find the ones it may show.
const MIRROR_SCAN_ROWS = 50;
// GET /api/turns gives 5 turns, the number the challenge asks for. Our page asks for 6 (`?limit=6`): three questions with
// their answers. Nobody gets more than that.
const MIRROR_TURNS = 5;
const MIRROR_TURNS_MAX = 6;
// Turns written in these Unicode scripts (MIRROR_HIDDEN_SCRIPTS, comma separated) stay stored but are not mirrored.
const hiddenFromMirror = hiddenScriptMatcher(process.env.MIRROR_HIDDEN_SCRIPTS);

const SCHEMA_VERSION = 3; // 2: members.preferred_lang and the invites table. 3: members.hint, join requests, dashboard tokens and sessions

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS processed_events (
    event_id TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    who TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    text TEXT NOT NULL DEFAULT '',
    media INTEGER NOT NULL DEFAULT 0,
    public INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS homes (
    id TEXT PRIMARY KEY,
    name TEXT,
    invite_code TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS members (
    id TEXT PRIMARY KEY,
    home_id TEXT NOT NULL,
    sender_hash TEXT NOT NULL UNIQUE,
    chat_id TEXT,
    display_name TEXT,
    role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
    lang TEXT,
    preferred_lang TEXT,
    joined_at INTEGER NOT NULL,
    hint TEXT,
    number INTEGER,
    name_ask INTEGER,
    can_delete INTEGER NOT NULL DEFAULT 1,
    can_erase INTEGER NOT NULL DEFAULT 0,
    card_shared_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS members_home ON members (home_id);

  CREATE TABLE IF NOT EXISTS invites (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    home_id TEXT NOT NULL,
    sender_hash TEXT NOT NULL UNIQUE,
    lang TEXT NOT NULL,
    name TEXT,
    hint TEXT NOT NULL DEFAULT '',
    created_at INTEGER NOT NULL,
    can_delete INTEGER NOT NULL DEFAULT 1,
    can_erase INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX IF NOT EXISTS invites_home ON invites (home_id);

  -- Someone asks to join a home with its invite code. Only the hash of the one-time 4-digit code is kept.
  CREATE TABLE IF NOT EXISTS join_requests (
    id TEXT PRIMARY KEY,
    home_id TEXT NOT NULL,
    sender_hash TEXT NOT NULL,
    chat_id TEXT,
    hint TEXT NOT NULL DEFAULT '',
    code_hash TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'expired', 'locked', 'denied')),
    cooldown_until INTEGER,
    resolved_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS join_requests_home ON join_requests (home_id, created_at);
  CREATE INDEX IF NOT EXISTS join_requests_sender ON join_requests (sender_hash, home_id);
  CREATE UNIQUE INDEX IF NOT EXISTS join_requests_open ON join_requests (sender_hash, home_id) WHERE status = 'pending';
  -- Wrong home codes typed by a sender (the guessing limit): one row per attempt.
  CREATE TABLE IF NOT EXISTS join_failures (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sender_hash TEXT NOT NULL,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS join_failures_sender ON join_failures (sender_hash, at);

  -- The owner's dashboard: one-time magic link tokens and the sessions they are exchanged for. Hashes only.
  CREATE TABLE IF NOT EXISTS dashboard_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    home_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS dashboard_tokens_home ON dashboard_tokens (home_id);
  CREATE TABLE IF NOT EXISTS dashboard_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    home_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    session_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS dashboard_sessions_home ON dashboard_sessions (home_id);

  -- The operator's stats page (ADMIN_NUMBERS): one-time magic link tokens and the sessions they are exchanged
  -- for. Hashes only, and no home or member: the page shows counts of the whole app. Created by SCHEMA (idempotent).
  CREATE TABLE IF NOT EXISTS admin_tokens (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    token_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    used_at INTEGER
  );
  CREATE TABLE IF NOT EXISTS admin_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_hash TEXT NOT NULL UNIQUE,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS items (
    id TEXT PRIMARY KEY,
    home_id TEXT NOT NULL,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    place TEXT NOT NULL,
    tags TEXT NOT NULL DEFAULT '[]',
    seasonal TEXT,
    photo_id TEXT,
    added_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    deleted_at INTEGER,
    held_by TEXT,
    held_since INTEGER,
    count INTEGER,
    secret TEXT,
    secret_until TEXT
  );
  CREATE INDEX IF NOT EXISTS items_home ON items (home_id, deleted_at);

  CREATE TABLE IF NOT EXISTS item_history (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    item_id TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('add', 'move', 'rename', 'delete', 'restore')),
    from_place TEXT,
    to_place TEXT,
    by_member TEXT,
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS item_history_item ON item_history (item_id);

  CREATE TABLE IF NOT EXISTS photos (
    id TEXT PRIMARY KEY,
    home_id TEXT NOT NULL,
    path TEXT NOT NULL,
    mime TEXT,
    size INTEGER,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS photos_home ON photos (home_id);

  CREATE TABLE IF NOT EXISTS pending (
    member_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK (kind IN ('need_place', 'confirm_forget')),
    payload TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL
  );

  -- The family's iMessage group chat: one group belongs to exactly one home. The chat id is sealed with the key, the
  -- keyed hash of it is what a group is looked up by (src/core/groups.js). Created by SCHEMA (idempotent).
  CREATE TABLE IF NOT EXISTS home_groups (
    chat_hash TEXT PRIMARY KEY,
    chat_id TEXT NOT NULL,
    home_id TEXT NOT NULL,
    linked_by TEXT,
    created_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS home_groups_home ON home_groups (home_id);

  CREATE TABLE IF NOT EXISTS undo_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    member_id TEXT NOT NULL,
    home_id TEXT NOT NULL,
    inverse TEXT NOT NULL,
    summary TEXT NOT NULL DEFAULT '',
    at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS undo_member ON undo_log (member_id);

  -- Reminders for things that are lent out (src/core/reminders.js): ids and times only, no text and no contact, so nothing to
  -- seal. sent_at is set when a reminder is taken for sending (before the send), so two servers never send it twice.
  -- Created by SCHEMA (idempotent), so an older database gets them when it is opened.
  CREATE TABLE IF NOT EXISTS reminders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    home_id TEXT NOT NULL,
    item_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    held_since INTEGER NOT NULL,
    due_at INTEGER NOT NULL,
    set_at INTEGER NOT NULL,
    kind INTEGER NOT NULL DEFAULT 1,
    tries INTEGER NOT NULL DEFAULT 0,
    sent_at INTEGER
  );
  CREATE INDEX IF NOT EXISTS reminders_due ON reminders (due_at) WHERE sent_at IS NULL; -- the timer's query, every minute: only what waits
  CREATE INDEX IF NOT EXISTS reminders_member ON reminders (member_id);
  CREATE TABLE IF NOT EXISTS reminders_off (
    member_id TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );

  -- Moving day (src/core/move.js): the boxes of a move in progress. What is in a box is not stored here: it is every
  -- saved thing whose place ends in the box's name. name, room and back are sealed with the key (back: JSON, which
  -- things were where before the last forward steps, so that a step can be taken back). Created by SCHEMA (idempotent).
  CREATE TABLE IF NOT EXISTS move_boxes (
    id TEXT PRIMARY KEY,
    home_id TEXT NOT NULL,
    name TEXT NOT NULL,
    room TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('planned', 'packed', 'arrived', 'unpacked')),
    fragile INTEGER NOT NULL DEFAULT 0,
    version INTEGER NOT NULL DEFAULT 1,
    by_member TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    back TEXT
  );
  CREATE INDEX IF NOT EXISTS move_boxes_home ON move_boxes (home_id);
`;

/** Column names of a table. */
function columnNames(d, table) {
  return d.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
}

/** Bring a database made by an older version up to date. Safe to run on every open. */
function migrate(d) {
  // v2: a member's default language (the invites table is created by SCHEMA, which is idempotent).
  if (!columnNames(d, 'members').includes('preferred_lang')) {
    d.exec('ALTER TABLE members ADD COLUMN preferred_lang TEXT');
  }
  // v3: a short display hint of a member's contact (member list, join requests). The join_requests,
  // join_failures, dashboard_tokens and dashboard_sessions tables are created by SCHEMA.
  if (!columnNames(d, 'members').includes('hint')) {
    d.exec('ALTER TABLE members ADD COLUMN hint TEXT');
  }
  // A member's number in the home ("Member 3"): given once and never changed when somebody else leaves. Older rows get
  // the number they were shown until now, their place in the order they joined.
  if (!columnNames(d, 'members').includes('number')) {
    d.exec('ALTER TABLE members ADD COLUMN number INTEGER');
    d.exec(`UPDATE members SET number = (SELECT COUNT(*) FROM members m WHERE m.home_id = members.home_id
      AND (m.joined_at < members.joined_at OR (m.joined_at = members.joined_at AND m.rowid <= members.rowid)))`);
  }
  // Whether the bot asked this member for their name: NULL never, a time (ms) while the question is open, 0 once it is over.
  if (!columnNames(d, 'members').includes('name_ask')) {
    d.exec('ALTER TABLE members ADD COLUMN name_ask INTEGER');
  }
  // What a member may do: delete single things (on by default, undo brings a thing back) and erase the whole home (off
  // by default). The owner has both whatever is stored. Rows made before this change get the defaults from the column
  // default, members and invites alike.
  for (const table of ['members', 'invites']) {
    if (!columnNames(d, table).includes('can_delete')) d.exec(`ALTER TABLE ${table} ADD COLUMN can_delete INTEGER NOT NULL DEFAULT 1`);
    if (!columnNames(d, table).includes('can_erase')) d.exec(`ALTER TABLE ${table} ADD COLUMN can_erase INTEGER NOT NULL DEFAULT 0`);
  }
  // When our contact card was last offered in this member's chat (ms, NULL never): at most once per 30 days. A time, not personal data.
  if (!columnNames(d, 'members').includes('card_shared_at')) {
    d.exec('ALTER TABLE members ADD COLUMN card_shared_at INTEGER');
  }
  // Data protection: only turns of the mirror line (MIRROR_NUMBERS) are public. Older rows stay hidden (0).
  // This column did not bump user_version: the check above is what decides, like the two before it.
  if (!columnNames(d, 'turns').includes('public')) {
    d.exec('ALTER TABLE turns ADD COLUMN public INTEGER NOT NULL DEFAULT 0');
  }
  // Item tracking: who has an item right now (free text, sealed with the key) and since when, and how many there
  // are. All three are NULL on every row that was saved before, which means "at its place" and "not counted".
  const itemColumns = columnNames(d, 'items');
  for (const [column, type] of [['held_by', 'TEXT'], ['held_since', 'INTEGER'], ['count', 'INTEGER']]) {
    if (!itemColumns.includes(column)) d.exec(`ALTER TABLE items ADD COLUMN ${column} ${type}`);
  }
  // A thing kept secret from somebody at home: who keeps it and from whom (JSON, sealed with the key) and the last day it
  // stays secret (a plain date, or NULL for until the member says so). NULL on every row saved before: not a secret.
  for (const [column, type] of [['secret', 'TEXT'], ['secret_until', 'TEXT']]) {
    if (!itemColumns.includes(column)) d.exec(`ALTER TABLE items ADD COLUMN ${column} ${type}`);
  }
}

/** The key for openDb: an explicit option (null for none, a DATA_KEY string or 32 bytes), else DATA_KEY from the environment. */
function keyFor(options) {
  if (!('dataKey' in options)) return dataKeyFromEnv();
  const k = options.dataKey;
  return Buffer.isBuffer(k) ? k : parseDataKey(k);
}

/**
 * Open (and create or migrate) a database.
 * With a DATA_KEY (from the environment, or `options.dataKey`) the user data in it is encrypted (src/core/crypto.js):
 * plain values from an older run are sealed now, new ones are sealed when they are written. A malformed key, a key
 * that does not belong to the data, or an encrypted database with no key is an error before anything is changed.
 * @param {string} [file] path to the database file, or ':memory:' for tests
 * @param {{dataKey?: string | Buffer | null}} [options] dataKey: null opens without a key whatever the environment says
 * @returns {DatabaseSync}
 */
export function openDb(file = path.join(DATA_DIR, 'app.db'), options = {}) {
  const key = keyFor(options); // a malformed key stops here, before the file is touched
  const inMemory = file === ':memory:';
  if (!inMemory) mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const d = new DatabaseSync(file);
  try {
    if (!inMemory) d.exec('PRAGMA journal_mode = WAL;');
    if (!inMemory) d.exec('PRAGMA busy_timeout = 3000;'); // the server and the invite tool share the file
    d.exec('PRAGMA secure_delete = ON;'); // deleted values are overwritten in the file, on every open
    const ctx = { fc: key ? createFieldCrypto(key) : null, prepare: d.prepare.bind(d) };
    attachCrypto(d, ctx);
    verifyKey(ctx);
    d.exec(SCHEMA);
    migrate(d);
    const { user_version: version } = d.prepare('PRAGMA user_version').get();
    if (version < SCHEMA_VERSION) d.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    protectDatabase(d, ctx, { inMemory, tx: transaction });
    if (ctx.fc) installReadDecryption(d, ctx.fc);
    return d;
  } catch (err) {
    try {
      d.close();
    } catch {
      // already closed
    }
    throw err;
  }
}

/** Open the default database now, so a bad DATA_KEY is a startup error and not a surprise at the first message. */
export function openDefaultDb() {
  return realDefaultDb();
}

let defaultDb = null;
function realDefaultDb() {
  if (!defaultDb) defaultDb = openDb();
  return defaultDb;
}

/** The default database. Opened on first use; behaves like a DatabaseSync. */
export const db = new Proxy(
  {},
  {
    get(_target, prop) {
      const real = realDefaultDb();
      const value = real[prop];
      return typeof value === 'function' ? value.bind(real) : value;
    },
  },
);

/** Run `fn` inside a transaction (joins the running one if there is one). Rolls back on throw. */
export function transaction(d, fn) {
  if (d.isTransaction) return fn();
  d.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    d.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      d.exec('ROLLBACK');
    } catch {
      // the transaction is already gone
    }
    throw err;
  }
}

/** A random secret that lives in the database (created on first use). Sealed with the key when there is one. */
export function getSecret(d, name) {
  const read = () => open(d, metaAad(name), d.prepare('SELECT value FROM meta WHERE key = ?').get(name)?.value);
  const existing = read();
  if (existing !== undefined) return existing;
  const value = crypto.randomBytes(32).toString('hex');
  d.prepare('INSERT OR IGNORE INTO meta (key, value) VALUES (?, ?)').run(name, seal(d, metaAad(name), value));
  return read();
}

// ---- event dedupe and the public turns log (default database) ----

let prepared = null;
function stmts() {
  if (!prepared) {
    const d = realDefaultDb();
    prepared = {
      insertEvent: d.prepare('INSERT OR IGNORE INTO processed_events (event_id, at) VALUES (?, ?)'),
      deleteEvent: d.prepare('DELETE FROM processed_events WHERE event_id = ?'),
    };
  }
  return prepared;
}

/** True the first time an event id is seen (Linq delivers at least once). */
export function firstTimeEvent(eventId) {
  if (!eventId) return true;
  return stmts().insertEvent.run(eventId, Date.now()).changes === 1;
}

/**
 * Forget an event id, so a delivery of the same event later is handled again. Only for an event whose handling failed
 * before any reply was sent (src/inbound.js): remembering it would turn a failure on our side into a message that is lost.
 */
export function forgetEvent(eventId) {
  if (!eventId) return;
  stmts().deleteEvent.run(eventId);
}

const turnStatements = new WeakMap();
function turnStmts(d) {
  let t = turnStatements.get(d);
  if (!t) {
    t = {
      insert: d.prepare('INSERT INTO turns (at, who, direction, text, media, public) VALUES (?, ?, ?, ?, ?, ?)'),
      lastPublic: d.prepare('SELECT at, who, direction, text, media FROM turns WHERE public = 1 ORDER BY id DESC LIMIT ?'),
    };
    turnStatements.set(d, t);
  }
  return t;
}

/**
 * Store one turn in `d`. Text must already be redacted, `who` must already be a pseudonym. `public` is true only for
 * a turn of the mirror line (MIRROR_NUMBERS, see src/core/numbers.js): only those are ever served as the mirror.
 * The text is sealed when the database has a key.
 */
export function insertTurn(d, { who, direction, text = '', media = 0, public: isPublic = false, at = Date.now() }) {
  turnStmts(d).insert.run(at, who, direction, seal(d, 'turns.text', text), media, isPublic ? 1 : 0);
}

/** Store one turn in the default database. */
export function logTurn(turn) {
  insertTurn(realDefaultDb(), turn);
}

/**
 * Hide the public turns of everyone who is not (or no longer) the demo phone. Run at startup, so a number that was
 * taken out of MIRROR_NUMBERS is gone from the mirror at once and not only when newer turns push it out.
 * @param {string[]} whos the pseudonyms that may stay public (none: everything is hidden)
 * @returns {number} how many turns were hidden
 */
export function hideOtherTurns(whos, d = realDefaultDb()) {
  const keep = whos.map(() => '?').join(', ');
  return Number(d.prepare(`UPDATE turns SET public = 0 WHERE public = 1${keep ? ` AND who NOT IN (${keep})` : ''}`).run(...whos).changes);
}

/** Turns are only a mirror and a debugging aid: they are deleted after this long. */
export const TURN_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const TURN_PURGE_EVERY_MS = 60 * 60 * 1000;

/** Delete turns older than the retention time. Returns how many rows went. Defaults to the default database. */
export function purgeOldTurns(d = realDefaultDb(), { now = Date.now(), maxAgeMs = TURN_RETENTION_MS } = {}) {
  return Number(d.prepare('DELETE FROM turns WHERE at < ?').run(now - maxAgeMs).changes);
}

/**
 * Purge once now and then at most once an hour for as long as the process runs. The timer does not keep the
 * process alive. A failed purge is ignored (the next round tries again); nothing is logged, there is nothing to say.
 * @returns {{stop: () => void}}
 */
export function startTurnRetention({ db: d = realDefaultDb(), everyMs = TURN_PURGE_EVERY_MS, now = Date.now, setTimer = setInterval, clearTimer = clearInterval } = {}) {
  const run = () => {
    try {
      purgeOldTurns(d, { now: now() });
    } catch {
      // try again at the next round
    }
  };
  run();
  const timer = setTimer(run, everyMs);
  timer?.unref?.();
  return { stop: () => clearTimer(timer) };
}

/**
 * The newest public turns of `d` for the mirror, newest first (a turn is public only when its sender is in
 * MIRROR_NUMBERS). Turns written in a script listed in MIRROR_HIDDEN_SCRIPTS are skipped (they stay in the
 * database), and so is a message whose answer is skipped: alone it looks like nobody answered it. More rows than
 * `limit` are read first, so the mirror still shows `limit` turns when enough of the recent ones may be shown.
 */
export function publicTurns(d, limit = MIRROR_TURNS) {
  const rows = turnStmts(d).lastPublic.all(Math.max(MIRROR_SCAN_ROWS, limit * 10));
  /** Messages in a row are answered by the replies in a row after them: all of those skipped, or (no reply yet) none. */
  const answerHidden = (i) => {
    let at = i; // rows are newest first, so the answers are before the question
    while (rows[at]?.direction === 'in' && rows[at].who === rows[i].who) at--;
    const answers = [];
    while (rows[at]?.direction === 'out' && rows[at].who === rows[i].who) answers.push(rows[at--]);
    return answers.length > 0 && answers.every((r) => hiddenFromMirror(r.text));
  };
  return rows
    .filter((r, i) => !hiddenFromMirror(r.text) && !(r.direction === 'in' && answerHidden(i)))
    .slice(0, limit)
    .map((r) => ({
      at: new Date(r.at).toISOString(),
      who: r.who,
      direction: r.direction,
      text: r.text,
      media: r.media,
    }));
}

/** The mirror of the default database: GET /api/turns, `asked` is its `limit` (1 to 6, anything else means 5). */
export function recentTurns(asked) {
  const limit = Number(asked);
  return publicTurns(realDefaultDb(), Number.isInteger(limit) && limit >= 1 && limit <= MIRROR_TURNS_MAX ? limit : MIRROR_TURNS);
}
