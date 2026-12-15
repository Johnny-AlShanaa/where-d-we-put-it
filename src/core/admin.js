// The operator's stats page, data side: who counts as an admin, the magic link token, the session, and the
// numbers. Every function takes the database first and is synchronous.
//
// The page shows COUNTS ONLY. Nothing in here ever selects an item name, a place, a description, a tag, a
// home name, an invite code, a display name, a hint, a chat id, a contact, a message text or a photo path.
// The queries use ids, timestamps, roles, statuses and language codes, and COUNT over them, so they also
// keep working when the text columns are stored encrypted.
//
// Admins are the contacts in ADMIN_NUMBERS (comma separated phone numbers or e-mail addresses). They are
// compared by the same keyed sender hash as every member, so a raw contact is never stored. A home whose
// owner is an admin is a test home: it is left out of every number and only counted.
import { transaction } from '../store.js';
import { baseLang } from '../lang.js';
import { normalizeContact, senderHasher } from './invites.js';
import { keyedHash, newToken, TOKEN_RE } from './secrets.js';

export const ADMIN_TOKEN_TTL_MS = 15 * 60 * 1000;
export const ADMIN_SESSION_TTL_MS = 2 * 60 * 60 * 1000;
export const ADMIN_MAX_OPEN_TOKENS = 5;

/** The words an admin texts to get the link: "admin" or "stats", any case, with trailing punctuation. */
export const ADMIN_RE = /^(?:admin|stats)[\s.!?,;:]*$/i;
export const isAdminCommand = (message) => ADMIN_RE.test(String(message ?? '').trim());

const tokenHash = (db, token) => keyedHash(db, 'admin-token', token);
const sessionHash = (db, value) => keyedHash(db, 'admin-session', value);

// ---- who is an admin ----

/**
 * The contacts of an ADMIN_NUMBERS value: comma (or semicolon, or line) separated, each one normalized
 * the way every sender is before hashing. Entries that are no phone number or e-mail are counted in
 * `ignored` (never returned, so a typo is not echoed anywhere).
 * @param {unknown} value
 * @returns {{contacts: string[], ignored: number}}
 */
export function parseAdminNumbers(value) {
  const contacts = [];
  let ignored = 0;
  for (const piece of String(value ?? '').split(/[,;\n]/)) {
    const raw = piece.trim();
    if (!raw) continue;
    const contact = normalizeContact(raw);
    if (!contact) ignored++;
    else if (!contacts.includes(contact)) contacts.push(contact);
  }
  return { contacts, ignored };
}

/**
 * The sender hashes of the admins (empty when the feature is off).
 * @param {object} db
 * @param {{numbers?: unknown, hash?: (sender: string) => string}} [opts] hash defaults to the server's sender hash
 * @returns {Set<string>}
 */
export function adminHashes(db, { numbers, hash } = {}) {
  const { contacts } = parseAdminNumbers(numbers);
  if (contacts.length === 0) return new Set();
  const h = hash ?? senderHasher(db);
  return new Set(contacts.map((contact) => h(contact)));
}

/** True when the admin feature is switched on: at least one valid contact in ADMIN_NUMBERS. */
export const adminEnabled = (numbers) => parseAdminNumbers(numbers).contacts.length > 0;

// ---- magic link tokens and sessions (hashes only, no home, no member) ----

/**
 * A one-time token for the admin link, valid 15 minutes. Only its hash is stored. At most
 * ADMIN_MAX_OPEN_TOKENS unused ones are kept (the oldest go first).
 * @returns {{token: string, expires_at: number}}
 */
export function createAdminToken(db, { now = Date.now() } = {}) {
  const token = newToken();
  transaction(db, () => {
    db.prepare('DELETE FROM admin_tokens WHERE expires_at <= ? OR used_at IS NOT NULL').run(now);
    db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(now);
    db.prepare('DELETE FROM admin_tokens WHERE id NOT IN (SELECT id FROM admin_tokens ORDER BY id DESC LIMIT ?)').run(ADMIN_MAX_OPEN_TOKENS - 1);
    db.prepare('INSERT INTO admin_tokens (token_hash, created_at, expires_at) VALUES (?, ?, ?)').run(tokenHash(db, token), now, now + ADMIN_TOKEN_TTL_MS);
  });
  return { token, expires_at: now + ADMIN_TOKEN_TTL_MS };
}

