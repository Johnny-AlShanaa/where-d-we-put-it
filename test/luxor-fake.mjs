// A fake Luxor Sandbox client for tests. It behaves like the SDK surface src/luxor.js uses (create -> session
// with id, exec, writeFile, readFile, close) and records everything. No network, no key. Never used outside tests.
import { INSTALL_SCRIPT } from '../src/luxor.js';

export const CHROME_VERSION = '131.0.6778.85';
const enc = (s) => new TextEncoder().encode(s);

/** Bytes that look like a PDF to the renderer's check (header and size). */
export const fakePdf = (marker = 'fake test pdf') => enc(`%PDF-1.4\n%${marker}\n${'0 obj\n'.repeat(30)}%%EOF\n`);

/**
 * @param {{failCreate?: Error, onExec?: (script: string, info: object) => object | Promise<object> | undefined,
 *   writeError?: Error, readBack?: Uint8Array | null, closeError?: Error, createGate?: Promise<void>, pdf?: Uint8Array}} [opts]
 *   onExec may return a result override ({status, exitCode, stdout, stderr}) or a promise that never ends.
 */
export function fakeLuxor(opts = {}) {
  const rec = { created: [], exec: [], writes: [], reads: [], closed: [], sessions: [] };
  let n = 0;
  const client = {
    ...rec,
    async create(options) {
      rec.created.push(options);
      if (opts.createGate) await opts.createGate;
      if (opts.failCreate) throw opts.failCreate;
      const id = `sbx_test_${++n}`;
      const disk = new Map();
      const session = {
        id,
        disk,
        async exec(command, o) {
          const script = o?.args?.[1] ?? '';
          const info = { id, command, args: o?.args, script, timeoutMs: o?.timeoutMs };
          rec.exec.push(info);
          const override = opts.onExec ? await opts.onExec(script, info) : undefined;
          if (override) return { status: 'SUCCEEDED', exitCode: 0, stdout: new Uint8Array(), stderr: new Uint8Array(), durationMs: 1, ...override };
          let stdout = '';
          if (script === INSTALL_SCRIPT) stdout = `Google Chrome ${CHROME_VERSION}\n`;
          else if (script.trim() === 'google-chrome --version') stdout = `Google Chrome ${CHROME_VERSION}\n`;
          else if (script.includes('--print-to-pdf')) disk.set('/home/tenki/job/out.pdf', opts.readBack === undefined ? (opts.pdf ?? fakePdf()) : opts.readBack);
          return { status: 'SUCCEEDED', exitCode: 0, stdout: enc(stdout), stderr: new Uint8Array(), durationMs: 1 };
        },
        async writeFile(path, data) {
          if (opts.writeError) throw opts.writeError;
          rec.writes.push({ id, path, data });
          disk.set(path, typeof data === 'string' ? enc(data) : data);
        },
        async readFile(path) {
          rec.reads.push({ id, path });
          const bytes = disk.get(path);
          if (!bytes) throw Object.assign(new Error('no such file'), { name: 'NotFoundError' });
          return bytes;
        },
        async close() {
          rec.closed.push(id);
          if (opts.closeError) throw opts.closeError;
        },
      };
      rec.sessions.push(session);
      return session;
    },
  };
  return client;
}

/** A promise you resolve by hand. */
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A manual clock for the renderer's `now`. */
export function manualClock(start = 1_800_000_000_000) {
  const clock = { t: start, now: () => clock.t };
  return clock;
}
