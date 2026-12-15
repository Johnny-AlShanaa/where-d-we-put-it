// scripts/luxor-voice-setup.mjs: the one-time voice snapshot setup, against a fake client (no network, no key, no model).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { VOICE_INSTALL_SCRIPT, VOICE_RESOURCES } from '../src/luxor-voice.js';
import { CHECK_WORDS, runVoiceSetup, VOICE_SNAPSHOT_NAME } from '../scripts/luxor-voice-setup.mjs';
import { fakeVoiceLuxor, fileResult, segment } from './voice-fake.mjs';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SPOKEN = [segment('Where are the scissors?'), segment('They are in the kitchen drawer.')];

function client(opts = {}) {
  const base = fakeVoiceLuxor({ files: [fileResult(SPOKEN, { duration: 4.14 })], ...opts });
  const calls = { snapshots: [], durable: [] };
  return Object.assign(base, {
    setupCalls: calls,
    async createSnapshotAndWait(sessionId, options) {
      calls.snapshots.push({ sessionId, options });
      if (opts.snapshotError) throw opts.snapshotError;
      return { id: 'snap_voice_42', name: options?.name };
    },
    async waitForSnapshotDurable(id, timeoutMs) {
      calls.durable.push({ id, timeoutMs });
      if (opts.durableError) throw opts.durableError;
      return { id };
    },
  });
}

test('setup: installs the pinned packages and the model in a fresh 4 core sandbox, snapshots it, closes it, proves the snapshot with a test transcription, returns the id', async () => {
  const api = client();
  const lines = [];
  const out = await runVoiceSetup(api, { say: (l) => lines.push(l) });
  assert.deepEqual(out, { snapshotId: 'snap_voice_42', ok: true });

  const [setupVm, proofVm] = api.created;
  assert.equal(setupVm.name, 'voice-setup');
  assert.equal(setupVm.cpuCores, VOICE_RESOURCES.cpuCores);
  assert.equal(setupVm.memoryMb, VOICE_RESOURCES.memoryMb);
  assert.equal(setupVm.snapshotId, undefined, 'the setup starts from the base image');

  // the pinned file goes in first, then the one install script runs with minutes of time
  const requirements = await readFile(path.join(ROOT, 'scripts', 'voice-requirements.txt'), 'utf8');
  assert.equal(api.writes[0].path, '/home/tenki/voice/requirements.txt');
  assert.equal(api.writes[0].data, requirements);
  const install = api.exec.find((e) => e.script === VOICE_INSTALL_SCRIPT);
  assert.ok(install, 'the install script runs');
  assert.ok(install.timeoutMs >= 10 * 60_000);

  assert.deepEqual(api.setupCalls.snapshots, [{ sessionId: 'sbx_test_1', options: { name: VOICE_SNAPSHOT_NAME, timeoutMs: 600_000 } }]);
  assert.equal(api.setupCalls.durable[0].id, 'snap_voice_42');
  assert.equal(proofVm.snapshotId, 'snap_voice_42', 'the proof starts from the new snapshot, through the bot\'s own transcriber');
  assert.ok(api.writes.some((w) => w.path.endsWith('/audio.bin') && w.data.length > 1000), 'the test sentence (an M4A) went in');
  assert.deepEqual(api.closed, ['sbx_test_1', 'sbx_test_2'], 'both sandboxes are closed');
  assert.ok(lines.some((l) => /test transcription ok: "Where are the scissors\? They are in the kitchen drawer\."/.test(l)));
});

test('setup: the test sentence is a real M4A and the words that must come back are in it', async () => {
  const bytes = await readFile(path.join(ROOT, 'scripts', 'voice-check.m4a'));
  assert.equal(bytes.toString('latin1', 4, 8), 'ftyp');
  assert.ok(bytes.length > 5_000 && bytes.length < 100_000);
  assert.deepEqual(CHECK_WORDS, ['scissors', 'drawer']);
});

test('setup: a failing install makes no snapshot, closes the sandbox and says so', async () => {
  const api = client({ onExec: (script) => (script === VOICE_INSTALL_SCRIPT ? { status: 'FAILED', exitCode: 1, stderr: new TextEncoder().encode('pip failed') } : undefined) });
  const lines = [];
  const out = await runVoiceSetup(api, { say: (l) => lines.push(l) });
  assert.deepEqual(out, { snapshotId: null, ok: false });
  assert.equal(api.setupCalls.snapshots.length, 0);
  assert.deepEqual(api.closed, ['sbx_test_1']);
  assert.ok(lines.some((l) => /install did not finish/.test(l)));
});

test('setup: a failing snapshot closes the sandbox and returns no id', async () => {
  const api = client({ snapshotError: Object.assign(new Error('no space'), { name: 'QuotaExceededError' }) });
  assert.deepEqual(await runVoiceSetup(api), { snapshotId: null, ok: false });
  assert.deepEqual(api.closed, ['sbx_test_1']);
});

test('setup: a snapshot whose test gives the wrong words, or fails, is still returned with ok false; a durable warning is not a failure', async () => {
  const wrong = client({ files: [fileResult([segment('Nothing like it.')])] });
  const lines = [];
  const first = await runVoiceSetup(wrong, { say: (l) => lines.push(l) });
  assert.equal(first.snapshotId, 'snap_voice_42');
  assert.equal(first.ok, false);
  assert.ok(lines.some((l) => /test transcription is wrong \(missing: scissors, drawer\)/.test(l)));
  assert.deepEqual(wrong.closed, ['sbx_test_1', 'sbx_test_2']);

  const broken = client({ exec: () => ({ status: 'FAILED', exitCode: 2 }) });
  const second = await runVoiceSetup(broken);
  assert.equal(second.snapshotId, 'snap_voice_42');
  assert.equal(second.ok, false);
  assert.deepEqual(broken.closed, ['sbx_test_1', 'sbx_test_2'], 'the test sandbox is closed too');

  const slow = client({ durableError: Object.assign(new Error('x'), { name: 'SnapshotWaitTimeoutError' }) });
  const warned = [];
  assert.deepEqual(await runVoiceSetup(slow, { say: (l) => warned.push(l) }), { snapshotId: 'snap_voice_42', ok: true });
  assert.ok(warned.some((l) => /warning: could not confirm/.test(l)));
});

test('the command: without a key it prints how to set it to stderr, nothing to stdout, exits 1 and calls nothing', () => {
  const env = { ...process.env, LUXOR_API_KEY: '' };
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'scripts', 'luxor-voice-setup.mjs')], { env, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '', 'stdout is only ever the snapshot id');
  assert.match(run.stderr, /needs LUXOR_API_KEY/);
  assert.match(run.stderr, /node --env-file=\.env scripts\/luxor-voice-setup\.mjs/);
});

test('the command: a key of the wrong shape is refused too, and is never echoed', () => {
  const env = { ...process.env, LUXOR_API_KEY: 'wrong-shape-secret-value' };
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'scripts', 'luxor-voice-setup.mjs')], { env, encoding: 'utf8' });
  assert.equal(run.status, 1);
  assert.equal(run.stdout, '');
  assert.equal((run.stdout + run.stderr).includes('wrong-shape-secret-value'), false);
});
