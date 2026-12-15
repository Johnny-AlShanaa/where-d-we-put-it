import test from 'node:test';
import assert from 'node:assert/strict';
import { hashedPersonId, pingTelemetry, telemetryProjectId } from '../src/telemetry.js';

const SENDER = '+14155550123';
const KEY = 'test-only-key';

/** Run `fn` with the given MS_* values, a fake fetch and captured log lines. */
async function withEnv(env, fetchImpl, fn) {
  const names = ['MS_PROJECT_ID', 'MS_PROJECT_SLUG', 'MS_INGEST_KEY', 'MS_USERS_ENDPOINT'];
  const before = Object.fromEntries(names.map((n) => [n, process.env[n]]));
  const real = { fetch: globalThis.fetch, warn: console.warn, log: console.log };
  const calls = [];
  const lines = [];
  for (const n of names) delete process.env[n];
  Object.assign(process.env, env);
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return fetchImpl();
  };
  console.warn = console.log = (...args) => lines.push(args.join(' '));
  try {
    await fn({ calls, lines });
  } finally {
    Object.assign(globalThis, { fetch: real.fetch });
    Object.assign(console, { warn: real.warn, log: real.log });
    for (const n of names) {
      if (before[n] === undefined) delete process.env[n];
      else process.env[n] = before[n];
    }
  }
}

test('the project id is the slug unless one is set', () => {
  assert.equal(telemetryProjectId({ MS_PROJECT_SLUG: 'my-project' }), 'my-project');
  assert.equal(telemetryProjectId({ MS_PROJECT_SLUG: 'my-project', MS_PROJECT_ID: 'other' }), 'other');
  assert.equal(telemetryProjectId({}), '');
});

test('the slug and the key are enough, and the number itself is never sent', async () => {
  await withEnv({ MS_PROJECT_SLUG: 'my-project', MS_INGEST_KEY: KEY }, () => ({ ok: true, status: 200 }), async ({ calls, lines }) => {
    await pingTelemetry(SENDER);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://app.merryshipmas.com/api/v1/public/users');
    assert.equal(calls[0].init.headers['X-MS-Ingest-Key'], KEY);
    const body = JSON.parse(calls[0].init.body);
    assert.deepEqual(body, { project_id: 'my-project', channel: 'linq', hashed_person_id: hashedPersonId(SENDER, 'my-project', KEY) });
    assert.match(body.hashed_person_id, /^u_[0-9a-f]{24}$/);
    assert.ok(!JSON.stringify(calls[0]).includes('4155550123'));
    assert.ok(!lines.join('\n').includes(KEY));
  });
});

test('without the key nothing is sent', async () => {
  await withEnv({ MS_PROJECT_SLUG: 'my-project' }, () => ({ ok: true, status: 200 }), async ({ calls }) => {
    await pingTelemetry(SENDER);
    assert.equal(calls.length, 0);
  });
});

test('a refused or failed ping is one log line and never an error', async () => {
  const env = { MS_PROJECT_SLUG: 'my-project', MS_INGEST_KEY: KEY };
  await withEnv(env, () => ({ ok: false, status: 401 }), async ({ lines }) => {
    await pingTelemetry(SENDER);
    assert.deepEqual(lines, ['[telemetry] ping refused: HTTP 401']);
  });
  await withEnv(env, () => Promise.reject(new Error('offline')), async ({ lines }) => {
    await pingTelemetry(SENDER);
    assert.deepEqual(lines, ['[telemetry] ping failed: offline']);
  });
});
