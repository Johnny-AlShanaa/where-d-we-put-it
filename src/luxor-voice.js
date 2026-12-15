// Voice messages to text, in a fresh Luxor Sandbox VM (the same sandbox service the home list uses, see src/luxor.js).
//
// One job per audio file: create a session from the voice snapshot (LUXOR_VOICE_SNAPSHOT_ID, which already holds
// Python, the pinned packages of scripts/voice-requirements.txt and the speech model "small"), write the audio and
// src/voice-transcribe.py into it, run the script, read ONE json line back, close the session. The audio only ever
// exists in that VM (and in our server's memory on the way there): it is never written to our disk or database,
// and the VM is closed in a `finally`, on success, on every error and on every timeout. A VM that could not be
// closed still ends by itself at its own time limit.
//
// The model is open (faster-whisper, int8, 4 CPU threads). Which language it writes is decided in the script: its own
// guess when it is sure, else the best of the languages the bot speaks (two seconds of English with an accent were
// heard as Persian, and the words were nonsense). It makes up sentences on silence or noise, so
// three things guard that: the voice activity filter inside the script cuts silence and plain noise first, then
// Whisper's own numbers for every sentence (no-speech probability, average log probability, compression ratio)
// are checked HERE (judgeFile, tested with canned numbers), and a short list of phrases that are known inventions
// is dropped. A doubtful result is "nothing heard", never a guess.
//
// The client is injectable (tests pass a fake with create(options) -> session). The real SDK is imported lazily,
// only when the key is set and a job is really started. The key and the snapshot id come from the environment only;
// the key is never logged. Only the session id, the step, the error name and milliseconds are logged, never audio
// and never text.
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { baseLang, SUPPORTED_LANGS } from './lang.js';
import { createGate, createSdkClient, LuxorError, luxorConfigured, withTimeout } from './luxor.js';

export const VOICE_HOME = '/home/tenki/voice';
export const VOICE_JOB_DIR = '/home/tenki/voice-job';
export const VOICE_PYTHON = `${VOICE_HOME}/venv/bin/python`;
export const VOICE_MODEL_DIR = `${VOICE_HOME}/model-small`;
/** The speech model: "small" (the faster ones are wrong too often, "medium" needs 11 s). */
export const VOICE_MODEL = 'small';
/** The exact model files (commit of the public model repository), so the snapshot is the same every time. */
export const VOICE_MODEL_REVISION = '536b0662742c02347bc0e980a01041f333bce120';
/** Size of the VM for a job and for the setup (a snapshot keeps the size it was taken with). */
export const VOICE_RESOURCES = Object.freeze({ cpuCores: 4, memoryMb: 4096, diskSizeGb: 10 });

/** About one minute of speech at most: longer is answered with a friendly "please send a shorter one". */
export const MAX_AUDIO_SECONDS = 60;
export const DEFAULT_VOICE_TIMEOUT_MS = 15_000; // the whole VM job: create, upload, transcribe, read back
export const DEFAULT_VOICE_MAX_CONCURRENT = 3; // VMs at once for voice, from this server (the home list has its own 2)
export const DEFAULT_VOICE_QUEUE_WAIT_MS = 3_000; // how long a job may wait for one of those places
const HARD_STOP_GRACE_MS = 3_000; // the deadline is checked between steps; this is the failsafe for a hung call
const CLOSE_WAIT_MS = 20_000;
const MAX_TEXT_CHARS = 2_000;
const MAX_SEGMENTS = 200;

/** Whisper's own numbers for one sentence. Past any of these the sentence is doubtful and is dropped. */
export const DOUBT = Object.freeze({
  noSpeechProb: 0.6, // above: the model itself thinks nobody is speaking
  avgLogprob: -1.0, // below: the model is not sure of its own words
  compressionRatio: 2.4, // above: the same sounds over and over, the usual noise invention
});

// Sentences the model is known to invent on silence or noise (subtitle credits and "thanks for watching").
// Nobody says these to a home memory, so they are dropped even when the numbers look fine.
const INVENTED_RE = /amara\.org|thanks? (?:you )?for watching|subscribe to (?:my|the|our) channel|untertitel(?:ung)? (?:im auftrag|von|der)|sous-titr|subt[ií]tulos? (?:realizados|por)/i;

const SNAPSHOT_ID_RE = /^[\w.:-]{3,120}$/;

