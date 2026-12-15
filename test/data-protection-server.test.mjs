// The real server as a child process on a free local port (no model key, no Linq key, so nothing can leave the
// machine): what it does at startup with no DATA_KEY, a good one, a malformed one, a wrong one, and a plain
// database that has to be migrated. DATA_KEY is always set explicitly in the child environment, so the key a
// test run may be started with (npm run test:encrypted) never leaks into these cases.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ENCRYPTED_PHOTO_EXT } from '../src/core/photo-files.js';
import { findInFiles, KEY_A, KEY_B, NEVER_STORED, PHOTO_MARKER, readAllFiles, runStory, sha256, SEEDS } from './protect-helpers.mjs';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
const NO_KEY_WARNING = 'DATA_KEY is not set: user data is stored unencrypted';

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

/** A data folder, and the servers started on it. One cleanup stops every server first, then removes the folder. */
async function workspace(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-protect-srv-'));
  const children = [];
  t.after(async () => {
    for (const c of children) {
      c.child.kill();
      await c.exited;
    }
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const launch = async (env = {}) => {
    const port = await freePort();
    const childEnv = {
      ...process.env,
      PORT: String(port),
      DATA_DIR: dir,
      NODE_ENV: 'development',
      LINQ_API_KEY: '',
      LINQ_WEBHOOK_SECRET: '',
      ANTHROPIC_API_KEY: '',
      AI_MODEL: '',
      BRAIN_WARMUP: '0',
      MS_PROJECT_ID: '',
      MS_INGEST_KEY: '',
      MS_PROJECT_SLUG: '',
      LINQ_NUMBER: '',
      PUBLIC_URL: '',
      MIRROR_NUMBERS: '',
      MIRROR_HIDDEN_SCRIPTS: '',
      TURNS_SALT: '',
      DATA_KEY: '',
      ...env,
    };
    delete childEnv.DEMO_API;
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (c) => (output += c));
    child.stderr.on('data', (c) => (output += c));
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    const entry = { child, exited };
    children.push(entry);
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`server did not start: ${output.slice(0, 300)}`)), 15_000);
      child.stdout.on('data', () => {
        if (output.includes('Listening')) {
          clearTimeout(timer);
          resolve();
        }
      });
      exited.then((code) => {
        clearTimeout(timer);
        reject(new Error(`server exited (${code}): ${output.slice(0, 300)}`));
      });
    });
    ready.catch(() => {});
    return {
      base: `http://127.0.0.1:${port}`,
      output: () => output,
      ready,
      exited,
      stop: async () => {
        child.kill();
        await exited;
      },
    };
  };
  return { dir, launch };
}

/** Wait for a server that is expected to refuse to start; returns its exit code and output. */
async function refused(server) {
  const code = await Promise.race([server.exited, new Promise((resolve) => setTimeout(() => resolve('still running'), 15_000))]);
  return { code, output: server.output() };
}

/** Hash of every file of the data folder that is not a SQLite side file: the database and the photos. */
async function fingerprint(dir) {
  const out = {};
  for (const { file, name } of await readAllFiles(dir)) {
    if (/-(wal|shm)$/.test(name)) continue;
    out[name] = await sha256(file);
  }
  return out;
}

test('a malformed DATA_KEY stops the server before the database is touched, and the message never holds the value', async (t) => {
  const ws = await workspace(t);
  const bad = 'not-a-key-but-shaped-like-a-secret-0123456789';
  const server = await ws.launch({ DATA_KEY: bad });
  const { code, output } = await refused(server);
  assert.notEqual(code, 0);
  assert.notEqual(code, 'still running');
  assert.match(output, /DATA_KEY is not valid/);
  assert.ok(!output.includes(bad), 'the value is never printed');
  assert.deepEqual(await readdir(ws.dir), [], 'no database file was created');
  assert.ok(!output.includes('Listening'));
});

test('a DATA_KEY of the wrong length or with a placeholder shape is refused the same way', async (t) => {
  const ws = await workspace(t);
  for (const bad of ['short', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'Twfsmw--pN0ICmlyiqsH89pfKy6AVJE-jLai70Gwjm4AAAA']) {
    const { code, output } = await refused(await ws.launch({ DATA_KEY: bad }));
    assert.equal(code, 1, bad);
    assert.match(output, /DATA_KEY/);
    assert.ok(!output.includes(bad), 'the value is never printed');
  }
});

