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
// The same renderer also draws the picture of a home ("show me the house", renderPicture below): the same kind
// of VM from the same snapshot, a page of ours drawn by headless Chrome into a PNG (turned into a JPEG), and the
// machine's own answers (kernel, cores, memory, Chrome version) reported as the job really happens.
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

// ---- the picture of a home ----

/** Where the picture job lives in the VM: the sandbox user's home, which always exists (no folder has to be made first). */
export const HOUSE_DIR = '/home/tenki';
export const DEFAULT_PICTURE_TIMEOUT_MS = 40_000; // one whole picture: about 5 seconds from a snapshot, the rest is room for a slow start
const MAX_PICTURE_BYTES = 8 * 1024 * 1024;
const MIN_PICTURE_BYTES = 200;

/** Asks the machine who it is: kernel, cores, memory in MB and the Chrome version. Four short lines, nothing invented. */
export const MACHINE_SCRIPT = [
  'echo "kernel=$(uname -sr)"',
  'echo "cores=$(nproc)"',
  `echo "memory_mb=$(awk '/^MemTotal:/ {print int($2/1024)}' /proc/meminfo)"`,
  'echo "chrome=$(google-chrome --version 2>/dev/null || google-chrome-stable --version 2>/dev/null)"',
].join('\n');

/**
 * Headless Chrome to a PNG of exactly width x height, then a JPEG of it (ImageMagick, quality 88) when `convert` is
 * there, else the PNG stays. No network for the page (every host name fails), a throwaway profile, a hard time limit.
 * The last line it prints says which file to read: `jpeg` or `png`.
 */
export function chromeShotScript({ dir = HOUSE_DIR, width, height, limitSec = 25 } = {}) {
  return [
    'set -eu',
    `cd ${dir}`,
    'CHROME="$(command -v google-chrome || command -v google-chrome-stable || true)"',
    '[ -n "$CHROME" ] || { echo "Chrome is not installed in this sandbox" >&2; exit 127; }',
    `timeout ${limitSec} "$CHROME" --headless=new --no-sandbox --disable-gpu --disable-dev-shm-usage --disable-extensions --no-first-run --hide-scrollbars --force-device-scale-factor=1 --window-size=${width},${height} --virtual-time-budget=4000 --user-data-dir=${dir}/house-profile --host-resolver-rules="MAP * ~NOTFOUND" --screenshot=${dir}/house.png file://${dir}/house.html >/dev/null`,
    `test -s ${dir}/house.png`,
    `if command -v convert >/dev/null 2>&1 && convert ${dir}/house.png -background white -flatten -strip -quality 88 jpg:${dir}/house.jpg 2>/dev/null && test -s ${dir}/house.jpg; then echo jpeg; else echo png; fi`,
  ].join('\n');
}

/** What the machine answered ({kernel, cores, memoryMb, chromeVersion}); a line it did not answer well is null, never guessed. */
export function parseMachine(output) {
  const lines = new Map();
  for (const line of String(output ?? '').split(/\r?\n/)) {
    const at = line.indexOf('=');
    if (at > 0) lines.set(line.slice(0, at).trim(), line.slice(at + 1).trim());
  }
  const whole = (v) => (/^\d{1,7}$/.test(v ?? '') ? Number(v) : null);
  const kernel = lines.get('kernel') ?? '';
  const chrome = lines.get('chrome') ?? '';
  return {
    kernel: /^[\w .+~-]{1,60}$/.test(kernel) ? kernel : null,
    cores: whole(lines.get('cores')),
    memoryMb: whole(lines.get('memory_mb')),
    chromeVersion: /(\d+\.\d+\.\d+\.\d+)/.exec(chrome)?.[1] ?? null, // a number it printed, never the words of an error
  };
}

/**
 * What the bytes of a picture really are: {mime, width, height} read from the file's own header (PNG, or JPEG up to its
 * frame header), or null when they are neither. Nothing is taken from a file name or a claim.
 */
export function imageInfo(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < 24) return null;
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47 && bytes[4] === 0x0d && bytes[5] === 0x0a && bytes[6] === 0x1a && bytes[7] === 0x0a) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const width = view.getUint32(16);
    const height = view.getUint32(20);
    return width > 0 && height > 0 ? { mime: 'image/png', width, height } : null;
  }
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return null;
  let i = 2;
  while (i + 9 < bytes.length) {
    if (bytes[i] !== 0xff) return null;
    const marker = bytes[i + 1];
    if (marker === 0xff) {
      i++; // fill byte
      continue;
    }
    const length = (bytes[i + 2] << 8) | bytes[i + 3];
    const frame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (frame) {
      const height = (bytes[i + 5] << 8) | bytes[i + 6];
      const width = (bytes[i + 7] << 8) | bytes[i + 8];
      return width > 0 && height > 0 ? { mime: 'image/jpeg', width, height } : null;
    }
    if (length < 2) return null;
    i += 2 + length;
  }
  return null;
}