/** The voice snapshot id from the environment, or '' when it is missing or not shaped like an id. */
export const voiceSnapshotId = (env = process.env) => {
  const id = String(env.LUXOR_VOICE_SNAPSHOT_ID ?? '').trim();
  return SNAPSHOT_ID_RE.test(id) ? id : '';
};

let scriptText = null;
/** The Python script that runs inside the VM (read once). */
export function transcribeScript() {
  scriptText ??= readFileSync(new URL('./voice-transcribe.py', import.meta.url), 'utf8');
  return scriptText;
}

/** The shell script that builds the voice snapshot (scripts/luxor-voice-setup.mjs): venv, pinned packages, model. */
export const VOICE_INSTALL_SCRIPT = [
  'set -euo pipefail',
  'export DEBIAN_FRONTEND=noninteractive',
  // The package mirror can refuse a download now and then (a 403 that passes on the next try).
  'retry() { for i in 1 2 3 4; do "$@" && return 0; echo "retry $i: $1 $2" >&2; sleep $((i * 3)); done; return 1; }',
  `mkdir -p ${VOICE_HOME} ${VOICE_JOB_DIR}`,
  // The base image usually can make a venv already. If not, install the one package it needs (some index files
  // answer 403, which does not matter for that).
  `if ! python3 -m venv ${VOICE_HOME}/venv 2>/dev/null; then`,
  `  rm -rf ${VOICE_HOME}/venv`,
  '  sudo apt-get update -y -q || true',
  '  retry sudo apt-get install -y -q --no-install-recommends python3-venv',
  `  python3 -m venv ${VOICE_HOME}/venv`,
  'fi',
  // Only wheels (nothing is compiled), only the versions in the file.
  `retry ${VOICE_HOME}/venv/bin/pip install --only-binary=:all: --no-input -q -r ${VOICE_HOME}/requirements.txt`,
  `retry ${VOICE_PYTHON} -c "from faster_whisper import download_model; download_model('${VOICE_MODEL}', output_dir='${VOICE_MODEL_DIR}', revision='${VOICE_MODEL_REVISION}')"`,
  // The self-check the snapshot is taken after: the real packages import and the model files are there.
  `${VOICE_PYTHON} -c "import av, ctranslate2, faster_whisper; print('faster-whisper', faster_whisper.__version__, 'av', av.__version__, 'ctranslate2', ctranslate2.__version__)"`,
  `test -s ${VOICE_MODEL_DIR}/model.bin`,
].join('\n');

const text = (bytes) => (typeof bytes === 'string' ? bytes : bytes ? new TextDecoder().decode(bytes) : '');
const tail = (s, n = 240) => String(s).trim().slice(-n);
const num = (v, fallback) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);

/** True when a sentence of the model is doubtful (see DOUBT) or one of the known inventions. */
export function isDoubtful(seg) {
  const words = String(seg?.text ?? '').replace(/\[[^\]]*\]|\([^)]*\)|[♪♫]/g, ' '); // "[Music]", "(laughs)", note signs
  if (!/[\p{L}\p{N}]/u.test(words)) return true;
  if (INVENTED_RE.test(words)) return true;
  if (num(seg.compressionRatio, 0) > DOUBT.compressionRatio) return true;
  if (num(seg.avgLogprob, 0) < DOUBT.avgLogprob) return true;
  if (num(seg.noSpeechProb, 0) > DOUBT.noSpeechProb) return true;
  return false;
}

/**
 * What one file's measurements say. `tooLong` when the audio is longer than the limit; otherwise the text of
 * the sentences that are not doubtful, joined, and how many of each. An empty text means "nothing heard".
 * @param {object} file one entry of the script's `files`
 */
