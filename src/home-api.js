// HTTP side of the owner's dashboard (contract: docs/DASHBOARD_API.md). No UI lives here.
//
//   /api/home/...       the real home. Only an owner with a valid session cookie gets in. The cookie
//                       comes from POST /api/home/session, which trades the one-time magic link token.
//   /api/demo/home/...  the same shape for the web sandbox's sample home, keyed by the tester's session
//                       id. Only when DEMO_API=1. Nothing is ever sent to a phone from here.
//
// POST .../export makes the home list as a PDF in a Luxor sandbox (src/home-export.js) and answers with the file.
//
// Rules for every state-changing request: Content-Type must be application/json (else 415). With the
// SameSite=Strict cookie and no CORS headers at all, that is the CSRF guard. Errors are
// {"error": "<code>"}. Tokens, sessions, phone numbers and message text are never logged.
import path from 'node:path';
import { fixedReply, joinedWelcome } from './agent.js';
import { clientIp, createWindowLimiter, demoApiEnabled } from './demo-guard.js';
import { turnLine, safeError } from './inbound.js';
import { pseudonym } from './privacy.js';
import { parseHiddenLangs, resolveLang, SUPPORTED_LANGS } from './lang.js';
import { getMember, removeMember } from './core/homes.js';
import { cleanPersonName } from './core/names.js';
import { approveJoinRequest, denyJoinRequest, settleSampleRequest } from './core/joins.js';
import {
  addHomeInvite,
  deleteHomeItem,
  endSession,
  exchangeToken,
  getSession,
  homeSnapshot,
  moveHomeItem,
  photoOfItem,
  removeInvite,
  SESSION_TTL_MS,
  setHomeMemberLang,
  setHomeMemberName,
  setHomeMemberRights,
} from './core/dashboard.js';
import { MAX_PLACE_CHARS, undoLast } from './core/items.js';
import { addBox, changeBox, finishMove, listMove, removeBox } from './core/move.js';
import { detectType } from './media.js';
import { readPhotoBytes } from './core/photo-files.js';
import { SESSION_RE } from './demo.js';

export const SESSION_COOKIE = 'home_session';
export const MAX_BODY_BYTES = 20_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NUM_RE = /^\d{1,12}$/;
const PHOTO_MIME = /^image\/(?:jpeg|png|gif|webp|heic|heif)$/;

const ROUTES = [
  { method: 'GET', pattern: /^$/, name: 'read' },
  { method: 'POST', pattern: /^\/session$/, name: 'session', realOnly: true },
  { method: 'POST', pattern: /^\/logout$/, name: 'logout', realOnly: true },
  { method: 'POST', pattern: /^\/invites$/, name: 'inviteAdd' },
  { method: 'DELETE', pattern: /^\/invites\/([^/]+)$/, name: 'inviteRemove' },
  { method: 'POST', pattern: /^\/requests\/([^/]+)\/(approve|deny)$/, name: 'requestDecide' },
  { method: 'PATCH', pattern: /^\/members\/([^/]+)$/, name: 'memberPatch' },
  { method: 'DELETE', pattern: /^\/members\/([^/]+)$/, name: 'memberRemove' },
  { method: 'DELETE', pattern: /^\/items\/([^/]+)$/, name: 'itemRemove' },
  { method: 'PATCH', pattern: /^\/items\/([^/]+)$/, name: 'itemMove' },
  { method: 'POST', pattern: /^\/undo$/, name: 'undo' },
  // moving day (src/core/move.js)
  { method: 'GET', pattern: /^\/move$/, name: 'moveRead' },
  { method: 'DELETE', pattern: /^\/move$/, name: 'moveFinish' },
  { method: 'POST', pattern: /^\/move\/boxes$/, name: 'moveAdd' },
  { method: 'PATCH', pattern: /^\/move\/boxes\/([^/]+)$/, name: 'moveChange' },
  { method: 'DELETE', pattern: /^\/move\/boxes\/([^/]+)$/, name: 'moveRemove' },
  { method: 'GET', pattern: /^\/photos\/([^/]+)$/, name: 'photo' },
  { method: 'POST', pattern: /^\/reset$/, name: 'reset', demoOnly: true },
  { method: 'POST', pattern: /^\/export$/, name: 'export' },
];

