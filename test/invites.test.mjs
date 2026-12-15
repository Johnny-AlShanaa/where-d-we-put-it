// Contacts and invites (core), and the database migration. In-memory or temp-dir databases, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getSecret, openDb } from '../src/store.js';
import { createHomeFor, deleteHome, getMember, joinHome, setMemberPreferredLang } from '../src/core/homes.js';
import {
  SUPPORTED_LANGS,
  addInvite,
  claimInvite,
  contactHint,
  listInvites,
  normalizeContact,
  removeInvite,
  senderHasher,
  senderKey,
} from '../src/core/invites.js';

const NOW = 1_800_000_000_000;
const OWNER = '+10000000001';

/** A database with one home owned by a fake sender. The hash here is deliberately not the real one. */
function world() {
  const db = openDb(':memory:');
  const hash = (s) => `h:${s}`;
  const { home, member } = createHomeFor(db, { senderHash: hash(OWNER), chatId: 'c1', lang: 'en', now: NOW });
  return { db, hash, home, owner: member };
}

// ---- normalizeContact ----

test('normalizeContact: phone numbers become E.164', () => {
  const ok = {
    '+49 151 2345 6789': '+4915123456789',
    '+49-151-2345-6789': '+4915123456789',
    '+49.151.2345.6789': '+4915123456789',
    '+1 (555) 010-0001': '+15550100001',
    '  +971 50 123 4567  ': '+971501234567',
    '0049 151 23456789': '+4915123456789',
    '00971501234567': '+971501234567',
    '+10000000001': '+10000000001',
    '+12345678': '+12345678', // 8 digits
    '+123456789012345': '+123456789012345', // 15 digits
  };
  for (const [raw, expected] of Object.entries(ok)) assert.equal(normalizeContact(raw), expected, raw);
});

test('normalizeContact: not a phone number', () => {
  for (const bad of ['', '   ', '0151 2345 6789', '4915123456789', '+1234567', '+1234567890123456', '+49 abc 1234 5678', '++4915123456789', '12', 'hello', '+', '00', null, undefined, 5, {}]) {
    assert.equal(normalizeContact(bad), null, String(bad));
  }
});

test('normalizeContact: e-mail addresses are trimmed and lowercased', () => {
  assert.equal(normalizeContact('  Mom@Example.COM '), 'mom@example.com');
  assert.equal(normalizeContact('a.b+tag@mail.example.co.uk'), 'a.b+tag@mail.example.co.uk');
  for (const bad of ['mom@', '@example.com', 'mom@example', 'mom@@example.com', 'mo m@example.com', 'mom@exa mple.com', 'mom@.com', `${'a'.repeat(250)}@example.com`]) {
    assert.equal(normalizeContact(bad), null, bad);
  }
});

test('an inbound Linq sender normalizes to the string it is hashed from today', () => {
  for (const sender of ['+10000000001', '+4915123456789', '+971501234567', 'someone@example.com']) {
    assert.equal(normalizeContact(sender), sender, sender);
    assert.equal(senderKey(sender), sender);
  }
  assert.equal(senderKey('Someone@Example.com'), 'someone@example.com');
  // a handle that is not a contact (the web sandbox) is hashed as it is
  assert.equal(senderKey('demo:abc12345'), 'demo:abc12345');
  assert.equal(senderKey('demo:anon'), 'demo:anon');
});

test('contactHint shows the last 2 digits of a phone, or the first letter and domain of an e-mail', () => {
  assert.equal(contactHint('+4915123456789'), '***89');
  assert.equal(contactHint('mom@example.com'), 'm***@example.com');
  for (const hint of [contactHint('+4915123456789'), contactHint('mom@example.com')]) {
    assert.doesNotMatch(hint, /4915123456|mom@/);
  }
});

// ---- addInvite ----

