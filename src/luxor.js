// Luxor Sandbox (Luxor Agent Cloud, npm @luxorai/sandbox): the one place where a home list becomes a PDF.
//
// Every list is rendered by a full headless Chrome inside a fresh, isolated Luxor Sandbox VM, never on our
// own server. The user's text and photos only meet Chrome inside that throwaway VM, which is closed (and
// thrown away) when the job ends, whatever the outcome.
//
// One job: create a session (from the snapshot LUXOR_SNAPSHOT_ID when there is one, which already holds
// Chrome and the fonts; else from the base image, installing Chrome first, which is slow), write the HTML
// and the photos into /home/tenki/job, optionally shrink the photos, run Chrome with --print-to-pdf, read
// the PDF back, close the session. What comes back is the real PDF and the real proof of the run:
// the session id, the Chrome version the VM reported and the milliseconds it took. Nothing is invented
// here: with no key (or a failing sandbox) the caller gets a typed error, never a made-up file.
//
// The client is injectable (`client.create(options)` returning a session with id, exec, writeFile,
// readFile and close), so tests run against a fake. The real SDK is imported lazily, only when the key
// is set and a job is really started. The key is read from the environment only and is never logged.
import { randomBytes } from 'node:crypto';

/** Where a job lives inside the VM. /home/tenki is the sandbox user's home (other absolute paths may be refused). */
export const JOB_DIR = '/home/tenki/job';
export const CHROME_DEB_URL = 'https://dl.google.com/linux/direct/google-chrome-stable_current_amd64.deb';
/** Size of the VM for a job and for the setup (a snapshot keeps the size it was taken with). */
export const SANDBOX_RESOURCES = Object.freeze({ cpuCores: 2, memoryMb: 2048, diskSizeGb: 10 });

export const DEFAULT_TIMEOUT_MS = 120_000; // one whole job, from the request to the PDF in memory
export const DEFAULT_INSTALL_TIMEOUT_MS = 420_000; // the job when there is no snapshot: Chrome is installed first
export const DEFAULT_MAX_CONCURRENT = 2; // VMs at once, from this server
export const DEFAULT_QUEUE_WAIT_MS = 20_000; // how long a job may wait for one of those places
export const MAX_QUEUED = 4;
const HARD_STOP_GRACE_MS = 5_000; // the deadline is checked between steps; this is the failsafe for a hung call
const CLOSE_WAIT_MS = 20_000;
const MAX_PDF_BYTES = 30 * 1024 * 1024; // the SDK reads back at most 32 MiB
const FILE_PATH_RE = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const UPLOAD_PARALLEL = 6;

/** Installs Google Chrome and the fonts for Latin and Arabic (only what Chrome needs: no recommended extras) and ImageMagick to shrink photos. Runs as the sandbox user with sudo. */
export const INSTALL_SCRIPT = [
  'set -euo pipefail',
  'export DEBIAN_FRONTEND=noninteractive',
  'APT="sudo apt-get -y -q -o Acquire::Retries=5 --no-install-recommends"',
  // The package mirror can refuse a download now and then (a 403 that passes on the next try): every
  // network step is retried, and apt keeps what it already fetched, so a retry only asks for the rest.
  'retry() { for i in 1 2 3 4 5; do "$@" && return 0; echo "retry $i: $1 $2" >&2; sleep $((i * 3)); done; return 1; }',
  'retry sudo apt-get update -y -q',
  'retry $APT install ca-certificates curl fontconfig fonts-liberation fonts-noto-core fonts-noto-color-emoji',
  `retry curl -fsSL -o /tmp/chrome.deb ${CHROME_DEB_URL}`,
  'retry $APT install /tmp/chrome.deb',
  // ImageMagick shrinks phone photos (a few MB each) before Chrome embeds them, so the PDF stays small
  // enough for iMessage. Optional: without it the list still renders, with photos at full size.
  'retry $APT install imagemagick || echo "imagemagick could not be installed, photos stay full size" >&2',
  'rm -f /tmp/chrome.deb',
  'sudo fc-cache -f >/dev/null 2>&1 || true',
  'google-chrome --version',
].join('\n');