/** The value of one cookie from a Cookie header, or ''. */
function cookieValue(header, name) {
  for (const piece of String(header ?? '').split(';')) {
    const at = piece.indexOf('=');
    if (at > 0 && piece.slice(0, at).trim() === name) return piece.slice(at + 1).trim();
  }
  return '';
}

export const isJson = (req) => /^application\/json\s*(?:;|$)/i.test(String(req.headers['content-type'] ?? ''));

export function respond(res, status, body, headers = {}) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    ...headers,
  });
  res.end(JSON.stringify(body));
}
export const fail = (res, status, error, extra = {}, headers = {}) => respond(res, status, { error, ...extra }, headers);

/** The PDF itself: a download, never cached, never sniffed. The proof of the sandbox run rides in the headers. */
function sendPdf(res, { pdf, filename, proof }) {
  res.writeHead(200, {
    'Content-Type': 'application/pdf',
    'Content-Length': pdf.length,
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Luxor-Session': String(proof?.sessionId ?? '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80),
    'X-Luxor-Chrome': String(proof?.chromeVersion ?? '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 40),
    'X-Luxor-Render-Ms': String(Math.round(Number(proof?.ms) || 0)),
  });
  res.end(pdf);
}

/** The JSON object in a request body ({} when empty). Rejects with `code` 'too_large' or 'invalid_json'. */
export function readJson(req, limit = MAX_BODY_BYTES) {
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

/**
 * The handler shared by the real and the demo routes. `authenticate` answers the request itself (and
 * returns null) when the caller may not continue, else gives {homeId, memberId}.
 */
function buildApi({ prefix, demo, db, now, send, dataDir, hiddenLangs, authenticate, log, sandbox, limiter, gate, exporter, exportKeys, house }) {
  /** Tell one person something in their chat. Never throws; false when it could not be sent. */
  async function tell(chatId, text) {
    if (demo || !chatId || !send) return false;
    try {
      await send(chatId, [{ type: 'text', value: text }]);
      log(turnLine({ who: pseudonym(chatId), direction: 'out', text }));
      return true;
    } catch (err) {
      log(`[home] message to a member failed: ${safeError(err)}`);
      return false;
    }
  }

  // export_ready: the dashboard shows the home list button only when the PDF maker is switched on here.
  // house_ready (sample home only): the front page offers "Draw this house" only when the picture maker can run here and its cap is not 0.
  const snapshot = (ctx) => ({
    ...homeSnapshot(db, { homeId: ctx.homeId, memberId: ctx.memberId, now: now(), hiddenLangs: hiddenLangs(), alwaysHide: demo }),
    export_ready: typeof exporter?.configured === 'function' && Boolean(exporter.configured()),
    ...(demo ? { house_ready: typeof house?.configured === 'function' && Boolean(house.configured()) } : {}),
  });

  const actions = {
    read(ctx, res) {
      if (demo) sandbox.renewSamples(ctx.homeId);
      respond(res, 200, snapshot(ctx));
    },

    async session(_ctx, res, req, body) {
      const verdict = limiter.check(clientIp(req));
      if (!verdict.ok) {
        log('[api] /api/home/session over the limit');
        return fail(res, 429, 'too_many_requests', {}, { 'Retry-After': String(verdict.retryAfterSec) });
      }
      const done = exchangeToken(db, body.token, { now: now() });
      if (!done.ok) return fail(res, 401, 'invalid_token');
      respond(res, 200, { ok: true, expires_at: done.expires_at }, { 'Set-Cookie': sessionCookie(prefix, done.session, Math.floor(SESSION_TTL_MS / 1000)) });
    },

    logout(_ctx, res, req) {
      endSession(db, cookieValue(req.headers.cookie, SESSION_COOKIE));
      respond(res, 200, { ok: true }, { 'Set-Cookie': sessionCookie(prefix, '', 0) });
    },

    inviteAdd(ctx, res, _req, body) {
      if (typeof body.contact !== 'string') return fail(res, 400, 'invalid_contact');
      if (typeof body.lang !== 'string') return fail(res, 400, 'invalid_lang');
      if (body.name !== undefined && body.name !== null && typeof body.name !== 'string') return fail(res, 400, 'invalid_body');
      // What the person may do once they are in: delete things (default yes) and erase the whole home (default no).
      for (const key of ['can_delete', 'can_erase']) if (body[key] !== undefined && typeof body[key] !== 'boolean') return fail(res, 400, 'invalid_body');
      const added = addHomeInvite(db, { homeId: ctx.homeId, contact: body.contact, lang: body.lang, name: body.name ?? null, canDelete: body.can_delete ?? true, canErase: body.can_erase ?? false, now: now(), hash: sandbox?.hash });
      if (!added.ok) return fail(res, 400, added.reason);
      respond(res, 201, { ok: true, invite: added.invite });
    },

    inviteRemove(ctx, res, _req, _body, [id]) {
      if (!NUM_RE.test(id)) return fail(res, 404, 'not_found');
      const done = removeInvite(db, ctx.homeId, Number(id));
      return done.ok ? respond(res, 200, { ok: true }) : fail(res, 404, 'not_found');
    },

    async requestDecide(ctx, res, _req, _body, [id, verb]) {
      if (!UUID_RE.test(id)) return fail(res, 404, 'not_found');
      const approve = verb === 'approve';
      if (demo) {
        const done = settleSampleRequest(db, { homeId: ctx.homeId, requestId: id, status: approve ? 'approved' : 'denied', now: now() });
        if (!done.ok) return done.reason === 'not_found' ? fail(res, 404, 'not_found') : fail(res, 409, 'not_pending', { status: done.status });
        return respond(res, 200, { ok: true, request: done.request, notified: { requester: false, owner: false } });
      }
      if (approve) {
        const done = approveJoinRequest(db, { homeId: ctx.homeId, requestId: id, now: now() });
        if (!done.ok) return done.reason === 'not_found' ? fail(res, 404, 'not_found') : fail(res, 409, 'not_pending', { status: done.status });
        const requester = await tell(done.member.chat_id, joinedWelcome(db, done.member, { now: now() }));
        const owner = done.owner ? await tell(done.owner.chat_id, fixedReply('joinOwnerJoined', resolveLang('', done.owner), done.hint, done.name)) : false;
        return respond(res, 200, { ok: true, request: done.request, notified: { requester, owner } });
      }
      const done = denyJoinRequest(db, { homeId: ctx.homeId, requestId: id, now: now() });
      if (!done.ok) return done.reason === 'not_found' ? fail(res, 404, 'not_found') : fail(res, 409, 'not_pending', { status: done.status });
      const requester = done.requester ? await tell(done.requester.chat_id, fixedReply('joinDenied', resolveLang('', done.requester))) : false;
      return respond(res, 200, { ok: true, request: done.request, notified: { requester } });
    },

    // The owner sets a member's default language (`preferred_lang`), their name (`display_name`, null or an empty text
    // clears it) and what they may do (`can_delete`, `can_erase`, booleans). Everything is checked before anything is written.
    memberPatch(ctx, res, _req, body, [id]) {
      if (!UUID_RE.test(id)) return fail(res, 404, 'not_found');
      const hasLang = Object.hasOwn(body, 'preferred_lang');
      const hasName = Object.hasOwn(body, 'display_name');
      const hasRights = Object.hasOwn(body, 'can_delete') || Object.hasOwn(body, 'can_erase');
      if (!hasLang && !hasName && !hasRights) return fail(res, 400, 'invalid_lang');
      for (const key of ['can_delete', 'can_erase']) if (Object.hasOwn(body, key) && typeof body[key] !== 'boolean') return fail(res, 400, 'invalid_body');
      if (hasLang && body.preferred_lang !== null && typeof body.preferred_lang !== 'string') return fail(res, 400, 'invalid_lang');
      let name = null;
      if (hasName) {
        if (body.display_name !== null && typeof body.display_name !== 'string') return fail(res, 400, 'invalid_name');
        if (body.display_name !== null && body.display_name.trim() !== '') {
          name = cleanPersonName(body.display_name);
          if (!name) return fail(res, 400, 'invalid_name');
        }
      }
      if (hasLang) {
        const done = setHomeMemberLang(db, { homeId: ctx.homeId, memberId: id, lang: body.preferred_lang });
        if (!done.ok) return fail(res, done.reason === 'invalid_lang' ? 400 : 404, done.reason === 'invalid_lang' ? 'invalid_lang' : 'not_found');
      }
      if (hasRights) {
        const done = setHomeMemberRights(db, { homeId: ctx.homeId, memberId: id, canDelete: body.can_delete, canErase: body.can_erase });
        if (!done.ok) return done.reason === 'cannot_change_owner' ? fail(res, 400, 'cannot_change_owner') : fail(res, 404, 'not_found');
      }
      if (hasName && !setHomeMemberName(db, { homeId: ctx.homeId, memberId: id, name }).ok) return fail(res, 404, 'not_found');
      respond(res, 200, { ok: true, member: snapshot(ctx).members.find((m) => m.id === id) });
    },

    memberRemove(ctx, res, _req, _body, [id]) {
      if (!UUID_RE.test(id)) return fail(res, 404, 'not_found');
      const done = removeMember(db, ctx.homeId, id);
      if (done.ok) return respond(res, 200, { ok: true });
      return done.reason === 'cannot_remove_owner' ? fail(res, 400, 'cannot_remove_owner') : fail(res, 404, 'not_found');
    },

    itemRemove(ctx, res, _req, _body, [id]) {
      if (!UUID_RE.test(id)) return fail(res, 404, 'not_found');
      const done = deleteHomeItem(db, { homeId: ctx.homeId, ownerId: ctx.memberId, itemId: id, now: now() });
      return done.ok ? respond(res, 200, { ok: true }) : fail(res, 404, 'not_found');
    },

    /** Move a thing from the live map. `from` is the place the page showed: when it is somewhere else by now, nothing moves. */
    itemMove(ctx, res, _req, body, [id]) {
      if (!UUID_RE.test(id)) return fail(res, 404, 'not_found');
      const { place, from } = body;
      if (typeof place !== 'string' || !place.trim() || place.length > MAX_PLACE_CHARS) return fail(res, 400, 'invalid_place');
      if (from !== undefined && typeof from !== 'string') return fail(res, 400, 'invalid_place');
      const done = moveHomeItem(db, { homeId: ctx.homeId, ownerId: ctx.memberId, itemId: id, place, from, now: now() });
      if (done.ok) return respond(res, 200, { ok: true, place: done.place });
      return done.reason === 'place_changed' ? respond(res, 409, { error: 'place_changed', place: done.place }) : fail(res, 404, 'not_found');
    },

    /** Take back this person's last change: the same step as the word "undo" in chat. */
    undo(ctx, res) {
      const done = undoLast(db, { home: ctx.homeId, member: ctx.memberId, viewer: ctx.memberId, now: now() });
      return done.ok ? respond(res, 200, { ok: true }) : fail(res, 409, 'nothing_to_undo');
    },

    // ---- moving day: the boxes of a move (src/core/move.js; the rules and the version check are there) ----

    /** The boxes and the boxes already saved in the home. The sample home gets its sample move the first time it is read. */
    moveRead(ctx, res) {
      if (demo) sandbox.seedMove(ctx.homeId, ctx.memberId);
      respond(res, 200, listMove(db, { home: ctx.homeId, viewer: ctx.memberId, now: now() }));
    },

    moveAdd(ctx, res, _req, body) {
      const done = addBox(db, { home: ctx.homeId, member: ctx.memberId, name: body.name, room: body.room, fragile: body.fragile, things: body.things, now: now() });
      if (done.ok) return respond(res, 201, { box: done.box });
      return fail(res, done.reason === 'name_taken' || done.reason === 'too_many' ? 409 : 400, done.reason);
    },

    /** One change of one box. `version` is the one the page saw: another version means nothing was changed and the box as it is comes back. */
    moveChange(ctx, res, _req, body, [id]) {
      if (!UUID_RE.test(id)) return fail(res, 404, 'not_found');
      const { version, ...patch } = body;
      const done = changeBox(db, { home: ctx.homeId, member: ctx.memberId, boxId: id, version, patch, now: now() });
      if (done.ok) return respond(res, 200, { box: done.box });
      if (done.reason === 'not_found') return fail(res, 404, 'not_found');
      if (done.box) return respond(res, 409, { error: done.reason, box: done.box });
      return fail(res, 400, done.reason);
    },

    moveRemove(ctx, res, _req, body, [id]) {
      if (!UUID_RE.test(id)) return fail(res, 404, 'not_found');
      const done = removeBox(db, { home: ctx.homeId, member: ctx.memberId, boxId: id, version: body.version, now: now() });
      if (done.ok) return respond(res, 200, { ok: true });
      if (done.reason === 'not_found') return fail(res, 404, 'not_found');
      if (done.box) return respond(res, 409, { error: done.reason, box: done.box });
      return fail(res, 400, done.reason);
    },

    /** The move is over: the boxes are gone, the things keep the places they have. */
    moveFinish(ctx, res) {
      finishMove(db, { home: ctx.homeId });
      respond(res, 200, { ok: true });
    },

    async photo(ctx, res, _req, _body, [id]) {
      if (demo || !UUID_RE.test(id)) return fail(res, 404, 'not_found');
      const photo = photoOfItem(db, ctx.homeId, id, ctx.memberId, now());
      if (!photo || !dataDir) return fail(res, 404, 'not_found');
      // The stored path must lie inside this home's photo folder, whatever the database says.
      const root = path.resolve(dataDir, 'photos', ctx.homeId) + path.sep;
      const file = path.resolve(photo.path);
      if (!file.startsWith(root)) return fail(res, 404, 'not_found');
      let data;
      try {
        data = await readPhotoBytes(db, { id: photo.id, path: file }); // decrypted in memory, never written back to disk
      } catch {
        return fail(res, 404, 'not_found');
      }
      const sniffed = detectType(data);
      const mime = sniffed.isImage ? sniffed.mime : PHOTO_MIME.test(photo.mime ?? '') ? photo.mime : null;
      if (!mime) return fail(res, 404, 'not_found');
      res.writeHead(200, {
        'Content-Type': mime,
        'Content-Length': data.length,
        'Cache-Control': 'private, no-store',
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'no-referrer',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Cross-Origin-Resource-Policy': 'same-origin',
      });
      res.end(data);
    },

    reset(ctx, res, req) {
      const fresh = sandbox.reset(sessionOf(req));
      respond(res, 200, snapshot(fresh));
    },

    /** The home list as a PDF, rendered in a Luxor sandbox. Takes a while (about 30 seconds), then answers with the file. */
    async export(ctx, res, req, body) {
      if (!exporter) return fail(res, 503, 'not_configured');
      if (body.lang !== undefined && !SUPPORTED_LANGS.includes(body.lang)) return fail(res, 400, 'invalid_lang');
      const lang = body.lang ?? resolveLang('', getMember(db, ctx.memberId));
      const started = exporter.start(db, { homeId: ctx.homeId, lang, dataDir, keys: exportKeys(ctx, req) });
      if (!started.ok) {
        if (started.reason === 'empty') return fail(res, 409, 'nothing_saved');
        if (started.reason === 'limit') {
          return fail(res, 429, 'too_many_requests', { scope: started.scope }, { 'Retry-After': String(started.retryAfterSec) });
        }
        return fail(res, 503, 'not_configured');
      }
      const who = pseudonym(ctx.homeId);
      try {
        const out = await started.run();
        log(`[export] who=${who} ok items=${out.counts.items} photos=${out.counts.photos} bytes=${out.pdf.length} ms=${Math.round(out.proof.ms)}`);
        sendPdf(res, out);
      } catch (err) {
        const code = err?.code || 'RENDER_FAILED';
        log(`[export] who=${who} failed: ${code}`);
        if (code === 'BUSY') return fail(res, 503, 'busy', {}, { 'Retry-After': '20' });
        if (code === 'TIMEOUT') return fail(res, 504, 'render_timeout');
        if (code === 'NOT_CONFIGURED') return fail(res, 503, 'not_configured');
        fail(res, 502, 'render_failed');
      }
    },
  };

  return {
    /** Answer a request under the prefix. Returns false only when the path is not ours. */
    async handle(req, res, url) {
      const pathname = url.pathname;
      if (pathname !== prefix && !pathname.startsWith(`${prefix}/`)) return false;
      if (gate && !gate(res)) return true;
      let rest = pathname.slice(prefix.length);
      if (rest === '/') rest = '';

      let route = null;
      let params = [];
      let pathKnown = false;
      for (const r of ROUTES) {
        if ((r.realOnly && demo) || (r.demoOnly && !demo)) continue;
        const m = r.pattern.exec(rest);
        if (!m) continue;
        pathKnown = true;
        if (r.method === req.method) {
          route = r;
          params = m.slice(1);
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
            fail(res, 413, 'body_too_large', {}, { Connection: 'close' });
            return true;
          }
          try {
            body = await readJson(req);
          } catch (err) {
            fail(res, err.code === 'too_large' ? 413 : 400, err.code === 'too_large' ? 'body_too_large' : 'invalid_json');
            return true;
          }
        }
        // The token exchange and the logout need no session; everything else needs the owner's.
        const open = route.name === 'session' || route.name === 'logout';
        const ctx = open ? null : await authenticate(req, res, url);
        if (!open && !ctx) return true; // authenticate already answered
        await actions[route.name](ctx, res, req, body, params);
      } catch (err) {
        console.error('[home]', safeError(err));
        if (!res.headersSent) fail(res, 500, 'server_error');
      }
      return true;
    },
  };
}