/**
 * Trade a token for a session (once). A used, expired, unknown or malformed token all give the same answer.
 * @returns {{ok: true, session: string, expires_at: number} | {ok: false, reason: 'invalid_token'}}
 */
export function exchangeAdminToken(db, token, { now = Date.now() } = {}) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return { ok: false, reason: 'invalid_token' };
  return transaction(db, () => {
    const row = db.prepare('SELECT * FROM admin_tokens WHERE token_hash = ?').get(tokenHash(db, token));
    if (!row || row.used_at !== null || row.expires_at <= now) return { ok: false, reason: 'invalid_token' };
    const used = db.prepare('UPDATE admin_tokens SET used_at = ? WHERE id = ? AND used_at IS NULL').run(now, row.id);
    if (used.changes !== 1) return { ok: false, reason: 'invalid_token' };
    const session = newToken();
    db.prepare('INSERT INTO admin_sessions (session_hash, created_at, expires_at) VALUES (?, ?, ?)').run(sessionHash(db, session), now, now + ADMIN_SESSION_TTL_MS);
    return { ok: true, session, expires_at: now + ADMIN_SESSION_TTL_MS };
  });
}

/** Is this cookie value a live admin session? An expired one is deleted. */
export function getAdminSession(db, value, { now = Date.now() } = {}) {
  if (typeof value !== 'string' || !TOKEN_RE.test(value)) return { ok: false, reason: 'unauthorized' };
  const row = db.prepare('SELECT * FROM admin_sessions WHERE session_hash = ?').get(sessionHash(db, value));
  if (!row) return { ok: false, reason: 'unauthorized' };
  if (row.expires_at <= now) {
    db.prepare('DELETE FROM admin_sessions WHERE id = ?').run(row.id);
    return { ok: false, reason: 'unauthorized' };
  }
  return { ok: true, expires_at: row.expires_at };
}

/** End a session (logout). Unknown values are ignored. */
export function endAdminSession(db, value) {
  if (typeof value !== 'string' || !TOKEN_RE.test(value)) return;
  db.prepare('DELETE FROM admin_sessions WHERE session_hash = ?').run(sessionHash(db, value));
}

// ---- Europe/Berlin calendar days ----

const BERLIN = 'Europe/Berlin';
const DAY_MS = 24 * 60 * 60 * 1000;
export const DAILY_DAYS = 14;

const berlinFormat = new Intl.DateTimeFormat('en-GB', {
  timeZone: BERLIN,
  hourCycle: 'h23',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
});

function berlinParts(ms) {
  const out = {};
  for (const p of berlinFormat.formatToParts(new Date(ms))) if (p.type !== 'literal') out[p.type] = Number(p.value);
  return out;
}

/** How far Berlin's wall clock is ahead of UTC at this instant, in milliseconds. */
function berlinOffset(ms) {
  const p = berlinParts(ms);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
}

/** The instant (epoch ms) at which the Berlin calendar day y-m-d starts. Two passes cover a clock change. */
function berlinDayStart(y, m, d) {
  const wall = Date.UTC(y, m - 1, d);
  return wall - berlinOffset(wall - berlinOffset(wall));
}

/**
 * The last `count` Berlin calendar days up to and including the one `now` is in, oldest first:
 * [{day: 'YYYY-MM-DD', start, end}], with `end` the start of the next day.
 */
