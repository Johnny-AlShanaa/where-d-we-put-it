// HTTP side of the operator's stats page (docs/ADMIN.md). No UI lives here (public/admin.html).
//
//   POST /api/admin/session   {token}  trade the one-time magic link token for the admin_session cookie
//   POST /api/admin/logout             end the session
//   GET  /api/admin/stats              the counts (src/core/admin.js)
//
// Same rules as the owner's dashboard API (src/home-api.js): a state-changing request must be
// application/json (else 415), which with the SameSite=Strict cookie and no CORS headers is the CSRF guard;
// errors are {"error": "<code>"}; every answer is no-store; the token exchange is rate limited per address.
// Tokens, sessions, contacts and numbers are never logged.
//
// With no valid contact in ADMIN_NUMBERS the feature is off: `handle` does not answer at all (returns false),
// so the server's own "not found" is all anyone sees. Nothing hints that an admin page exists.
import { clientIp, createWindowLimiter } from './demo-guard.js';
import { safeError } from './inbound.js';
import {
  ADMIN_SESSION_TTL_MS,
  adminEnabled,
  adminHashes,
  adminStats,
  endAdminSession,
  exchangeAdminToken,
  getAdminSession,
} from './core/admin.js';

export const ADMIN_COOKIE = 'admin_session';
export const ADMIN_PREFIX = '/api/admin';
export const MAX_BODY_BYTES = 20_000;

const ROUTES = [
  { method: 'POST', pattern: /^\/session$/, name: 'session' },
  { method: 'POST', pattern: /^\/logout$/, name: 'logout' },
  { method: 'GET', pattern: /^\/stats$/, name: 'stats' },
];

/** The value of one cookie from a Cookie header, or ''. */
function cookieValue(header, name) {
  for (const piece of String(header ?? '').split(';')) {
    const at = piece.indexOf('=');
    if (at > 0 && piece.slice(0, at).trim() === name) return piece.slice(at + 1).trim();
  }
  return '';
}

const isJson = (req) => /^application\/json\s*(?:;|$)/i.test(String(req.headers['content-type'] ?? ''));

function respond(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(JSON.stringify(body));
}
const fail = (res, status, error, headers = {}) => respond(res, status, { error }, headers);

/** The JSON object in a request body ({} when empty). Rejects with `code` 'too_large' or 'invalid_json'. */
function readJson(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(Object.assign(new Error('body too large'), { code: 'too_large' }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('error', reject);
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve({});
      try {
        const body = JSON.parse(raw);
        if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object');
        resolve(body);
      } catch {
        reject(Object.assign(new Error('invalid json'), { code: 'invalid_json' }));
      }
    });
  });
}

function sessionCookie(value, maxAgeSec) {
  return `${ADMIN_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=${ADMIN_PREFIX}; Max-Age=${maxAgeSec}`;
}

/**
 * The admin API under /api/admin.
 * @param {{db: object, now?: () => number, numbers?: () => unknown, hash?: (sender: string) => string,
 *   limiter?: {check: Function}, log?: (line: string) => void}} opts
 *   `numbers` gives the ADMIN_NUMBERS value on every request (default: the environment), `hash` the sender
 *   hash (default: the server's), `limiter` the token exchange limit (default 10 per address per 10 minutes).
 * @returns {{handle: (req: object, res: object, url: URL) => Promise<boolean>, enabled: () => boolean}}
 */
export function createAdminApi({
  db,
  now = Date.now,
  numbers = () => process.env.ADMIN_NUMBERS,
  hash,
  limiter = createWindowLimiter({ now }),
  log = console.log,
}) {
  const enabled = () => adminEnabled(numbers());

  const actions = {
    session(res, req, body) {
      const verdict = limiter.check(clientIp(req));
      if (!verdict.ok) {
        log('[api] /api/admin/session over the limit');
        return fail(res, 429, 'too_many_requests', { 'Retry-After': String(verdict.retryAfterSec) });
      }
      const done = exchangeAdminToken(db, body.token, { now: now() });
      if (!done.ok) return fail(res, 401, 'invalid_token');
      respond(res, 200, { ok: true, expires_at: done.expires_at }, { 'Set-Cookie': sessionCookie(done.session, Math.floor(ADMIN_SESSION_TTL_MS / 1000)) });
    },

    logout(res, req) {
      endAdminSession(db, cookieValue(req.headers.cookie, ADMIN_COOKIE));
      respond(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie('', 0) });
    },

    stats(res, req) {
      const found = getAdminSession(db, cookieValue(req.headers.cookie, ADMIN_COOKIE), { now: now() });
      if (!found.ok) {
        // Clear a stale cookie so the page knows it has to ask for a new link.
        return fail(res, 401, 'unauthorized', { 'Set-Cookie': sessionCookie('', 0) });
      }
      respond(res, 200, adminStats(db, { now: now(), hashes: adminHashes(db, { numbers: numbers(), hash }) }));
    },
  };

  return {
    enabled,

    /** Answer a request under /api/admin. Returns false when the path is not ours or the feature is off. */
    async handle(req, res, url) {
      const pathname = url.pathname;
      if (pathname !== ADMIN_PREFIX && !pathname.startsWith(`${ADMIN_PREFIX}/`)) return false;
      if (!enabled()) return false;
      const rest = pathname.slice(ADMIN_PREFIX.length);

      let route = null;
      let pathKnown = false;
      for (const r of ROUTES) {
        if (!r.pattern.test(rest)) continue;
        pathKnown = true;
        if (r.method === req.method) {
          route = r;
          break;
        }
      }
      if (!route) {
        fail(res, pathKnown ? 405 : 404, pathKnown ? 'method_not_allowed' : 'not_found');
        return true;
      }

      try {
        let body = {};
        if (route.method !== 'GET') {
          if (!isJson(req)) {
            fail(res, 415, 'unsupported_media_type');
            return true;
          }
          if (Number(req.headers['content-length']) > MAX_BODY_BYTES) {
            fail(res, 413, 'body_too_large', { Connection: 'close' });
            return true;
          }
          try {
            body = await readJson(req);
          } catch (err) {
            fail(res, err.code === 'too_large' ? 413 : 400, err.code === 'too_large' ? 'body_too_large' : 'invalid_json');
            return true;
          }
        }
        actions[route.name](res, req, body);
      } catch (err) {
        console.error('[admin]', safeError(err));
        if (!res.headersSent) fail(res, 500, 'server_error');
      }
      return true;
    },
  };
}