test('production without DATA_KEY starts, and says once that user data is stored unencrypted', async (t) => {
  const ws = await workspace(t);
  const server = await ws.launch({ NODE_ENV: 'production', LINQ_WEBHOOK_SECRET: 'test-webhook-secret' });
  await server.ready;
  assert.equal(server.output().split(NO_KEY_WARNING).length - 1, 1, 'exactly one warning');
  assert.equal((await fetch(`${server.base}/api/health`)).status, 200);
});

test('development without DATA_KEY starts without that warning, and the data is stored plain as before', async (t) => {
  const ws = await workspace(t);
  const server = await ws.launch();
  await server.ready;
  assert.ok(!server.output().includes(NO_KEY_WARNING));
  assert.ok(!/data_key/i.test(server.output()), 'nothing about keys is logged');
  await server.stop();
  const raw = await readAllFiles(ws.dir);
  assert.ok(raw.some((f) => f.name === 'app.db'));
});

test('production with a good DATA_KEY starts without warning and never logs the key', async (t) => {
  const ws = await workspace(t);
  const server = await ws.launch({ NODE_ENV: 'production', LINQ_WEBHOOK_SECRET: 'test-webhook-secret', DATA_KEY: KEY_A });
  await server.ready;
  assert.ok(!server.output().includes(NO_KEY_WARNING));
  assert.ok(!server.output().includes(KEY_A));
  assert.equal((await fetch(`${server.base}/api/health`)).status, 200);
});

test('encrypted data and the wrong key: the server refuses to start and nothing on disk changes', async (t) => {
  const ws = await workspace(t);
  const story = await runStory({ dir: ws.dir, key: KEY_A });
  story.db.close();
  const before = await fingerprint(ws.dir);
  assert.ok(Object.keys(before).some((n) => n.endsWith(ENCRYPTED_PHOTO_EXT)), 'the story left an encrypted photo');

  const server = await ws.launch({ DATA_KEY: KEY_B });
  const { code, output } = await refused(server);
  assert.equal(code, 1);
  assert.match(output, /DATA_KEY does not match the data/);
  assert.ok(!output.includes(KEY_A) && !output.includes(KEY_B));
  assert.deepEqual(await fingerprint(ws.dir), before, 'the database and the photos are byte for byte the same');

  // the right key still opens it afterwards
  const good = await ws.launch({ DATA_KEY: KEY_A });
  await good.ready;
  assert.equal((await fetch(`${good.base}/api/health`)).status, 200);
});

test('encrypted data and no key at all: the server refuses to start and nothing on disk changes', async (t) => {
  const ws = await workspace(t);
  const story = await runStory({ dir: ws.dir, key: KEY_A });
  story.db.close();
  const before = await fingerprint(ws.dir);

  const server = await ws.launch({ DATA_KEY: '' });
  const { code, output } = await refused(server);
  assert.equal(code, 1);
  assert.match(output, /holds encrypted data but DATA_KEY is not set/);
  assert.deepEqual(await fingerprint(ws.dir), before);
});

test('a plain database and a new DATA_KEY: the server migrates it at startup and no plain value is left on disk', async (t) => {
  const ws = await workspace(t);
  const story = await runStory({ dir: ws.dir, key: null });
  story.db.close();

  const plain = await findInFiles(ws.dir, [SEEDS.item, SEEDS.place, SEEDS.displayName, SEEDS.chatId, PHOTO_MARKER]);
  assert.ok(plain.length >= 4, 'before: the story is readable on disk');
  const before = await readdir(path.join(ws.dir), { recursive: true });
  assert.ok(before.some((n) => n.endsWith('.jpg')), 'before: the photo is a plain file');

  const server = await ws.launch({ DATA_KEY: KEY_A });
  await server.ready;
  await server.stop();

  assert.deepEqual(await findInFiles(ws.dir, [SEEDS.item, SEEDS.place, SEEDS.newPlace, SEEDS.pendingItem, SEEDS.displayName, SEEDS.chatId, SEEDS.guestChatId, SEEDS.inviteName, SEEDS.phoneInText, PHOTO_MARKER]), []);
  assert.deepEqual(await findInFiles(ws.dir, NEVER_STORED), []);
  const after = await readdir(path.join(ws.dir), { recursive: true });
  assert.ok(!after.some((n) => n.endsWith('.jpg')), 'after: no plain photo is left');
  assert.ok(after.some((n) => n.endsWith(ENCRYPTED_PHOTO_EXT)), 'after: the photo is there, encrypted');

  // a second start with the same key has nothing to do and works
  const again = await ws.launch({ DATA_KEY: KEY_A });
  await again.ready;
  assert.ok(!again.output().includes(KEY_A));
});