export function berlinDays(now, count = DAILY_DAYS) {
  const today = berlinParts(now);
  const days = [];
  for (let back = count - 1; back >= 0; back--) {
    const date = new Date(Date.UTC(today.year, today.month - 1, today.day - back));
    const next = new Date(Date.UTC(today.year, today.month - 1, today.day - back + 1));
    const y = date.getUTCFullYear();
    const m = date.getUTCMonth() + 1;
    const d = date.getUTCDate();
    days.push({
      day: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      start: berlinDayStart(y, m, d),
      end: berlinDayStart(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate()),
    });
  }
  return days;
}

// ---- the numbers ----

const NOT_TEST = 'NOT IN (SELECT value FROM json_each(?))';
// The homes that count: every home but the test homes. Always bound to the JSON list of test home ids.
const REAL_HOMES = `SELECT id FROM homes WHERE id ${NOT_TEST}`;

const bucketOf = (n, edges) => edges.find(([, max]) => n <= max)[0];
const SIZE_EDGES = [['1', 1], ['2', 2], ['3-5', 5], ['6+', Infinity]];
const ITEM_EDGES = [['0', 0], ['1-5', 5], ['6-20', 20], ['21+', Infinity]];

function buckets(counts, edges) {
  const out = Object.fromEntries(edges.map(([label]) => [label, 0]));
  for (const n of counts) out[bucketOf(n, edges)]++;
  return out;
}

/**
 * Every number the stats page shows, from one pass over the database. Counts, day strings and language
 * codes only. `hashes` are the admin sender hashes (see adminHashes): homes they own are test homes.
 * @param {object} db
 * @param {{now?: number, hashes?: Set<string>}} [opts]
 */
