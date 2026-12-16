// POST /api/demo/house: the live run for the visitors of the front page. They press "Draw this house" and watch a real
// machine do what "show me the house" does over iMessage: the sample home they changed in the try-out is drawn by headless
// Chrome inside a fresh Luxor sandbox (src/house-picture.js, src/luxor.js), and every step is sent as it really happens.
//
// Like the other demo routes: only when DEMO_API=1, the web session in the X-Demo-Session header, the same guard, no login,
// JSON in (the body may be empty), the same body limit. Problems before the stream starts are plain JSON ({error}): 400,
// 404, 405, 413, 415, 429 (with Retry-After and the scope), 503 not_configured, 409 nothing_saved. Then the answer is 200 and
// one JSON object per line (application/x-ndjson), written and flushed as it happens:
//   {"step":"start","items":14}
//   {"step":"ready","ms":980,"session":"sbx_...","kernel":"Linux 6.18.67","cores":2,"memory_mb":1964}
//   {"step":"chrome","version":"159.0.8154.58"}
//   {"step":"drawn","ms":1610}
//   {"step":"picture","type":"image/jpeg","width":1080,"height":1350,"data":"<base64>"}   as soon as it is read, before the VM is closed
//   {"step":"closed","ms":300,"total_ms":4900}                                              only after the VM said it is closed
// or, when it failed, as the last line: {"step":"error","code":"busy"|"timeout"|"failed"}. The numbers are the machine's own.
// A visitor who leaves in the middle ends the job: the VM is closed at the next step and nothing is written to a closed socket.
import { clientIp, demoApiEnabled } from './demo-guard.js';
import { SESSION_RE } from './demo.js';
import { fail, isJson, MAX_BODY_BYTES, readJson, sessionOf } from './home-api.js';
import { SUPPORTED_LANGS } from './lang.js';
import { pseudonym } from './privacy.js';

export const HOUSE_ROUTE = '/api/demo/house';

/** What the page is told about a failure: three words, never what the error said. */
const errorWord = (err) => (err?.code === 'BUSY' ? 'busy' : err?.code === 'TIMEOUT' ? 'timeout' : 'failed');

/**
 * @param {{sandbox: object, guard: {check: Function}, house?: {start: Function}, enabled?: () => boolean,
 *   log?: (line: string) => void}} opts
 *   sandbox: the web sandbox (src/demo.js), whose sample home is drawn. guard: the demo guard of the other demo routes.
 *   house: the picture maker (src/house-picture.js); without it the answer is 503 not_configured.
 */
export function createDemoHouseApi({ sandbox, guard, house, enabled = demoApiEnabled, log = console.log }) {
  return {
    /** Answer a request for the route. Returns false only when the path is not ours. */
    async handle(req, res, url) {
      if (url.pathname !== HOUSE_ROUTE) return false;
      try {
        await answer(req, res);
      } catch (err) {
        console.error('[house]', err?.code || err?.name || 'Error');
        if (!res.headersSent) fail(res, 500, 'server_error');
        else if (!res.writableEnded) res.end();
      }
      return true;
    },
  };

  /** Everything up to the stream: each problem is plain JSON and ends the request. */
  async function answer(req, res) {
    if (!enabled()) return void fail(res, 404, 'not found');
    if (req.method !== 'POST') return void fail(res, 405, 'method_not_allowed');
    if (!isJson(req)) return void fail(res, 415, 'unsupported_media_type');
    if (Number(req.headers['content-length']) > MAX_BODY_BYTES) return void fail(res, 413, 'body_too_large', {}, { Connection: 'close' });
    let body;
    try {
      body = await readJson(req);
    } catch (err) {
      return void fail(res, err.code === 'too_large' ? 413 : 400, err.code === 'too_large' ? 'body_too_large' : 'invalid_json');
    }

    const session = sessionOf(req);
    if (!SESSION_RE.test(session)) return void fail(res, 400, 'invalid_session');
    const ip = clientIp(req);
    const verdict = guard.check(ip, session);
    if (!verdict.ok) {
      log(`[api] ${HOUSE_ROUTE} over the ${verdict.scope} limit`);
      return void fail(res, 429, 'too_many_requests', {}, { 'Retry-After': String(verdict.retryAfterSec) });
    }
    if (body.lang !== undefined && !SUPPORTED_LANGS.includes(body.lang)) return void fail(res, 400, 'invalid_lang');
    if (!house) return void fail(res, 503, 'not_configured');

    const { homeId } = sandbox.homeFor(session);
    const started = house.start(sandbox.db, { homeId, lang: body.lang ?? 'en', keys: { session, ip } });
    if (!started.ok) {
      if (started.reason === 'empty') return void fail(res, 409, 'nothing_saved');
      if (started.reason === 'limit') return void fail(res, 429, 'too_many_requests', { scope: started.scope }, { 'Retry-After': String(started.retryAfterSec) });
      return void fail(res, 503, 'not_configured');
    }
    await stream(res, started, pseudonym(homeId), log);
  }
}

/** Run the job and write its steps, one line each, as they come. Never throws. */
async function stream(res, started, who, log) {
  res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Accel-Buffering': 'no', // a proxy in front must not hold the lines back
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
  });
  res.socket?.setNoDelay?.(true); // a line leaves at once, it does not wait to be joined with the next
  res.flushHeaders?.();

  // The visitor leaving ends the job at its next step: the VM is closed there.
  const left = new AbortController();
  let gone = false;
  res.once('close', () => {
    if (!res.writableFinished) {
      gone = true;
      left.abort();
    }
  });
  const write = (line) => {
    if (gone || res.writableEnded || res.destroyed) return;
    try {
      res.write(`${JSON.stringify(line)}\n`);
    } catch {
      gone = true; // a socket that is already closed is not a failure of ours
    }
  };

  const began = Date.now();
  write({ step: 'start', items: started.items });
  try {
    const out = await started.run({
      signal: left.signal,
      onStep: write,
      onPicture: ({ image, mime, width, height }) => write({ step: 'picture', type: mime, width, height, data: Buffer.from(image).toString('base64') }),
    });
    log(`[house] who=${who} ok items=${out.items} bytes=${out.image.length} ms=${Date.now() - began}`);
  } catch (err) {
    log(`[house] who=${who} ${gone ? 'left' : 'failed'}: ${err?.code || 'FAILED'}`);
    if (!gone) write({ step: 'error', code: errorWord(err) });
  }
  if (!res.writableEnded && !res.destroyed) res.end();
}
