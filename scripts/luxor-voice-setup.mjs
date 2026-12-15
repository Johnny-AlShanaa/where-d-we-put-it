// One-time setup of the Luxor snapshot that turns voice messages into text.
//
//   node --env-file=.env scripts/luxor-voice-setup.mjs
//
// It starts a fresh Luxor Sandbox (4 CPU cores, 4 GB), installs Python packages in a venv, exactly the pinned
// versions of scripts/voice-requirements.txt and wheels only (faster-whisper and what it needs), downloads the
// speech model "small" at a fixed commit, checks that everything imports, takes a snapshot, closes the VM, and
// proves the snapshot: a NEW sandbox from it transcribes a short M4A (scripts/voice-check.m4a, a spoken
// sentence) through the same code the bot uses (src/luxor-voice.js), and the words have to come back.
// Progress goes to stderr. The ONLY thing printed to stdout is the snapshot id: put it in .env as
// LUXOR_VOICE_SNAPSHOT_ID (and in the host's variables). Ids are not secret. The API key is read from
// LUXOR_API_KEY and is never printed. Without the snapshot the bot still works, voice messages are just
// answered with one line that says to type them.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createSdkClient, luxorConfigured } from '../src/luxor.js';
import { createVoiceTranscriber, VOICE_HOME, VOICE_INSTALL_SCRIPT, VOICE_MODEL, VOICE_RESOURCES } from '../src/luxor-voice.js';

export const VOICE_SNAPSHOT_NAME = `voice-whisper-${VOICE_MODEL}`;
/** The words the test sentence ("Where are the scissors? They are in the kitchen drawer.") must give back. */
export const CHECK_WORDS = ['scissors', 'drawer'];
const decode = (bytes) => (bytes ? new TextDecoder().decode(bytes) : '');
const here = (name) => new URL(name, import.meta.url);

/**
 * The whole setup against a client (the SDK, or a fake in the tests).
 * @param {object} api LuxorSandbox-like: create, createSnapshotAndWait, waitForSnapshotDurable
 * @param {{say?: (line: string) => void, requirements?: string, checkAudio?: Uint8Array}} [opts]
 * @returns {Promise<{snapshotId: string | null, ok: boolean}>} ok is false when anything failed, including the test
 */
export async function runVoiceSetup(api, { say = () => {}, requirements = readFileSync(here('./voice-requirements.txt'), 'utf8'), checkAudio = readFileSync(here('./voice-check.m4a')) } = {}) {
  let session = null;
  let snapshotId = null;
  let ok = true;
  try {
    say('starting a sandbox (the base image)...');
    session = await api.create({
      name: 'voice-setup',
      tags: ['wheres-it', 'setup'],
      ...VOICE_RESOURCES,
      maxDurationMs: 40 * 60_000,
      waitTimeoutMs: 180_000,
    });
    say(`sandbox ${session.id} is up`);

    const mkdir = await session.exec('bash', { args: ['-c', `mkdir -p ${VOICE_HOME}`], timeoutMs: 60_000 });
    if (mkdir.status !== 'SUCCEEDED' || mkdir.exitCode !== 0) throw new Error('could not make the folder in the sandbox');
    await session.writeFile(`${VOICE_HOME}/requirements.txt`, requirements);

    say('installing the pinned packages and the speech model (a few minutes)...');
    const install = await session.exec('bash', { args: ['-c', VOICE_INSTALL_SCRIPT], timeoutMs: 15 * 60_000 });
    if (install.status !== 'SUCCEEDED' || install.exitCode !== 0) {
      throw new Error(`the install did not finish (${install.status}, exit ${install.exitCode}): ${decode(install.stderr).trim().slice(-400)}`);
    }
    say(`installed: ${decode(install.stdout).trim().split(/\r?\n/).pop()}`);

    say('taking the snapshot...');
    const snapshot = await api.createSnapshotAndWait(session.id, { name: VOICE_SNAPSHOT_NAME, timeoutMs: 10 * 60_000 });
    snapshotId = String(snapshot.id);
    say('snapshot is ready');
  } catch (err) {
    say(`failed: ${err?.name || 'Error'}: ${String(err?.message ?? err).slice(0, 500)}`);
    ok = false;
  } finally {
    if (session) {
      try {
        await session.close();
        say('the setup sandbox is closed');
      } catch (err) {
        say(`could not close the setup sandbox (${err?.name || 'Error'}); it ends by itself at its time limit`);
      }
    }
  }
  if (!snapshotId) return { snapshotId: null, ok: false };

  try {
    say('making the snapshot durable...');
    await api.waitForSnapshotDurable(snapshotId, 5 * 60_000);
  } catch (err) {
    say(`warning: could not confirm that the snapshot is stored for good (${err?.name || 'Error'}); it is usable now`);
  }

  // A real proof: a new sandbox from the snapshot transcribes the test sentence, through the bot's own code.
  try {
    say('checking the snapshot with a test transcription...');
    const transcriber = createVoiceTranscriber({ client: api, snapshotId, log: () => {} });
    const out = await transcriber.transcribe({ audio: new Uint8Array(checkAudio), timeoutMs: 90_000 });
    const lower = out.text.toLowerCase();
    const missing = CHECK_WORDS.filter((w) => !lower.includes(w));
    if (missing.length > 0) {
      say(`the snapshot was made but the test transcription is wrong (missing: ${missing.join(', ')}). Check it in the Luxor console before using it.`);
      ok = false;
    } else {
      say(`test transcription ok: "${out.text}" (${out.audioSeconds} s of audio, ready in ${(out.proof.readyMs / 1000).toFixed(1)} s, transcribed in ${(out.proof.runMs / 1000).toFixed(1)} s, whole job ${(out.proof.ms / 1000).toFixed(1)} s)`);
    }
  } catch (err) {
    say(`the snapshot was made but the test transcription failed (${err?.code ?? err?.name ?? 'Error'} at ${err?.step ?? '?'}). Check it in the Luxor console before using it.`);
    ok = false;
  }
  return { snapshotId, ok };
}

async function main() {
  const say = (line) => console.error(`[luxor-voice-setup] ${line}`);
  if (!luxorConfigured()) {
    console.error(`luxor-voice-setup needs LUXOR_API_KEY in the environment (a key that starts with lx_ or tk_) and did not find one.

Put it in .env (see .env.example), then run:
  node --env-file=.env scripts/luxor-voice-setup.mjs

Nothing was called. Exiting.`);
    process.exit(1);
  }
  let api;
  try {
    api = await createSdkClient();
  } catch (err) {
    say(`could not start the Luxor client (${err?.name || 'Error'}): ${String(err?.message ?? err).slice(0, 200)}`);
    process.exit(1);
  }
  const { snapshotId, ok } = await runVoiceSetup(api, { say });
  if (snapshotId) {
    console.log(snapshotId);
    say('done. Put that id in .env as LUXOR_VOICE_SNAPSHOT_ID.');
  }
  process.exitCode = ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