test('addInvite stores an invite and returns its id; only the hash and a hint are kept', () => {
  const { db, hash, home } = world();
  const r = addInvite(db, { homeId: home.id, contact: '+49 151 2345 6789', lang: 'de', name: 'Mom', now: NOW, hash });
  assert.equal(r.ok, true);
  assert.equal(typeof r.id, 'number');
  const row = db.prepare('SELECT * FROM invites WHERE id = ?').get(r.id);
  assert.equal(row.home_id, home.id);
  assert.equal(row.sender_hash, 'h:+4915123456789', 'hashed from the normalized contact');
  assert.equal(row.lang, 'de');
  assert.equal(row.name, 'Mom');
  assert.equal(row.hint, '***89');
  assert.equal(row.created_at, NOW);
  const { sender_hash: _hash, ...rest } = row;
  assert.doesNotMatch(JSON.stringify(rest), /15123456/, 'the contact is not stored (the hash here is a test double that echoes it)');
});

test('addInvite works with the default hash and an e-mail contact', () => {
  const { db, home } = world();
  const r = addInvite(db, { homeId: home.id, contact: 'Mom@Example.com', lang: 'ar', now: NOW });
  assert.equal(r.ok, true);
  const row = db.prepare('SELECT * FROM invites').get();
  assert.equal(row.sender_hash, senderHasher(db)('mom@example.com'));
  assert.match(row.sender_hash, /^[0-9a-f]{64}$/);
  assert.equal(row.hint, 'm***@example.com');
  assert.equal(row.name, null);
});

test('addInvite: the default hash is the HMAC the agent uses for members', () => {
  const { db, home } = world();
  addInvite(db, { homeId: home.id, contact: '+49 151 2345 6789', lang: 'de', now: NOW });
  const salt = process.env.TURNS_SALT || getSecret(db, 'sender_salt');
  const expected = crypto.createHmac('sha256', salt).update('+4915123456789').digest('hex');
  assert.equal(db.prepare('SELECT sender_hash FROM invites').get().sender_hash, expected);
});