/** Shrinks every photo under photos/ in place (JPEG, at most 1000 px, upright). A photo that cannot be converted stays as it is. */
export const SHRINK_PHOTOS_SCRIPT = [
  `cd ${JOB_DIR}`,
  'if command -v convert >/dev/null 2>&1 && [ -d photos ]; then',
  '  find photos -type f -print0 | xargs -0 -r -P 4 -I{} sh -c \'convert "$1[0]" -auto-orient -colorspace sRGB -background white -flatten -resize "1000x1000>" -quality 78 "jpg:$1.tmp" 2>/dev/null && mv "$1.tmp" "$1" || rm -f "$1.tmp"\' _ {}',
  'fi',
  'true',
].join('\n');

/** Headless Chrome to PDF. No network for the page (every host name fails), a throwaway profile, a hard time limit. */
export function chromePrintScript({ dir = JOB_DIR, limitSec = 90 } = {}) {
  return [
    'set -eu',
    `cd ${dir}`,
    'CHROME="$(command -v google-chrome || command -v google-chrome-stable || true)"',
    '[ -n "$CHROME" ] || { echo "Chrome is not installed in this sandbox" >&2; exit 127; }',
    `timeout ${limitSec} "$CHROME" --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --disable-extensions --no-first-run --no-pdf-header-footer --user-data-dir=${dir}/profile --host-resolver-rules="MAP * ~NOTFOUND" --print-to-pdf=${dir}/out.pdf file://${dir}/list.html`,
    `test -s ${dir}/out.pdf`,
  ].join('\n');
}

/** Error thrown by a render. code: NOT_CONFIGURED, BUSY, TIMEOUT or RENDER_FAILED. `step` says where it stopped. */
export class LuxorError extends Error {
  constructor(code, message, { cause, step } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = 'LuxorError';
    this.code = code;
    if (step) this.step = step;
  }
}

/** A Luxor key has a known prefix. The value is never shown. */
export const isLuxorKey = (value) => typeof value === 'string' && /^(?:lx_|tk_)\S+$/.test(value.trim());

/** True when a LUXOR_API_KEY (right shape) is in the environment. */
export const luxorConfigured = (env = process.env) => isLuxorKey(env.LUXOR_API_KEY);

/** The real client: the SDK, imported only now. Throws LuxorError NOT_CONFIGURED without a usable key. */
export async function createSdkClient(env = process.env) {
  if (!luxorConfigured(env)) throw new LuxorError('NOT_CONFIGURED', 'LUXOR_API_KEY is not set');
  const { LuxorSandbox } = await import('@luxorai/sandbox');
  try {
    return new LuxorSandbox({ apiKey: env.LUXOR_API_KEY.trim() });
  } catch (err) {
    throw new LuxorError('NOT_CONFIGURED', 'the Luxor key was refused by the SDK', { cause: err });
  }
}

const text = (bytes) => (typeof bytes === 'string' ? bytes : bytes ? new TextDecoder().decode(bytes) : '');
const tail = (s, n = 240) => String(s).trim().slice(-n);

/** The version number out of `google-chrome --version` ("Google Chrome 131.0.6778.85"). */
export function chromeVersionFrom(output) {
  const line = String(output ?? '').trim().split(/\r?\n/).pop() ?? '';
  return /(\d+\.\d+\.\d+\.\d+)/.exec(line)?.[1] ?? (line.slice(0, 60) || 'unknown');
}

export function withTimeout(promise, ms, onTimeout) {
  let timer;
  const stop = new Promise((_, reject) => {
    timer = setTimeout(() => reject(onTimeout()), ms);
  });
  return Promise.race([promise, stop]).finally(() => clearTimeout(timer));
}

/** At most `max` jobs run at once; a few more may wait a short time, the rest are refused (BUSY). */
export function createGate(max, queueWaitMs) {
  let active = 0;
  const waiting = [];
  return {
    get active() {
      return active;
    },
    get waiting() {
      return waiting.length;
    },
    async acquire() {
      if (active < max) {
        active++;
        return;
      }
      if (waiting.length >= MAX_QUEUED) throw new LuxorError('BUSY', 'too many lists are being made right now');
      await new Promise((resolve, reject) => {
        const waiter = { resolve };
        waiter.timer = setTimeout(() => {
          waiting.splice(waiting.indexOf(waiter), 1);
          reject(new LuxorError('BUSY', 'all places for a sandbox job are taken'));
        }, queueWaitMs);
        waiting.push(waiter);
      });
    },
    release() {
      const next = waiting.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(); // the place passes to the next job
      } else {
        active--;
      }
    },
  };
}

