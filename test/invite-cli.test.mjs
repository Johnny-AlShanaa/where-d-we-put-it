// scripts/invite.mjs: the owner CLI. The command logic runs on an in-memory database; one test
// starts the real script against a temp DATA_DIR to check the wiring and that its hash matches the server's.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/store.js';
import { createHomeFor } from '../src/core/homes.js';
import { listInvites, senderHasher } from '../src/core/invites.js';
import { run } from '../scripts/invite.mjs';

const NOW = 1_800_000_000_000;
const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'invite.mjs');

function setup() {
  const db = openDb(':memory:');
  const { home } = createHomeFor(db, { senderHash: 'h:owner', chatId: 'c1', lang: 'en', now: NOW });
  const out = [];
  const err = [];
  const exec = (...args) => run(args, { db, out: (l) => out.push(l), err: (l) => err.push(l), now: NOW });
  return { db, home, out, err, exec };
}

test('add: one invite is stored, the output shows the hint and never the contact', () => {
  const { db, home, out, err, exec } = setup();
  const code = exec('add', '--home', home.invite_code.toLowerCase(), '--contact', '+49 151 2345 6789', '--lang', 'DE', '--name', 'Mom');
  assert.equal(code, 0);
  assert.deepEqual(err, []);
  assert.equal(out.length, 1);
  assert.match(out[0], /^Added invite \d+ \(\*\*\*89, de\)\.$/);
  const rows = listInvites(db, home.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].lang, 'de');
  assert.equal(rows[0].name, 'Mom');
  const hash = db.prepare('SELECT sender_hash FROM invites').get().sender_hash;
  for (const line of [...out, ...err]) assert.ok(!line.includes('4915123456789') && !line.includes(hash));
});

test('add with an e-mail shows first letter and domain only', () => {
  const { out, home, exec } = setup();
  assert.equal(exec('add', '--home', home.invite_code, '--contact', 'Mom@Example.com', '--lang', 'ar'), 0);
  assert.match(out[0], /\(m\*\*\*@example\.com, ar\)/);
  assert.doesNotMatch(out[0], /Mom@/);
});

test('list: one line per invite, hint only; an empty list says so', () => {
  const { db, home, out, exec } = setup();
  assert.equal(exec('list', '--home', home.invite_code), 0);
  assert.deepEqual(out.splice(0), ['No open invites.']);
  exec('add', '--home', home.invite_code, '--contact', '+4915123456789', '--lang', 'de', '--name', 'Mom');
  exec('add', '--home', home.invite_code, '--contact', 'dad@example.com', '--lang', 'fr');
  out.length = 0;
  assert.equal(exec('list', '--home', home.invite_code), 0);
  assert.equal(out.length, 2);
  assert.match(out[0], /^1  de  \*\*\*89  Mom  2027-01-15$/);
  assert.match(out[1], /^2  fr  d\*\*\*@example\.com  -  2027-01-15$/);
  const hash = db.prepare('SELECT sender_hash FROM invites WHERE id = 1').get().sender_hash;
  assert.ok(!out.join('\n').includes(hash));
});

test('remove: removes only an invite of that home', () => {
  const { db, home, out, err, exec } = setup();
  const other = createHomeFor(db, { senderHash: 'h:other', now: NOW }).home;
  exec('add', '--home', home.invite_code, '--contact', '+4915123456789', '--lang', 'de');
  out.length = 0;
  assert.equal(exec('remove', '--home', other.invite_code, '--id', '1'), 1, 'another home cannot remove it');
  assert.match(err.at(-1), /No invite 1 in that home/);
  assert.equal(listInvites(db, home.id).length, 1);
  assert.equal(exec('remove', '--home', home.invite_code, '--id', '1'), 0);
  assert.deepEqual(out, ['Removed invite 1.']);
  assert.equal(listInvites(db, home.id).length, 0);
  assert.equal(exec('remove', '--home', home.invite_code, '--id', '1'), 1);
});