export function adminStats(db, { now = Date.now(), hashes = new Set() } = {}) {
  const one = (sql, ...params) => db.prepare(sql).get(...params);
  const all = (sql, ...params) => db.prepare(sql).all(...params);

  // Test homes: the homes whose owner is an admin.
  const testIds = all(
    `SELECT DISTINCT m.home_id AS id FROM members m JOIN homes h ON h.id = m.home_id
     WHERE m.role = 'owner' AND m.sender_hash IN (SELECT value FROM json_each(?))`,
    JSON.stringify([...hashes]),
  ).map((r) => r.id);
  const T = JSON.stringify(testIds);

  const weekAgo = now - 7 * DAY_MS;
  const monthAgo = now - 30 * DAY_MS;

  // homes
  const total = one(`SELECT COUNT(*) AS n FROM homes WHERE id ${NOT_TEST}`, T).n;
  const storing = one(`SELECT COUNT(DISTINCT home_id) AS n FROM items WHERE deleted_at IS NULL AND home_id IN (${REAL_HOMES})`, T).n;
  const active = one(
    `SELECT COUNT(*) AS n FROM homes h WHERE h.id ${NOT_TEST} AND (
       EXISTS (SELECT 1 FROM items i WHERE i.home_id = h.id AND (i.updated_at >= ? OR i.deleted_at >= ?))
       OR EXISTS (SELECT 1 FROM item_history x JOIN items i ON i.id = x.item_id WHERE i.home_id = h.id AND x.at >= ?)
       OR EXISTS (SELECT 1 FROM members m WHERE m.home_id = h.id AND m.joined_at >= ?)
     )`,
    T,
    weekAgo,
    weekAgo,
    weekAgo,
    weekAgo,
  ).n;
  const sizes = all(
    `SELECT COUNT(m.id) AS n FROM homes h JOIN members m ON m.home_id = h.id WHERE h.id ${NOT_TEST} GROUP BY h.id`,
    T,
  ).map((r) => r.n);

  // people
  const people = one(`SELECT COUNT(*) AS n, SUM(role = 'member') AS joined FROM members WHERE home_id IN (${REAL_HOMES})`, T);
  const invitesOpen = one(`SELECT COUNT(*) AS n FROM invites WHERE home_id IN (${REAL_HOMES})`, T).n;

  // things
  const things = one(
    `SELECT COUNT(*) AS items, SUM(p.id IS NOT NULL) AS with_photo
     FROM items i LEFT JOIN photos p ON p.id = i.photo_id AND p.home_id = i.home_id
     WHERE i.deleted_at IS NULL AND i.home_id IN (${REAL_HOMES})`,
    T,
  );
  const photos = one(`SELECT COUNT(*) AS n FROM photos WHERE home_id IN (${REAL_HOMES})`, T).n;
  const perHome = all(
    `SELECT COUNT(i.id) AS n FROM homes h LEFT JOIN items i ON i.home_id = h.id AND i.deleted_at IS NULL
     WHERE h.id ${NOT_TEST} GROUP BY h.id`,
    T,
  ).map((r) => r.n);

  // join requests of the last 30 days, by the status a person would see (a pending one past its time is expired)
  const joins = { pending: 0, approved: 0, expired: 0, locked: 0, denied: 0 };
  for (const r of all(
    `SELECT CASE WHEN status = 'pending' AND expires_at <= ? THEN 'expired' ELSE status END AS s, COUNT(*) AS n
     FROM join_requests WHERE created_at >= ? AND home_id ${NOT_TEST} GROUP BY s`,
    now,
    monthAgo,
    T,
  )) {
    if (Object.hasOwn(joins, r.s)) joins[r.s] = r.n;
  }

  // languages: the base code of the last detected language, else the owner's default, else unknown
  const langCounts = new Map();
  for (const r of all(
    `SELECT lang, preferred_lang, COUNT(*) AS n FROM members WHERE home_id IN (${REAL_HOMES}) GROUP BY lang, preferred_lang`,
    T,
  )) {
    const code = baseLang(r.lang) ?? baseLang(r.preferred_lang) ?? 'unknown';
    langCounts.set(code, (langCounts.get(code) ?? 0) + r.n);
  }
  const languages = Object.fromEntries([...langCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])));

  // the last 14 Berlin days: the day of a row is the number of day starts (after the first) it has reached
  const days = berlinDays(now);
  const starts = days.slice(1).map((d) => d.start);
  const first = days[0].start;
  const end = days.at(-1).end;
  const dayOf = (col) => (starts.length ? starts.map(() => `(${col} >= ?)`).join(' + ') : '0');
  const daily = days.map(({ day }) => ({ day, new_homes: 0, items_added: 0, items_moved: 0, messages_in: 0, messages_out: 0 }));
  const fill = (rows, key) => {
    for (const r of rows) daily[r.d][key] += r.n;
  };

  fill(
    all(
      `SELECT ${dayOf('created_at')} AS d, COUNT(*) AS n FROM homes
       WHERE created_at >= ? AND created_at < ? AND id ${NOT_TEST} GROUP BY d`,
      ...starts,
      first,
      end,
      T,
    ),
    'new_homes',
  );
  for (const [action, key] of [['add', 'items_added'], ['move', 'items_moved']]) {
    fill(
      all(
        `SELECT ${dayOf('x.at')} AS d, COUNT(*) AS n FROM item_history x JOIN items i ON i.id = x.item_id
         WHERE x.action = ? AND x.at >= ? AND x.at < ? AND i.home_id ${NOT_TEST} GROUP BY d`,
        ...starts,
        action,
        first,
        end,
        T,
      ),
      key,
    );
  }
  for (const [direction, key] of [['in', 'messages_in'], ['out', 'messages_out']]) {
    fill(
      all(
        `SELECT ${dayOf('at')} AS d, COUNT(*) AS n FROM turns WHERE direction = ? AND public = 0 AND at >= ? AND at < ? GROUP BY d`,
        ...starts,
        direction,
        first,
        end,
      ),
      key,
    );
  }

  return {
    generated_at: now,
    test_homes_excluded: testIds.length,
    homes: {
      total,
      storing,
      active_7d: active,
      by_size: buckets(sizes, SIZE_EDGES),
    },
    people: { members: people.n, joined_by_code: people.joined ?? 0, invites_open: invitesOpen },
    things: { items: things.items, with_photo: things.with_photo ?? 0, photos, per_home: buckets(perHome, ITEM_EDGES) },
    joins_30d: joins,
    languages,
    daily,
  };
}