test('addInvite: invalid_contact', () => {
  const { db, hash, home } = world();
  for (const contact of ['', 'nope', '12345', '0151 2345 6789', 'a@b', undefined, null]) {
    assert.deepEqual(addInvite(db, { homeId: home.id, contact, lang: 'de', now: NOW, hash }), { ok: false, reason: 'invalid_contact' }, String(contact));
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invites').get().n, 0);
});

test('addInvite: invalid_lang, only en, ar, de, es and fr', () => {
  const { db, hash, home } = world();
  for (const lang of ['xx', 'pt', 'EN', 'de-DE', '', undefined, null, 5]) {
    assert.deepEqual(addInvite(db, { homeId: home.id, contact: '+4915123456789', lang, now: NOW, hash }), { ok: false, reason: 'invalid_lang' }, String(lang));
  }
  for (const lang of SUPPORTED_LANGS) {
    assert.equal(addInvite(db, { homeId: home.id, contact: `+4915123456${SUPPORTED_LANGS.indexOf(lang)}00`, lang, now: NOW, hash }).ok, true, lang);
  }
});

test('addInvite: unknown_home for a home that does not exist', () => {
  const { db, hash } = world();
  assert.deepEqual(addInvite(db, { homeId: 'nope', contact: '+4915123456789', lang: 'de', now: NOW, hash }), { ok: false, reason: 'unknown_home' });
});

test('addInvite: already_member when the contact has a member row, in any home, and nobody is moved', () => {
  const { db, hash, home, owner } = world();
  const other = createHomeFor(db, { senderHash: hash('+4915123456789'), lang: 'de', now: NOW });
  // in another home
  assert.deepEqual(addInvite(db, { homeId: home.id, contact: '+49 151 2345 6789', lang: 'de', now: NOW, hash }), { ok: false, reason: 'already_member' });
  // in the same home
  assert.deepEqual(addInvite(db, { homeId: home.id, contact: OWNER, lang: 'en', now: NOW, hash }), { ok: false, reason: 'already_member' });
  assert.equal(getMember(db, other.member.id).home_id, other.home.id);
  assert.equal(getMember(db, owner.id).home_id, home.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invites').get().n, 0);
});

test('addInvite: a new invite for the same contact replaces the older one', () => {
  const { db, hash, home } = world();
  const second = createHomeFor(db, { senderHash: hash('+10000000009'), lang: 'en', now: NOW });
  const first = addInvite(db, { homeId: home.id, contact: '+4915123456789', lang: 'de', name: 'Old', now: NOW, hash });
  const again = addInvite(db, { homeId: second.home.id, contact: '0049 151 2345 6789', lang: 'fr', name: 'New', now: NOW + 5, hash });
  assert.equal(first.ok && again.ok, true);
  assert.notEqual(first.id, again.id);
  const rows = db.prepare('SELECT * FROM invites').all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, again.id);
  assert.equal(rows[0].home_id, second.home.id);
  assert.equal(rows[0].lang, 'fr');
  assert.equal(rows[0].name, 'New');
});

test('addInvite: the name is tidied, empty means none', () => {
  const { db, hash, home } = world();
  const add = (contact, name) => addInvite(db, { homeId: home.id, contact, lang: 'en', name, now: NOW, hash });
  add('+4915123456701', '  Aunt   May  ');
  add('+4915123456702', '   ');
  add('+4915123456703', 'x'.repeat(200));
  const names = db.prepare('SELECT name FROM invites ORDER BY id').all().map((r) => r.name);
  assert.equal(names[0], 'Aunt May');
  assert.equal(names[1], null);
  assert.equal(names[2].length, 60);
});

// ---- listInvites, removeInvite ----

test('listInvites shows the invites of one home without the hash', () => {
  const { db, hash, home } = world();
  const other = createHomeFor(db, { senderHash: hash('+10000000009'), lang: 'en', now: NOW });
  addInvite(db, { homeId: home.id, contact: '+4915123456789', lang: 'de', name: 'Mom', now: NOW, hash });
  addInvite(db, { homeId: home.id, contact: 'dad@example.com', lang: 'es', now: NOW + 1, hash });
  addInvite(db, { homeId: other.home.id, contact: '+4915123456700', lang: 'fr', now: NOW, hash });
  const rows = listInvites(db, home.id);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => r.lang), ['de', 'es']);
  assert.deepEqual(Object.keys(rows[0]).sort(), ['can_delete', 'can_erase', 'created_at', 'hint', 'id', 'lang', 'name']);
  assert.equal(rows[0].hint, '***89');
  assert.equal(rows[1].hint, 'd***@example.com');
  assert.doesNotMatch(JSON.stringify(rows), /h:|sender_hash|4915123456789|dad@example/);
  assert.deepEqual(listInvites(db, 'no-such-home'), []);
});

test('removeInvite only removes inside that home', () => {
  const { db, hash, home } = world();
  const other = createHomeFor(db, { senderHash: hash('+10000000009'), lang: 'en', now: NOW });
  const mine = addInvite(db, { homeId: home.id, contact: '+4915123456789', lang: 'de', now: NOW, hash });
  assert.deepEqual(removeInvite(db, other.home.id, mine.id), { ok: false, reason: 'not_found' }, 'another home cannot remove it');
  assert.equal(listInvites(db, home.id).length, 1);
  assert.deepEqual(removeInvite(db, home.id, 9999), { ok: false, reason: 'not_found' });
  assert.deepEqual(removeInvite(db, home.id, mine.id), { ok: true });
  assert.equal(listInvites(db, home.id).length, 0);
  assert.deepEqual(removeInvite(db, home.id, mine.id), { ok: false, reason: 'not_found' }, 'twice');
});