function sessionCookie(prefix, value, maxAgeSec) {
  return `${SESSION_COOKIE}=${value}; HttpOnly; Secure; SameSite=Strict; Path=${prefix}; Max-Age=${maxAgeSec}`;
}

/** The web session id of a demo request: the X-Demo-Session header, else the `session` query value. */
export function sessionOf(req) {
  const header = req.headers['x-demo-session'];
  const fromQuery = new URL(req.url, 'http://localhost').searchParams.get('session');
  return String(Array.isArray(header) ? header[0] : (header ?? fromQuery ?? ''));
}

/**
 * The real dashboard API under /api/home.
 * @param {{db: object, send?: (chatId: string, parts: object[]) => Promise<unknown>, now?: () => number,
 *   dataDir?: string, hiddenLangs?: () => string[], limiter?: {check: Function}, log?: (line: string) => void,
 *   exporter?: {start: Function}}} opts
 *   `send` delivers a message to a chat outside a webhook (server.js passes deliverReply); tests pass a fake.
 *   `exporter` (src/home-export.js) makes the home list PDF; without it POST /export answers 503.
 */
export function createHomeApi({
  db,
  send,
  now = Date.now,
  dataDir,
  hiddenLangs = () => parseHiddenLangs(process.env.HIDDEN_LANGS, () => {}),
  limiter = createWindowLimiter({ now }),
  log = console.log,
  exporter,
}) {
  const authenticate = (req, res) => {
    const found = getSession(db, cookieValue(req.headers.cookie, SESSION_COOKIE), { now: now() });
    if (found.ok) return { homeId: found.home.id, memberId: found.member.id };
    if (found.reason === 'owner_only') {
      fail(res, 403, 'owner_only');
      return null;
    }
    // Clear a stale cookie so the page knows it has to ask for a new link.
    fail(res, 401, 'unauthorized', {}, { 'Set-Cookie': sessionCookie('/api/home', '', 0) });
    return null;
  };
  const exportKeys = (ctx) => ({ home: ctx.homeId });
  return buildApi({ prefix: '/api/home', demo: false, db, now, send, dataDir, hiddenLangs, authenticate, log, limiter, exporter, exportKeys });
}

