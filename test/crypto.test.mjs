// src/core/crypto.js: the key, the sealed format, tampering, and the rules for what is sealed.
// Throwaway keys only (test/protect-helpers.mjs). No network, no real data.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import test from 'node:test';
import {
  createFieldCrypto,
  DataKeyError,
  ENCRYPTED_COLUMNS,
  isEncrypted,
  isSealed,
  parseDataKey,
  seal,
  SEALED_PREFIX,
} from '../src/core/crypto.js';
import { openDb } from '../src/store.js';
import { KEY_A, KEY_B } from './protect-helpers.mjs';

const fc = (key = KEY_A) => createFieldCrypto(parseDataKey(key));

// ---- the key ----

test('parseDataKey takes 32 random bytes as base64url (43 characters) or base64 (44 characters), with stray spaces', () => {
  const raw = crypto.randomBytes(32);
  for (const text of [raw.toString('base64url'), raw.toString('base64'), `  ${raw.toString('base64url')}\n`, `${raw.toString('base64url')}=`]) {
    assert.deepEqual(parseDataKey(text), raw, text.length + ' characters');
  }
  assert.equal(raw.toString('base64').length, 44);
  assert.equal(raw.toString('base64url').length, 43);
});

test('an empty or missing key is "no key", not an error', () => {
  for (const v of [undefined, null, '', '   ', '\n']) assert.equal(parseDataKey(v), null);
});

test('a malformed key is a clear error that never repeats the value', () => {
  const bad = [
    'too-short',
    'x'.repeat(42),
    'x'.repeat(45),
    `${'A'.repeat(42)}!`,
    crypto.randomBytes(16).toString('base64url'), // 16 bytes
    crypto.randomBytes(48).toString('base64'), // 48 bytes
    'A'.repeat(43), // all zero bytes: a placeholder
    'not a key at all, with spaces and more than forty three characters',
  ];
  for (const value of bad) {
    assert.throws(
      () => parseDataKey(value),
      (err) => {
        assert.ok(err instanceof DataKeyError);
        assert.equal(err.code, 'DATA_KEY_INVALID');
        assert.match(err.message, /DATA_KEY/);
        assert.ok(!err.message.includes(value.trim()), 'the message does not hold the value');
        return true;
      },
      value,
    );
  }
});

test('openDb refuses a malformed key before it touches anything, and takes an explicit key or none', () => {
  assert.throws(() => openDb(':memory:', { dataKey: 'nope' }), { code: 'DATA_KEY_INVALID' });
  assert.equal(isEncrypted(openDb(':memory:', { dataKey: KEY_A })), true);
  assert.equal(isEncrypted(openDb(':memory:', { dataKey: null })), false, 'null opens without a key whatever the environment says');
  assert.equal(isEncrypted(openDb(':memory:', { dataKey: parseDataKey(KEY_A) })), true, 'the bytes work too');
});

// ---- the sealed format ----

test('seal and open round trip any text, and the stored form is enc1: plus base64url of iv, tag and ciphertext', () => {
  const c = fc();
  for (const text of ['Passport', 'bedroom drawer', '', 'Dachboden, Kiste 3', 'line one\nline two', '{"ops":[{"op":"remove"}]}', 'a'.repeat(5000)]) {
    const sealed = c.seal('items.name', text);
    assert.ok(sealed.startsWith(SEALED_PREFIX));
    assert.match(sealed.slice(SEALED_PREFIX.length), /^[A-Za-z0-9_-]+$/, 'base64url, no padding');
    const packed = Buffer.from(sealed.slice(SEALED_PREFIX.length), 'base64url');
    assert.equal(packed.length, 12 + 16 + Buffer.byteLength(text, 'utf8'), 'iv 12, tag 16, then the ciphertext (same length as the text)');
    assert.equal(c.open('items.name', sealed), text);
  }
});

test('the same text is sealed differently every time (a random 12 byte IV)', () => {
  const c = fc();
  const a = c.seal('items.name', 'Passport');
  const b = c.seal('items.name', 'Passport');
  assert.notEqual(a, b);
  assert.notDeepEqual(Buffer.from(a.slice(5), 'base64url').subarray(0, 12), Buffer.from(b.slice(5), 'base64url').subarray(0, 12));
  assert.equal(c.open('items.name', a), c.open('items.name', b));
});

test('a changed byte anywhere in a sealed value fails: iv, tag and ciphertext', () => {
  const c = fc();
  const packed = Buffer.from(c.seal('items.name', 'Passport in the drawer').slice(5), 'base64url');
  for (const at of [0, 11, 12, 27, 28, packed.length - 1]) {
    const bad = Buffer.from(packed);
    bad[at] ^= 0x01;
    assert.throws(() => c.open('items.name', SEALED_PREFIX + bad.toString('base64url')), { code: 'DECRYPT_FAILED' }, `byte ${at}`);
  }
  assert.throws(() => c.open('items.name', SEALED_PREFIX + packed.subarray(0, 20).toString('base64url')), { code: 'DECRYPT_FAILED' }, 'cut short');
  assert.throws(() => c.open('items.name', SEALED_PREFIX), { code: 'DECRYPT_FAILED' }, 'empty');
});

test('a value moved to another column does not open: the AAD is <table>.<column>', () => {
  const c = fc();
  const sealed = c.seal('items.name', 'Passport');
  assert.equal(c.open('items.name', sealed), 'Passport');
  for (const other of ['items.place', 'items.description', 'homes.name', 'members.display_name', 'turns.text']) {
    assert.throws(() => c.open(other, sealed), { code: 'DECRYPT_FAILED' }, other);
  }
});