test('deleting a home deletes its invites', () => {
  const { db, hash, home } = world();
  addInvite(db, { homeId: home.id, contact: '+4915123456789', lang: 'de', now: NOW, hash });
  deleteHome(db, home.id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invites').get().n, 0);
});

// ---- claimInvite ----

test('claimInvite creates the member in the invite home and deletes the invite', () => {
  const { db, hash, home } = world();
  addInvite(db, { homeId: home.id, contact: '+4915123456789', lang: 'de', name: 'Mom', now: NOW, hash });
  assert.equal(claimInvite(db, 'h:somebody-else', { now: NOW }), null, 'no invite for this sender');
  const claimed = claimInvite(db, hash('+4915123456789'), { chatId: 'chat_9', lang: null, now: NOW + 10 });
  assert.equal(claimed.home.id, home.id);
  assert.equal(claimed.member.home_id, home.id);
  assert.equal(claimed.member.role, 'member');
  assert.equal(claimed.member.preferred_lang, 'de');
  assert.equal(claimed.member.display_name, 'Mom');
  assert.equal(claimed.member.lang, null, 'last detected stays empty until there is a signal');
  assert.equal(claimed.member.chat_id, 'chat_9');
  assert.equal(claimed.member.joined_at, NOW + 10);
  assert.equal(claimed.member.sender_hash, 'h:+4915123456789');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invites').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM homes').get().n, 1, 'no new home');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM members').get().n, 2);
  assert.equal(claimInvite(db, hash('+4915123456789'), { now: NOW }), null, 'only once');
});

test('claimInvite is all or nothing: a clash on the sender hash keeps the invite', () => {
  const { db, hash, home } = world();
  addInvite(db, { homeId: home.id, contact: '+4915123456789', lang: 'de', now: NOW, hash });
  // somebody became a member with this hash after the invite was made
  createHomeFor(db, { senderHash: hash('+4915123456789'), now: NOW });
  assert.throws(() => claimInvite(db, hash('+4915123456789'), { now: NOW }));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invites').get().n, 1);
});

test('claimInvite ignores (and deletes) an invite whose home is gone', () => {
  const { db, hash, home } = world();
  addInvite(db, { homeId: home.id, contact: '+4915123456789', lang: 'de', now: NOW, hash });
  db.prepare('DELETE FROM homes WHERE id = ?').run(home.id); // bypasses deleteHome on purpose
  assert.equal(claimInvite(db, hash('+4915123456789'), { now: NOW }), null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM invites').get().n, 0);
});

// ---- setMemberPreferredLang ----

test('setMemberPreferredLang sets, clears and checks the language', () => {
  const { db, owner } = world();
  assert.equal(getMember(db, owner.id).preferred_lang, null);
  assert.deepEqual(setMemberPreferredLang(db, owner.id, 'fr'), { ok: true });
  assert.equal(getMember(db, owner.id).preferred_lang, 'fr');
  assert.equal(getMember(db, owner.id).lang, 'en', 'last detected is untouched');
  assert.deepEqual(setMemberPreferredLang(db, owner.id, null), { ok: true });
  assert.equal(getMember(db, owner.id).preferred_lang, null);
  assert.deepEqual(setMemberPreferredLang(db, owner.id, 'pt'), { ok: false, reason: 'invalid_lang' });
  assert.deepEqual(setMemberPreferredLang(db, owner.id, 'DE'), { ok: false, reason: 'invalid_lang' });
  assert.deepEqual(setMemberPreferredLang(db, owner.id, undefined), { ok: false, reason: 'invalid_lang' });
  assert.deepEqual(setMemberPreferredLang(db, 'nobody', 'de'), { ok: false, reason: 'unknown_member' });
  assert.equal(getMember(db, owner.id).preferred_lang, null);
});

test('joining another home keeps the preferred language of the member', () => {
  const { db, hash, owner } = world();
  setMemberPreferredLang(db, owner.id, 'es');
  const other = createHomeFor(db, { senderHash: hash('+10000000009'), lang: 'en', now: NOW });
  joinHome(db, owner.id, other.home.invite_code, { now: NOW });
  assert.equal(getMember(db, owner.id).preferred_lang, 'es');
});

// ---- migration ----

const OLD_SCHEMA = `
  CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE homes (id TEXT PRIMARY KEY, name TEXT, invite_code TEXT NOT NULL UNIQUE, created_at INTEGER NOT NULL);
  CREATE TABLE members (
    id TEXT PRIMARY KEY,
    home_id TEXT NOT NULL,
    sender_hash TEXT NOT NULL UNIQUE,
    chat_id TEXT,
    display_name TEXT,
    role TEXT NOT NULL CHECK (role IN ('owner', 'member')),
    lang TEXT,
    joined_at INTEGER NOT NULL
  );
  CREATE INDEX members_home ON members (home_id);
  CREATE TABLE items (
    id TEXT PRIMARY KEY, home_id TEXT NOT NULL, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    place TEXT NOT NULL, tags TEXT NOT NULL DEFAULT '[]', seasonal TEXT, photo_id TEXT, added_by TEXT,
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, deleted_at INTEGER
  );
`;

const columns = (db, table) => db.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);