/**
 * The demo dashboard API under /api/demo/home: the sandbox's sample home, no login, no messages.
 * @param {{sandbox: object, guard: {check: Function}, enabled?: () => boolean, hiddenLangs?: () => string[],
 *   log?: (line: string) => void, exporter?: {start: Function}, house?: {configured: Function}}} opts
 *   `exporter`: the sample home's own limits are the web session and the address (see server.js), and the app-wide daily cap.
 *   `house`: the picture maker (src/house-picture.js); the sample home's data says if it can run (`house_ready`).
 */
export function createDemoHomeApi({
  sandbox,
  guard,
  enabled = demoApiEnabled,
  hiddenLangs = () => parseHiddenLangs(process.env.HIDDEN_LANGS, () => {}),
  log = console.log,
  exporter,
  house,
}) {
  const authenticate = (req, res) => {
    const session = sessionOf(req);
    if (!SESSION_RE.test(session)) {
      fail(res, 400, 'invalid_session');
      return null;
    }
    const verdict = guard.check(clientIp(req), session);
    if (!verdict.ok) {
      log(`[api] /api/demo/home over the ${verdict.scope} limit`);
      fail(res, 429, 'too_many_requests', {}, { 'Retry-After': String(verdict.retryAfterSec) });
      return null;
    }
    return { ...sandbox.homeFor(session), session };
  };
  const exportKeys = (ctx, req) => ({ session: ctx.session, ip: clientIp(req) });
  const gate = (res) => {
    if (enabled()) return true;
    fail(res, 404, 'not found');
    return false;
  };
  return buildApi({
    prefix: '/api/demo/home',
    demo: true,
    db: sandbox.db,
    now: sandbox.now,
    send: null,
    hiddenLangs,
    authenticate,
    log,
    sandbox,
    gate,
    exporter,
    exportKeys,
    house,
  });
}