export function judgeFile(file) {
  const duration = num(file?.duration, 0);
  if (file?.tooLong === true || duration > MAX_AUDIO_SECONDS) return { tooLong: true, text: '', audioSeconds: duration, kept: 0, dropped: 0 };
  const segments = Array.isArray(file?.segments) ? file.segments.slice(0, MAX_SEGMENTS) : [];
  const kept = segments.filter((s) => !isDoubtful(s));
  const joined = kept
    .map((s) => String(s.text).replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join(' ')
    .slice(0, MAX_TEXT_CHARS)
    .trim();
  return {
    tooLong: false,
    text: joined,
    language: typeof file?.language === 'string' ? file.language.slice(0, 8) : null,
    heardAs: typeof file?.heardAs === 'string' ? file.heardAs.slice(0, 8) : null,
    audioSeconds: duration,
    kept: kept.length,
    dropped: segments.length - kept.length,
  };
}

/** The script's one json line out of a command's stdout, or null when it is not there or not the expected shape. */
export function parseScriptOutput(stdout) {
  const lines = String(stdout ?? '').trim().split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === 'object' && typeof parsed.ok === 'boolean') return parsed;
    } catch {
      // not the json line; look at the one before it
    }
  }
  return null;
}

/**
 * @param {{client?: {create: Function}, env?: object, snapshotId?: string, maxConcurrent?: number,
 *          queueWaitMs?: number, graceMs?: number, now?: () => number, log?: (line: string) => void}} [opts]
 *   client: anything with create(options) -> session (tests pass a fake). Without it the SDK is used, but only
 *   when LUXOR_API_KEY is set. snapshotId defaults to env.LUXOR_VOICE_SNAPSHOT_ID (read on every job).
 */