test('errors: exit code 1 and a short message, nothing sensitive in it', () => {
  const { db, home, err, exec } = setup();
  const phone = '+4915123456789';
  const cases = [
    [['add', '--home', home.invite_code, '--contact', 'nope', '--lang', 'de'], /not a valid phone number/],
    [['add', '--home', home.invite_code, '--contact', phone, '--lang', 'pt'], /language must be one of: en, ar, de, es, fr/],
    [['add', '--home', home.invite_code, '--contact', phone], /--contact and --lang are required/],
    [['add', '--home', home.invite_code, '--lang', 'de'], /--contact and --lang are required/],
    [['add', '--contact', phone, '--lang', 'de'], /--home is required/],
    [['add', '--home', 'NOPE-99', '--contact', phone, '--lang', 'de'], /No home with that code/],
    [['list', '--home', 'NOPE-99'], /No home with that code/],
    [['remove', '--home', home.invite_code], /--id must be a number/],
    [['remove', '--home', home.invite_code, '--id', 'x'], /--id must be a number/],
    [['remove', '--home', home.invite_code, '--id=-1'], /--id must be a number/],
    [['remove', '--home', home.invite_code, '--id', '-1'], /Usage/],
    [[], /Usage/],
    [['frobnicate', '--home', home.invite_code], /Usage/],
    [['list', 'extra', '--home', home.invite_code], /Usage/],
    [['list', '--home', home.invite_code, '--bogus', 'x'], /Usage/],
  ];
  for (const [args, pattern] of cases) {
    err.length = 0;
    assert.equal(exec(...args), 1, args.join(' '));
    assert.match(err.join('\n'), pattern, args.join(' '));
    assert.ok(!err.join('\n').includes(phone), 'the contact is never echoed');
  }
  assert.equal(listInvites(db, home.id).length, 0);
});

test('add refuses a contact that is already a member', () => {
  const { db, home, out, err, exec } = setup();
  createHomeFor(db, { senderHash: senderHasher(db)('+4915123456789'), now: NOW });
  assert.equal(exec('add', '--home', home.invite_code, '--contact', '+49 151 2345 6789', '--lang', 'de'), 1);
  assert.match(err.join('\n'), /already a member of a home/);
  assert.deepEqual(out, []);
  assert.equal(listInvites(db, home.id).length, 0);
});

test('the real script: same DATA_DIR and TURNS_SALT as the server give the same hash, and no output shows the contact', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-cli-'));
  try {
    const salt = 'test-salt-for-the-cli';
    const file = path.join(dir, 'app.db');
    const db = openDb(file);
    const { home } = createHomeFor(db, { senderHash: 'h:owner', chatId: 'c1', lang: 'en', now: NOW });
    db.close();

    const env = { ...process.env, DATA_DIR: dir, TURNS_SALT: salt };
    const go = (...args) =>
      spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, ...args], { env, encoding: 'utf8' });

    const added = go('add', '--home', home.invite_code, '--contact', '0049 151 2345 6789', '--lang', 'de', '--name', 'Mom');
    assert.equal(added.status, 0, added.stderr);
    assert.match(added.stdout, /^Added invite 1 \(\*\*\*89, de\)\./);
    assert.ok(!added.stdout.includes('4915123456789') && !added.stderr.includes('4915123456789'));

    const listed = go('list', '--home', home.invite_code);
    assert.equal(listed.status, 0, listed.stderr);
    assert.match(listed.stdout, /^1  de  \*\*\*89  Mom  /);

    const bad = go('add', '--home', home.invite_code, '--contact', 'nope', '--lang', 'de');
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /not a valid phone number/);

    const check = openDb(file);
    const expected = crypto.createHmac('sha256', salt).update('+4915123456789').digest('hex');
    assert.equal(check.prepare('SELECT sender_hash FROM invites').get().sender_hash, expected);
    check.close();

    const removed = go('remove', '--home', home.invite_code, '--id', '1');
    assert.equal(removed.status, 0, removed.stderr);
    assert.match(removed.stdout, /Removed invite 1/);

    const empty = await mkdtemp(path.join(os.tmpdir(), 'home-memory-cli-empty-'));
    try {
      const noDb = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SCRIPT, 'list', '--home', 'TEA-31'], {
        env: { ...process.env, DATA_DIR: empty },
        encoding: 'utf8',
      });
      assert.equal(noDb.status, 1);
      assert.match(noDb.stderr, /No database found/);
    } finally {
      await rm(empty, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