test('another key does not open it, and the field key and the photo key are not the same key', () => {
  const sealed = fc(KEY_A).seal('items.name', 'Passport');
  assert.throws(() => fc(KEY_B).open('items.name', sealed), { code: 'DECRYPT_FAILED' });
  const c = fc();
  const photo = c.sealBytes('photo-1', Buffer.from('pixels'));
  assert.deepEqual(c.openBytes('photo-1', photo), Buffer.from('pixels'));
  assert.throws(() => c.openBytes('photo-2', photo), { code: 'DECRYPT_FAILED' }, 'a photo file belongs to its id');
  assert.throws(() => fc(KEY_B).openBytes('photo-1', photo), { code: 'DECRYPT_FAILED' });
  // a photo file cannot be passed off as a field and the other way round
  assert.throws(() => c.open('photo-1', SEALED_PREFIX + photo.toString('base64url')), { code: 'DECRYPT_FAILED' });
  assert.throws(() => c.openBytes('items.name', Buffer.from(c.seal('items.name', 'x').slice(5), 'base64url')), { code: 'DECRYPT_FAILED' });
});

test('a key is derived with HKDF: the stored data is not sealed with the raw DATA_KEY', () => {
  const raw = parseDataKey(KEY_A);
  const packed = Buffer.from(fc().seal('items.name', 'Passport').slice(5), 'base64url');
  const tryRaw = () => {
    const d = crypto.createDecipheriv('aes-256-gcm', raw, packed.subarray(0, 12), { authTagLength: 16 });
    d.setAAD(Buffer.from('items.name'));
    d.setAuthTag(packed.subarray(12, 28));
    return Buffer.concat([d.update(packed.subarray(28)), d.final()]);
  };
  assert.throws(tryRaw);
  const field = Buffer.from(crypto.hkdfSync('sha256', raw, Buffer.alloc(0), 'field-encryption-v1', 32));
  const d = crypto.createDecipheriv('aes-256-gcm', field, packed.subarray(0, 12), { authTagLength: 16 });
  d.setAAD(Buffer.from('items.name'));
  d.setAuthTag(packed.subarray(12, 28));
  assert.equal(Buffer.concat([d.update(packed.subarray(28)), d.final()]).toString(), 'Passport');
});

// ---- what seal() does for a database ----

test('seal passes null, undefined and the empty string through, and everything without a key', () => {
  const keyed = openDb(':memory:', { dataKey: KEY_A });
  const plain = openDb(':memory:', { dataKey: null });
  for (const v of [null, undefined, '']) assert.equal(seal(keyed, 'items.name', v), v);
  assert.equal(seal(plain, 'items.name', 'Passport'), 'Passport');
  assert.equal(seal({}, 'items.name', 'Passport'), 'Passport', 'a handle that did not come from openDb is plain');
  assert.ok(isSealed(seal(keyed, 'items.name', 'Passport')));
  assert.ok(isSealed(seal(keyed, 'items.name', 'enc1:what the user typed')), 'user text that looks sealed is sealed again, not skipped');
});

test('the list of encrypted columns holds every column with user content, and each exists in the schema', () => {
  const d = openDb(':memory:', { dataKey: null });
  const expected = {
    items: ['name', 'description', 'place', 'tags', 'seasonal', 'held_by', 'secret'],
    item_history: ['from_place', 'to_place'],
    members: ['chat_id', 'display_name', 'hint'],
    invites: ['name', 'hint'],
    join_requests: ['chat_id', 'hint'],
    home_groups: ['chat_id'],
    homes: ['name'],
    move_boxes: ['name', 'room', 'back'],
    pending: ['payload'],
    undo_log: ['inverse', 'summary'],
    turns: ['text'],
  };
  assert.deepEqual(JSON.parse(JSON.stringify(ENCRYPTED_COLUMNS)), expected);
  for (const [table, columns] of Object.entries(expected)) {
    const have = d.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
    for (const column of columns) assert.ok(have.includes(column), `${table}.${column}`);
  }
});

test('reading is transparent for aliases, joins and SELECT *, and values that are not sealed are read as they are', () => {
  const d = openDb(':memory:', { dataKey: KEY_A });
  d.prepare('INSERT INTO homes (id, name, invite_code, created_at) VALUES (?, ?, ?, ?)').run('h1', seal(d, 'homes.name', 'Miller home'), 'TEA-31', 1);
  d.prepare('INSERT INTO items (id, home_id, name, place, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)').run('i1', 'h1', seal(d, 'items.name', 'Passport'), seal(d, 'items.place', 'bedroom drawer'));
  d.prepare('INSERT INTO items (id, home_id, name, place, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)').run('i2', 'h1', 'Plain old row', 'old shelf');
  const names = new Map(d.prepare('SELECT id, name FROM items').all().map((r) => [r.id, r.name]));
  assert.equal(names.get('i1'), 'Passport', 'SELECT through the database opens it');
  assert.equal(names.get('i2'), 'Plain old row', 'a row from before the key is read as it is');
  const joined = d.prepare('SELECT i.name AS thing, i.place AS spot, h.name AS home FROM items i JOIN homes h ON h.id = i.home_id ORDER BY i.id').all();
  assert.deepEqual(joined.map((r) => [r.thing, r.spot, r.home]), [['Passport', 'bedroom drawer', 'Miller home'], ['Plain old row', 'old shelf', 'Miller home']]);
  assert.equal(d.prepare('SELECT * FROM items WHERE id = ?').get('i1').name, 'Passport');
  assert.equal(d.prepare('SELECT name FROM items WHERE id = ?').get('nope'), undefined);
  assert.deepEqual([...d.prepare('SELECT name FROM items ORDER BY id').iterate()].map((r) => r.name), ['Passport', 'Plain old row']);
});