/** Error thrown by a render. code: NOT_CONFIGURED, BUSY, TIMEOUT, RENDER_FAILED (or ABORTED when the caller left). `step` says where it stopped. */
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

/**
 * One command in the VM, as bash. A job that outlives its time is TIMEOUT, a failing one RENDER_FAILED.
 * `left()` is the job's own clock (it throws TIMEOUT when the budget is gone), `step()` names where the job is.
 */
async function runBash(session, script, what, { capMs, left, step }) {
  const result = await session.exec('bash', { args: ['-lc', script], timeoutMs: Math.min(left(), capMs ?? Infinity) });
  if (result.status === 'TIMED_OUT') throw new LuxorError('TIMEOUT', `${what} ran out of time in the sandbox`, { step: step() });
  if (result.status !== 'SUCCEEDED' || result.exitCode !== 0) {
    throw new LuxorError('RENDER_FAILED', `${what} failed in the sandbox (exit ${result.exitCode}): ${tail(text(result.stderr) || text(result.stdout))}`, { step: step() });
  }
  return text(result.stdout);
}

/** The typed code of anything a job threw: a LuxorError keeps its own, an SDK error is read by its name. */
function failureCode(err) {
  if (err instanceof LuxorError) return err.code;
  if (/^(?:Missing|Invalid)AuthTokenError$/.test(String(err?.name))) return 'NOT_CONFIGURED';
  return /timeout|timedout|abort/i.test(String(err?.name)) ? 'TIMEOUT' : 'RENDER_FAILED';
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

  /** Close the VM. It never throws, and never waits for ever. True when the VM answered that it is closed. */
  async function closeQuietly(session) {
    try {
      await withTimeout(Promise.resolve(session.close()), CLOSE_WAIT_MS, () => new Error('close timed out'));
      return true;
    } catch (err) {
      log(`[luxor] could not close session ${session.id}: ${err?.name || 'Error'} (it ends by itself at its time limit)`);
      return false;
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
        const bash = (script, what, capMs) => runBash(session, script, what, { capMs, left, step: () => step });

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
        const code = failureCode(err);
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

  /**
   * Draw one page (the picture of a home) in a fresh sandbox and give back the screenshot. The whole job is one VM
   * from the snapshot: ask the machine who it is and write the page and let Chrome draw it, at the same time, then
   * read the picture and close the VM. Needs the snapshot (Chrome is not installed here: that takes minutes).
   * @param {{html: string, width?: number, height?: number, timeoutMs?: number, signal?: AbortSignal,
   *          onStep?: (step: object) => void, onPicture?: (picture: object) => void}} job
   *   onStep is called as the job really goes, with the machine's own numbers (all `ms` are the length of that step):
   *   {step:'ready', ms, session, kernel, cores, memory_mb}, {step:'chrome', version}, {step:'drawn', ms} and, once the VM
   *   answered that it is closed, {step:'closed', ms, total_ms} (left out when closing failed or the job failed).
   *   onPicture({image, mime, width, height}) is called as soon as the picture is read, before the VM is closed.
   *   Neither can break the job: what they throw is dropped. `signal`: when it aborts the job ends at its next step
   *   and the VM is closed.
   * @returns {Promise<{image: Uint8Array, mime: string, width: number, height: number, proof: object}>}
   *   width and height are read from the picture itself. proof: sessionId, kernel, cores, memoryMb, chromeVersion,
   *   readyMs, drawMs, closeMs (null when closing failed), ms (all of it), fromSnapshot.
   * @throws {LuxorError} NOT_CONFIGURED (no key or no snapshot), BUSY, TIMEOUT, RENDER_FAILED, ABORTED
   */
  async function renderPicture({ html, width = 1080, height = 1350, timeoutMs, signal, onStep, onPicture } = {}) {
    if (!configured() || !snapshot()) throw new LuxorError('NOT_CONFIGURED', 'the picture needs LUXOR_API_KEY and LUXOR_SNAPSHOT_ID');
    if (typeof html !== 'string' || !html.trim()) throw new LuxorError('RENDER_FAILED', 'the picture needs an html document', { step: 'input' });
    for (const side of [width, height]) {
      if (!Number.isInteger(side) || side < 200 || side > 4000) throw new LuxorError('RENDER_FAILED', 'the picture has a bad size', { step: 'input' });
    }
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_PICTURE_TIMEOUT_MS;
    // What a caller does with a step is its own business: it can neither slow nor break the job.
    const emit = (event) => {
      try {
        Promise.resolve(onStep?.(event)).catch(() => {});
      } catch {
        // dropped
      }
    };

    await gate.acquire();
    const started = now();
    const deadline = started + budget;
    let step = 'create';
    const proof = { sessionId: null, kernel: null, cores: null, memoryMb: null, chromeVersion: null, readyMs: 0, drawMs: 0, closeMs: null, ms: 0, fromSnapshot: true };

    const work = (async () => {
      let session = null;
      let result = null;
      try {
        const left = () => {
          if (signal?.aborted) throw new LuxorError('ABORTED', 'the caller left', { step });
          const remaining = deadline - now();
          if (remaining <= 0) throw new LuxorError('TIMEOUT', 'the picture job ran out of time', { step });
          return remaining;
        };
        const bash = (script, what, capMs) => runBash(session, script, what, { capMs, left, step: () => step });

        left(); // a caller that left while it waited for a place never starts a VM
        const api = await getClient();
        session = await api.create({
          name: `house-${randomBytes(4).toString('hex')}`,
          tags: ['wheres-it', 'house'],
          maxDurationMs: budget + 120_000, // if we could not close it, the VM still ends soon
          waitTimeoutMs: left(),
          snapshotId: snapshot(),
        });
        proof.sessionId = String(session.id);
        proof.readyMs = now() - started;

        // Two things at once on the same machine, so the whole job is one round trip shorter: it is asked who it is,
        // while the page is written and drawn.
        step = 'draw';
        const drawStarted = now();
        const asked = bash(MACHINE_SCRIPT, 'the machine check', 20_000).then((out) => {
          Object.assign(proof, parseMachine(out));
          emit({ step: 'ready', ms: proof.readyMs, session: proof.sessionId, kernel: proof.kernel, cores: proof.cores, memory_mb: proof.memoryMb });
          emit({ step: 'chrome', version: proof.chromeVersion });
        });
        const drawn = (async () => {
          left();
          await session.writeFile(`${HOUSE_DIR}/house.html`, html);
          const kind = (await bash(chromeShotScript({ width, height, limitSec: Math.max(8, Math.min(25, Math.floor(left() / 1000) - 2)) }), 'Chrome', 60_000)).trim().split(/\r?\n/).pop();
          proof.drawMs = now() - drawStarted;
          await asked; // the steps always come in the order ready, chrome, drawn, whichever answer was first
          emit({ step: 'drawn', ms: proof.drawMs });
          return kind === 'jpeg' ? 'house.jpg' : 'house.png';
        })();
        const [, file] = await Promise.all([asked, drawn]);

        step = 'read';
        left();
        const image = await session.readFile(`${HOUSE_DIR}/${file}`);
        const info = image instanceof Uint8Array && image.length >= MIN_PICTURE_BYTES ? imageInfo(image) : null;
        if (!info) throw new LuxorError('RENDER_FAILED', 'Chrome did not produce a picture', { step });
        if (image.length > MAX_PICTURE_BYTES) throw new LuxorError('RENDER_FAILED', 'the picture is too large to send', { step });
        result = { image, mime: info.mime, width: info.width, height: info.height, proof };
        try {
          onPicture?.({ image, mime: info.mime, width: info.width, height: info.height });
        } catch {
          // dropped
        }
        return result;
      } catch (err) {
        result = null;
        // Only the code, the step and the error name are logged: never the document or a key.
        log(`[luxor] house failed code=${failureCode(err)} step=${err?.step ?? step} err=${err?.name || 'Error'}`);
        if (err instanceof LuxorError) throw err;
        throw new LuxorError(failureCode(err), `the sandbox failed at step "${step}" (${err?.name || 'Error'})`, { cause: err, step });
      } finally {
        if (session) {
          const closing = now();
          const closed = await closeQuietly(session);
          proof.ms = now() - started;
          if (closed) proof.closeMs = proof.ms - (closing - started);
          // Only a job that went well says it is closed, and only after the VM itself said so.
          if (result && closed) {
            emit({ step: 'closed', ms: proof.closeMs, total_ms: proof.ms });
            log(`[luxor] house ok session=${proof.sessionId} chrome=${proof.chromeVersion} ready=${proof.readyMs}ms draw=${proof.drawMs}ms close=${proof.closeMs}ms total=${proof.ms}ms bytes=${result.image.length} ${result.mime} ${result.width}x${result.height}`);
          }
        }
        gate.release();
      }
    })();
    work.catch(() => {}); // when the failsafe below fires first, the job still ends (and closes its VM) on its own

    return withTimeout(work, budget + graceMs, () => new LuxorError('TIMEOUT', 'the picture job did not answer in time', { step }));
  }

  return {
    configured,
    /** True when a picture can be made here: the key and the snapshot (without the snapshot Chrome would be installed, which takes minutes). */
    pictureConfigured: () => configured() && Boolean(snapshot()),
    renderPdf,
    renderPicture,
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

/** Draw a picture with the shared renderer (see createLuxorRenderer().renderPicture). */
export const renderPictureInSandbox = (job) => sharedRenderer().renderPicture(job);

/** True when this process can draw pictures: the key and LUXOR_SNAPSHOT_ID (read from the environment now). */
export const pictureConfigured = () => sharedRenderer().pictureConfigured();
