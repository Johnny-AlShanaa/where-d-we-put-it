// scripts/luxor-setup.mjs: the one-time snapshot setup, against a fake client (no network, no key).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { INSTALL_SCRIPT, SANDBOX_RESOURCES } from '../src/luxor.js';
import { runSetup, SNAPSHOT_NAME } from '../scripts/luxor-setup.mjs';
import { fakeLuxor } from './luxor-fake.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');

function client(opts = {}) {
  const base = fakeLuxor(opts);
  const calls = { snapshots: [], durable: [] };
  return Object.assign(base, {
    setupCalls: calls,
    async createSnapshotAndWait(sessionId, options) {
      calls.snapshots.push({ sessionId, options });
      if (opts.snapshotError) throw opts.snapshotError;
      return { id: 'snap_test_42', name: options?.name };
    },
    async waitForSnapshotDurable(id, timeoutMs) {
      calls.durable.push({ id, timeoutMs });
      if (opts.durableError) throw opts.durableError;
      return { id };
    },
  });
}

test('setup: installs Chrome in a fresh sandbox, snapshots it, closes it, proves the snapshot with a test render, returns the id', async () => {
  const api = client();
  const lines = [];
  const out = await runSetup(api, { say: (l) => lines.push(l) });
  assert.deepEqual(out, { snapshotId: 'snap_test_42', ok: true });

  const [setupVm, proofVm] = api.created;
  assert.equal(setupVm.name, 'home-list-setup');
  assert.equal(setupVm.cpuCores, SANDBOX_RESOURCES.cpuCores);
  assert.equal(setupVm.snapshotId, undefined, 'the setup starts from the base image');
  assert.equal(api.exec[0].script, INSTALL_SCRIPT);
  assert.ok(api.exec[0].timeoutMs >= 5 * 60_000, 'the install gets minutes');
  assert.ok(api.exec.some((e) => e.script.startsWith('google-chrome --version')), 'Chrome is asked for its version before the snapshot');
  assert.deepEqual(api.setupCalls.snapshots, [{ sessionId: 'sbx_test_1', options: { name: SNAPSHOT_NAME, timeoutMs: 600_000 } }]);
  assert.equal(api.setupCalls.durable[0].id, 'snap_test_42');
  assert.equal(proofVm.snapshotId, 'snap_test_42', 'the proof render starts from the new snapshot');
  assert.deepEqual(api.closed, ['sbx_test_1', 'sbx_test_2'], 'both sandboxes are closed');
  assert.ok(lines.some((l) => /Chrome says: 131\.0\.6778\.85/.test(l)));
  assert.ok(lines.some((l) => /test render ok/.test(l)));
});

test('setup: a failing install makes no snapshot, closes the sandbox and says so', async () => {
  const api = client({ onExec: (script) => (script === INSTALL_SCRIPT ? { status: 'FAILED', exitCode: 100, stderr: new TextEncoder().encode('apt failed') } : undefined) });
  const lines = [];
  const out = await runSetup(api, { say: (l) => lines.push(l) });
  assert.deepEqual(out, { snapshotId: null, ok: false });
  assert.equal(api.setupCalls.snapshots.length, 0);
  assert.deepEqual(api.closed, ['sbx_test_1']);
  assert.ok(lines.some((l) => /install did not finish/.test(l)));
});

test('setup: a failing snapshot closes the sandbox and returns no id', async () => {
  const api = client({ snapshotError: Object.assign(new Error('no space'), { name: 'QuotaExceededError' }) });
  const out = await runSetup(api);
  assert.deepEqual(out, { snapshotId: null, ok: false });
  assert.deepEqual(api.closed, ['sbx_test_1']);
});

test('setup: a snapshot that is made but fails its test render is still returned, with ok false; a durable warning is not a failure', async () => {
  const failing = client({ onExec: (script, info) => (script.includes('--print-to-pdf') ? { status: 'FAILED', exitCode: 1 } : undefined) });
  const first = await runSetup(failing);
  assert.equal(first.snapshotId, 'snap_test_42');
  assert.equal(first.ok, false);
  assert.deepEqual(failing.closed, ['sbx_test_1', 'sbx_test_2'], 'the test sandbox is closed too');

  const lines = [];
  const slow = client({ durableError: Object.assign(new Error('x'), { name: 'SnapshotWaitTimeoutError' }) });
  const second = await runSetup(slow, { say: (l) => lines.push(l) });
  assert.deepEqual(second, { snapshotId: 'snap_test_42', ok: true });
  assert.ok(lines.some((l) => /warning: could not confirm/.test(l)));
});

test('the command: without a key it prints how to set it to stderr, nothing to stdout, exits 1 and calls nothing', () => {
  const env = { ...process.env, LUXOR_API_KEY: '' };
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'scripts', 'luxor-setup.mjs')], { env, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '', 'stdout is only ever the snapshot id');
  assert.match(run.stderr, /needs LUXOR_API_KEY/);
  assert.match(run.stderr, /node --env-file=\.env scripts\/luxor-setup\.mjs/);
});

test('the command: a key of the wrong shape is refused too, and is never echoed', () => {
  const env = { ...process.env, LUXOR_API_KEY: 'wrong-shape-secret-value' };
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'scripts', 'luxor-setup.mjs')], { env, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.equal((run.stdout + run.stderr).includes('wrong-shape-secret-value'), false);
});