test('a database made with the old schema is migrated when opened, and keeps its rows', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-migrate-'));
  try {
    const file = path.join(dir, 'app.db');
    const old = new DatabaseSync(file);
    old.exec(OLD_SCHEMA);
    old.exec('PRAGMA user_version = 1');
    old.prepare('INSERT INTO homes VALUES (?, NULL, ?, ?)').run('h1', 'MAPLE-42', NOW);
    old.prepare(`INSERT INTO members VALUES ('m1', 'h1', 'hash1', 'chat1', 'Sam', 'owner', 'ar', ?)`).run(NOW);
    old.prepare(`INSERT INTO items (id, home_id, name, place, created_at, updated_at) VALUES ('i1', 'h1', 'drill', 'garage', ?, ?)`).run(NOW, NOW);
    assert.ok(!columns(old, 'members').includes('preferred_lang'));
    old.close();

    const db = openDb(file);
    assert.ok(columns(db, 'members').includes('preferred_lang'), 'the new column was added');
    assert.ok(db.prepare("SELECT name FROM sqlite_master WHERE name = 'invites'").get(), 'the invites table exists');
    assert.deepEqual(columns(db, 'invites'), ['id', 'home_id', 'sender_hash', 'lang', 'name', 'hint', 'created_at', 'can_delete', 'can_erase']);
    assert.ok(columns(db, 'members').includes('hint'), 'the contact hint column was added');
    for (const table of ['join_requests', 'join_failures', 'dashboard_tokens', 'dashboard_sessions']) {
      assert.ok(db.prepare('SELECT name FROM sqlite_master WHERE name = ?').get(table), `${table} exists`);
    }
    assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);

    const member = db.prepare('SELECT * FROM members').get();
    assert.equal(member.id, 'm1');
    assert.equal(member.lang, 'ar', 'last detected language is kept');
    assert.equal(member.preferred_lang, null);
    assert.equal(member.display_name, 'Sam');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM items').get().n, 1);

    // the new features work on the migrated file
    assert.deepEqual(setMemberPreferredLang(db, 'm1', 'de'), { ok: true });
    assert.equal(addInvite(db, { homeId: 'h1', contact: '+4915123456789', lang: 'fr', now: NOW }).ok, true);
    assert.equal(addInvite(db, { homeId: 'h1', contact: '+4915123456789', lang: 'fr', now: NOW }).ok, true, 'replace');
    db.close();

    // opening it again changes nothing and does not fail
    const again = openDb(file);
    assert.equal(columns(again, 'members').filter((c) => c === 'preferred_lang').length, 1);
    assert.equal(again.prepare('SELECT preferred_lang FROM members').get().preferred_lang, 'de');
    assert.equal(again.prepare('SELECT COUNT(*) AS n FROM invites').get().n, 1);
    again.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('a new database has the column and the table from the start', () => {
  const db = openDb(':memory:');
  assert.ok(columns(db, 'members').includes('preferred_lang'));
  assert.equal(columns(db, 'invites').length, 9);
  assert.ok(columns(db, 'members').includes('hint'));
  assert.equal(db.prepare('PRAGMA user_version').get().user_version, 3);
});