async function inPool(list, size, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(size, list.length) }, async () => {
    while (next < list.length) {
      const mine = next++;
      await fn(list[mine]);
    }
  });
  await Promise.all(workers);
}

/**
 * @param {{client?: {create: Function}, env?: object, snapshotId?: string, maxConcurrent?: number,
 *          queueWaitMs?: number, graceMs?: number, now?: () => number, log?: (line: string) => void}} [opts]
 *   client: anything with create(options) -> session (tests pass a fake). Without it the SDK is used,
 *   but only when LUXOR_API_KEY is set. snapshotId defaults to env.LUXOR_SNAPSHOT_ID (read on every job).
 */
export function createLuxorRenderer({
  client,
  env = process.env,
  snapshotId,
  maxConcurrent = DEFAULT_MAX_CONCURRENT,
  queueWaitMs = DEFAULT_QUEUE_WAIT_MS,
  graceMs = HARD_STOP_GRACE_MS,
  now = Date.now,
  log = console.log,
} = {}) {
  const gate = createGate(maxConcurrent, queueWaitMs);
  let sdk = null;

  const configured = () => Boolean(client) || luxorConfigured(env);
  const snapshot = () => String(snapshotId ?? env.LUXOR_SNAPSHOT_ID ?? '').trim();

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
   * Render an HTML document to a PDF in a fresh sandbox.
   * @param {{html: string | ((proof: {sessionId: string, chromeVersion: string, readyMs: number}) => string),
   *          files?: {path: string, data: Uint8Array}[], optimizeImages?: boolean, timeoutMs?: number}} job
   *   html: the document, or a function that builds it once the VM has reported its session id and Chrome
   *   version (so the document can show them). files: written under /home/tenki/job as they are named,
   *   for example photos/p001.jpg. optimizeImages: shrink everything under photos/ in the VM first.
   * @returns {Promise<{pdf: Uint8Array, proof: {sessionId: string, chromeVersion: string, readyMs: number, ms: number, fromSnapshot: boolean}}>}
   * @throws {LuxorError} NOT_CONFIGURED (no key), BUSY (all places taken), TIMEOUT, RENDER_FAILED
   */
  async function renderPdf({ html, files = [], optimizeImages = false, timeoutMs } = {}) {
    if (!configured()) throw new LuxorError('NOT_CONFIGURED', 'LUXOR_API_KEY is not set');
    if (typeof html !== 'string' && typeof html !== 'function') throw new LuxorError('RENDER_FAILED', 'render needs an html document', { step: 'input' });
    for (const f of files) {
      if (!FILE_PATH_RE.test(f?.path ?? '') || f.path.split('/').includes('..') || !(f.data instanceof Uint8Array)) {
        throw new LuxorError('RENDER_FAILED', 'a file for the sandbox has a bad path or no bytes', { step: 'input' });
      }
    }
    const fromSnapshot = Boolean(snapshot());
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : fromSnapshot ? DEFAULT_TIMEOUT_MS : DEFAULT_INSTALL_TIMEOUT_MS;

    await gate.acquire();
    const started = now();
    const deadline = started + budget;
    let step = 'create';

    const work = (async () => {
      let session = null;
      try {
        const left = () => {
          const remaining = deadline - now();
          if (remaining <= 0) throw new LuxorError('TIMEOUT', 'the sandbox job ran out of time', { step });
          return remaining;
        };
        /** One command in the VM, as bash. A job that outlives its time is TIMEOUT, a failing one RENDER_FAILED. */
        const bash = async (script, what, capMs) => {
          const result = await session.exec('bash', { args: ['-lc', script], timeoutMs: Math.min(left(), capMs ?? Infinity) });
          if (result.status === 'TIMED_OUT') throw new LuxorError('TIMEOUT', `${what} ran out of time in the sandbox`, { step });
          if (result.status !== 'SUCCEEDED' || result.exitCode !== 0) {
            throw new LuxorError('RENDER_FAILED', `${what} failed in the sandbox (exit ${result.exitCode}): ${tail(text(result.stderr) || text(result.stdout))}`, { step });
          }
          return text(result.stdout);
        };

        const api = await getClient();
        const name = `home-list-${randomBytes(4).toString('hex')}`;
        const options = {
          name,
          tags: ['wheres-it', 'home-list'],
          maxDurationMs: budget + 120_000, // if we could not close it, the VM still ends soon
          waitTimeoutMs: left(),
          ...(fromSnapshot ? { snapshotId: snapshot() } : SANDBOX_RESOURCES),
        };
        session = await api.create(options);
        const sessionId = String(session.id);

        step = 'chrome';
        if (!fromSnapshot) await bash(INSTALL_SCRIPT, 'installing Chrome');
        const version = chromeVersionFrom(await bash('google-chrome --version', 'the Chrome check', 60_000));
        const proof = { sessionId, chromeVersion: version, readyMs: now() - started };

        step = 'write';
        const document = typeof html === 'function' ? html(proof) : html;
        if (typeof document !== 'string' || !document.trim()) throw new LuxorError('RENDER_FAILED', 'the document is empty', { step });
        const dirs = new Set(['']);
        for (const f of files) dirs.add(f.path.split('/').slice(0, -1).join('/'));
        await bash(`mkdir -p ${[...dirs].map((d) => `${JOB_DIR}/${d}`.replace(/\/$/, '')).join(' ')}`, 'preparing the job folder', 60_000);
        await session.writeFile(`${JOB_DIR}/list.html`, document);
        await inPool(files, UPLOAD_PARALLEL, async (f) => {
          left();
          await session.writeFile(`${JOB_DIR}/${f.path}`, f.data);
        });

        if (optimizeImages && files.length > 0) {
          step = 'photos';
          await bash(SHRINK_PHOTOS_SCRIPT, 'shrinking the photos', 120_000);
        }

        step = 'print';
        await bash(chromePrintScript({ limitSec: Math.max(10, Math.min(90, Math.floor(left() / 1000))) }), 'Chrome', 120_000);

        step = 'read';
        left();
        const pdf = await session.readFile(`${JOB_DIR}/out.pdf`);
        if (!(pdf instanceof Uint8Array) || pdf.length < 100 || text(pdf.subarray(0, 5)) !== '%PDF-') {
          throw new LuxorError('RENDER_FAILED', 'Chrome did not produce a PDF', { step });
        }
        if (pdf.length > MAX_PDF_BYTES) throw new LuxorError('RENDER_FAILED', 'the PDF is too large to send', { step });

        const ms = now() - started;
        log(`[luxor] render ok session=${sessionId} chrome=${version} ready=${proof.readyMs}ms total=${ms}ms files=${files.length} pdf=${pdf.length}B snapshot=${fromSnapshot}`);
        return { pdf, proof: { ...proof, ms, fromSnapshot } };
      } catch (err) {
        const known = err instanceof LuxorError;
        const timedOut = !known && /timeout|timedout|abort/i.test(String(err?.name));
        const notConfigured = !known && /^(?:Missing|Invalid)AuthTokenError$/.test(String(err?.name));
        const code = known ? err.code : notConfigured ? 'NOT_CONFIGURED' : timedOut ? 'TIMEOUT' : 'RENDER_FAILED';
        // Only the code, the step and the error name are logged: never the document, a photo or a key.
        log(`[luxor] render failed code=${code} step=${err?.step ?? step} err=${err?.name || 'Error'}`);
        if (known) throw err;
        throw new LuxorError(code, `the sandbox failed at step "${step}" (${err?.name || 'Error'})`, { cause: err, step });
      } finally {
        if (session) await closeQuietly(session);
        gate.release();
      }
    })();
    work.catch(() => {}); // when the failsafe below fires first, the job still ends (and closes its VM) on its own

    return withTimeout(work, budget + graceMs, () => new LuxorError('TIMEOUT', 'the sandbox job did not answer in time', { step }));
  }

  return {
    configured,
    renderPdf,
    /** Jobs running and waiting right now (for tests and logs). */
    load: () => ({ active: gate.active, waiting: gate.waiting }),
  };
}

let shared = null;
/** The renderer of this process: the real SDK, the key and the snapshot from the environment. */
export function sharedRenderer() {
  shared ??= createLuxorRenderer();
  return shared;
}

/** Render with the shared renderer (see createLuxorRenderer().renderPdf). */
export const renderPdfInSandbox = (job) => sharedRenderer().renderPdf(job);
