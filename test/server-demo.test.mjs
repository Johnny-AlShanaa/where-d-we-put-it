// Starts the real server as a child process on a free local port with an empty model setup, so no
// request can leave the machine. Checks that POST /api/brain is closed unless DEMO_API=1, and limited.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');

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

/** Start the server; `demo` is the value of DEMO_API (undefined leaves it unset). */
async function startServer(t, demo) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-server-'));
  const env = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    NODE_ENV: 'development',
    LINQ_API_KEY: '',
    LINQ_WEBHOOK_SECRET: '',
    ANTHROPIC_API_KEY: '',
    AI_MODEL: '',
    BRAIN_WARMUP: '0',
    MS_PROJECT_ID: '',
    MS_INGEST_KEY: '',
  };
  delete env.DEMO_API;
  if (demo !== undefined) env.DEMO_API = demo;

  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  let output = '';
  child.stderr.on('data', (c) => (output += c));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start: ${output.slice(0, 300)}`)), 15_000);
    child.stdout.on('data', (c) => {
      output += c;
      if (output.includes('Listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => reject(new Error(`server exited early (${code}): ${output.slice(0, 300)}`)));
  });

  t.after(async () => {
    child.kill();
    await exited;
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return {
    health: () => fetch(`http://127.0.0.1:${port}/api/health`),
    brain: (body = '{"text":"hello"}', headers = {}) =>
      fetch(`http://127.0.0.1:${port}/api/brain`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body }),
  };
}

test('POST /api/brain is a 404 unless DEMO_API=1 (unset, 0 and other values)', async (t) => {
  for (const demo of [undefined, '0', 'true']) {
    const server = await startServer(t, demo);
    assert.equal((await server.health()).status, 200, 'the rest of the server works');
    const res = await server.brain();
    assert.equal(res.status, 404, `DEMO_API=${demo}`);
    assert.deepEqual(await res.json(), { error: 'not found' });
  }
});

test('with DEMO_API=1 the route answers, and the 21st request from one address in 10 minutes gets 429', async (t) => {
  const server = await startServer(t, '1');
  for (let i = 0; i < 20; i++) {
    const res = await server.brain();
    assert.equal(res.status, 200, `request ${i + 1}`);
    assert.equal(typeof (await res.json()).reply, 'string');
  }
  const limited = await server.brain();
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /too many requests/);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);

  // the address is the first x-forwarded-for entry: another one has its own allowance
  const other = await server.brain('{"text":"hello"}', { 'x-forwarded-for': '203.0.113.50, 10.0.0.1' });
  assert.equal(other.status, 200);
  const sameAgain = await server.brain('{"text":"hello"}', { 'x-forwarded-for': '203.0.113.50' });
  assert.equal(sameAgain.status, 200);
});

test('with DEMO_API=1, invalid JSON is a 400, not a server error', async (t) => {
  const server = await startServer(t, '1');
  const res = await server.brain('{not json');
  assert.equal(res.status, 400);
});