export function createVoiceTranscriber({
  client,
  env = process.env,
  snapshotId,
  maxConcurrent = DEFAULT_VOICE_MAX_CONCURRENT,
  queueWaitMs = DEFAULT_VOICE_QUEUE_WAIT_MS,
  graceMs = HARD_STOP_GRACE_MS,
  now = Date.now,
  log = console.log,
} = {}) {
  const gate = createGate(maxConcurrent, queueWaitMs);
  let sdk = null;

  const snapshot = () => (snapshotId === undefined ? voiceSnapshotId(env) : SNAPSHOT_ID_RE.test(String(snapshotId).trim()) ? String(snapshotId).trim() : '');
  const configured = () => (Boolean(client) || luxorConfigured(env)) && Boolean(snapshot());

  async function getClient() {
    if (client) return client;
    sdk ??= createSdkClient(env);
    try {
      return await sdk;
    } catch (err) {
      sdk = null; // try again next time
      throw err;
    }
  }

  /** Close the VM. It never throws, and never waits for ever. */
  async function closeQuietly(session) {
    try {
      await withTimeout(Promise.resolve(session.close()), CLOSE_WAIT_MS, () => new Error('close timed out'));
    } catch (err) {
      log(`[luxor] could not close session ${session.id}: ${err?.name || 'Error'} (it ends by itself at its time limit)`);
    }
  }

  /**
   * Turn one audio file into text in a fresh VM.
   * @param {{audio: Uint8Array, timeoutMs?: number, lang?: string | null}} job
   *   lang: the language this person is usually answered in. A hint for unclear speech, never a limit.
   * @returns {Promise<{text: string, language: string | null, audioSeconds: number, kept: number, dropped: number,
   *   proof: {sessionId: string, readyMs: number, ms: number, runMs: number, loadMs: number}}>}
   *   text is '' when nothing was heard (silence, noise, only doubtful sentences).
   * @throws {LuxorError} NOT_CONFIGURED (no key or no snapshot), BUSY (all places taken), TIMEOUT,
   *   TOO_LONG (more than MAX_AUDIO_SECONDS of audio), FAILED
   */
  async function transcribe({ audio, timeoutMs, lang } = {}) {
    if (!configured()) throw new LuxorError('NOT_CONFIGURED', 'LUXOR_API_KEY or LUXOR_VOICE_SNAPSHOT_ID is not set');
    if (!(audio instanceof Uint8Array) || audio.length === 0) throw new LuxorError('FAILED', 'transcribe needs the audio bytes', { step: 'input' });
    const home = SUPPORTED_LANGS.includes(baseLang(lang)) ? baseLang(lang) : 'en';
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_VOICE_TIMEOUT_MS;

    await gate.acquire();
    const started = now();
    const deadline = started + budget;
    let step = 'create';

    const work = (async () => {
      let session = null;
      try {
        const left = () => {
          const remaining = deadline - now();
          if (remaining <= 0) throw new LuxorError('TIMEOUT', 'the voice job ran out of time', { step });
          return remaining;
        };

        const api = await getClient();
        session = await api.create({
          name: `voice-${randomBytes(4).toString('hex')}`,
          tags: ['wheres-it', 'voice'],
          snapshotId: snapshot(),
          allowOutbound: false, // the VM has no outbound network at all: the audio and the text cannot leave it
          maxDurationMs: budget + 120_000, // if we could not close it, the VM still ends soon
          waitTimeoutMs: left(),
        });
        const sessionId = String(session.id);
        const readyMs = now() - started;

        step = 'upload';
        left();
        await Promise.all([
          session.writeFile(`${VOICE_JOB_DIR}/transcribe.py`, transcribeScript()),
          session.writeFile(`${VOICE_JOB_DIR}/audio.bin`, audio),
        ]);

        step = 'transcribe';
        const result = await session.exec('bash', {
          args: ['-c', `cd ${VOICE_JOB_DIR} && HF_HUB_OFFLINE=1 ${VOICE_PYTHON} transcribe.py ${VOICE_MODEL_DIR} ${MAX_AUDIO_SECONDS} ${SUPPORTED_LANGS.join(',')} ${home} audio.bin`],
          timeoutMs: left(),
        });
        if (result.status === 'TIMED_OUT') throw new LuxorError('TIMEOUT', 'the transcription ran out of time in the sandbox', { step });
        const out = parseScriptOutput(text(result.stdout));
        if (result.status !== 'SUCCEEDED' || result.exitCode !== 0 || !out?.ok) {
          // The script names only the kind of failure; the rest of stderr is not kept (it could quote the audio's path or metadata).
          throw new LuxorError('FAILED', `the transcription failed in the sandbox (exit ${result.exitCode}${out?.error ? `, ${String(out.error).slice(0, 40)}` : `, ${tail(text(result.stderr), 80)}`})`, { step });
        }

        step = 'read';
        const file = Array.isArray(out.files) ? out.files[0] : null;
        if (!file || typeof file !== 'object') throw new LuxorError('FAILED', 'the transcription answered without a result', { step });
        const verdict = judgeFile(file);
        const ms = now() - started;
        const proof = { sessionId, readyMs, ms, runMs: num(file.ms, 0), loadMs: num(out.loadMs, 0) + num(out.importMs, 0) };
        if (verdict.tooLong) {
          log(`[luxor] voice too long session=${sessionId} audio=${verdict.audioSeconds}s total=${ms}ms`);
          throw new LuxorError('TOO_LONG', 'the audio is longer than the limit', { step });
        }
        log(`[luxor] voice ok session=${sessionId} ready=${readyMs}ms load=${proof.loadMs}ms run=${proof.runMs}ms total=${ms}ms audio=${verdict.audioSeconds}s len=${verdict.text.length} kept=${verdict.kept} dropped=${verdict.dropped} lang=${verdict.language ?? '-'} heard=${verdict.heardAs ?? '-'}/${num(file.languageProb, 0)}`);
        return { text: verdict.text, language: verdict.language, audioSeconds: verdict.audioSeconds, kept: verdict.kept, dropped: verdict.dropped, proof };
      } catch (err) {
        const known = err instanceof LuxorError;
        const timedOut = !known && /timeout|timedout|abort/i.test(String(err?.name));
        const notConfigured = !known && /^(?:Missing|Invalid)AuthTokenError$/.test(String(err?.name));
        const code = known ? err.code : notConfigured ? 'NOT_CONFIGURED' : timedOut ? 'TIMEOUT' : 'FAILED';
        if (code !== 'TOO_LONG') log(`[luxor] voice failed code=${code} step=${err?.step ?? step} err=${err?.name || 'Error'}`);
        if (known) throw err;
        throw new LuxorError(code, `the sandbox failed at step "${step}" (${err?.name || 'Error'})`, { cause: err, step });
      } finally {
        if (session) await closeQuietly(session);
        gate.release();
      }
    })();
    work.catch(() => {}); // when the failsafe below fires first, the job still ends (and closes its VM) on its own

    return withTimeout(work, budget + graceMs, () => new LuxorError('TIMEOUT', 'the voice job did not answer in time', { step }));
  }

  return {
    configured,
    transcribe,
    /** Jobs running and waiting right now (for tests and logs). */
    load: () => ({ active: gate.active, waiting: gate.waiting }),
  };
}

let shared = null;
/** The transcriber of this process: the real SDK, the key and the voice snapshot from the environment. */
export function sharedTranscriber() {
  shared ??= createVoiceTranscriber();
  return shared;
}
