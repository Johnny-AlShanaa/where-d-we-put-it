// A fake Luxor Sandbox client for tests. It behaves like the SDK surface src/luxor.js uses (create -> session
// with id, exec, writeFile, readFile, close) and records everything. No network, no key. Never used outside tests.
import { INSTALL_SCRIPT, MACHINE_SCRIPT } from '../src/luxor.js';

export const CHROME_VERSION = '131.0.6778.85';
const enc = (s) => new TextEncoder().encode(s);

/** What the fake machine says about itself (the answers of MACHINE_SCRIPT). */
export const FAKE_MACHINE = Object.freeze({ kernel: 'Linux 6.18.67', cores: 2, memoryMb: 1964 });

/** A picture that is a real JPEG as far as its header goes: the right sizes in the frame header, then filler. */
export function fakeJpeg(width = 1080, height = 1320, size = 4000) {
  const head = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const frame = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03, 0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01];
  const bytes = new Uint8Array(Math.max(size, head.length + frame.length + 4));
  bytes.set(head, 0);
  bytes.set(frame, head.length);
  bytes.set([0xff, 0xd9], bytes.length - 2);
  return bytes;
}

/** A picture that is a real PNG as far as its signature and header chunk go. */
export function fakePng(width = 1080, height = 1320, size = 4000) {
  const bytes = new Uint8Array(Math.max(size, 40));
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

/** Bytes that look like a PDF to the renderer's check (header and size). */
export const fakePdf = (marker = 'fake test pdf') => enc(`%PDF-1.4\n%${marker}\n${'0 obj\n'.repeat(30)}%%EOF\n`);

/**
 * @param {{failCreate?: Error, onExec?: (script: string, info: object) => object | Promise<object> | undefined,
 *   writeError?: Error, readBack?: Uint8Array | null, closeError?: Error, createGate?: Promise<void>, pdf?: Uint8Array,
 *   picture?: Uint8Array | null, noConvert?: boolean, machine?: string}} [opts]
 *   picture: what Chrome draws for the picture job (a JPEG of 1080x1320 by default; null: nothing is written); noConvert: the
 *   machine has no ImageMagick, so the PNG is what is read; machine: the whole answer of MACHINE_SCRIPT instead of the default.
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
          else if (script === MACHINE_SCRIPT) {
            stdout = opts.machine ?? `kernel=${FAKE_MACHINE.kernel}\ncores=${FAKE_MACHINE.cores}\nmemory_mb=${FAKE_MACHINE.memoryMb}\nchrome=Google Chrome ${CHROME_VERSION}\n`;
          } else if (script.includes('--screenshot=')) {
            const dir = /cd (\S+)/.exec(script)?.[1] ?? '/home/tenki';
            const drawn = opts.picture === undefined ? (opts.noConvert ? fakePng() : fakeJpeg()) : opts.picture;
            if (drawn) disk.set(opts.noConvert ? `${dir}/house.png` : `${dir}/house.jpg`, drawn);
            stdout = opts.noConvert ? 'png\n' : 'jpeg\n';
          } else if (script.includes('--print-to-pdf')) disk.set('/home/tenki/job/out.pdf', opts.readBack === undefined ? (opts.pdf ?? fakePdf()) : opts.readBack);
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
