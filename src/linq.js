// Linq Partner API v3: webhook verification (Standard Webhooks) and sending.
import crypto from 'node:crypto';

const API = 'https://api.linqapp.com/api/partner/v3';
export const REPLAY_WINDOW_SEC = 300;

/**
 * Verify a Standard Webhooks signature.
 * Signed content is `${webhook-id}.${webhook-timestamp}.${rawBody}`, HMAC-SHA256,
 * key = base64-decoded secret without the `whsec_` prefix.
 * @param {string} secret whsec_... signing secret
 * @param {Buffer} rawBody exact request body bytes
 * @param {Record<string,string|string[]|undefined>} headers lower-cased header map
 * @param {number} [nowSec] current unix time in seconds (for tests)
 * @returns {{ok: true} | {ok: false, reason: string}}
 */
export function verifyWebhook(secret, rawBody, headers, nowSec = Math.floor(Date.now() / 1000)) {
  const id = headerValue(headers['webhook-id']);
  const ts = headerValue(headers['webhook-timestamp']);
  const sig = headerValue(headers['webhook-signature']);
  if (!id || !ts || !sig) return { ok: false, reason: 'missing webhook headers' };

  const t = Number(ts);
  if (!Number.isFinite(t) || Math.abs(nowSec - t) > REPLAY_WINDOW_SEC) {
    return { ok: false, reason: 'timestamp outside replay window' };
  }

  const key = Buffer.from(secret.startsWith('whsec_') ? secret.slice(6) : secret, 'base64');
  const expected = crypto
    .createHmac('sha256', key)
    .update(`${id}.${ts}.`)
    .update(rawBody)
    .digest();

  const match = sig.split(' ').some((candidate) => {
    if (!candidate.startsWith('v1,')) return false;
    const got = Buffer.from(candidate.slice(3), 'base64');
    return got.length === expected.length && crypto.timingSafeEqual(got, expected);
  });
  return match ? { ok: true } : { ok: false, reason: 'bad signature' };
}

function headerValue(v) {
  return Array.isArray(v) ? v[0] : v;
}

async function linqFetch(method, pathname, body) {
  const key = process.env.LINQ_API_KEY;
  if (!key) throw new Error('LINQ_API_KEY is not set');
  let res;
  let text;
  try {
    res = await fetch(`${API}${pathname}`, {
      method,
      headers: {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    text = await res.text();
  } catch (err) {
    // No answer (the connection broke, a timeout, a failed lookup): Linq may or may not have got the request.
    // sendToChat reads this flag to decide whether sending again is safe. The message is the platform's own.
    err.networkError = true;
    throw err;
  }
  if (!res.ok) {
    // The message stays as before; status and the parsed JSON body (null if it was not JSON) ride along.
    const err = new Error(`Linq ${method} ${pathname} -> ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    err.body = parseJson(text);
    err.retryAfterMs = retryAfterOf(res.headers, err.body);
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

/** How long Linq asked us to wait (header Retry-After in seconds or as a date, else retry_after in the body), in ms, or null. */
function retryAfterOf(headers, body) {
  const fromBody = body?.retry_after ?? body?.error?.retry_after;
  const raw = headers?.get?.('retry-after') ?? fromBody;
  if (raw == null || raw === '') return null;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return seconds >= 0 ? Math.round(seconds * 1000) : null;
  const date = Date.parse(String(raw));
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

function parseJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

export const ATTACHMENT_NOT_READY = 2007;
export const SEND_RETRY_DELAY_MS = 2500;
export const SEND_MAX_RETRIES = 2;
// A send that failed in a way that can pass (the network, a 5xx, a rate limit) is made again, twice at most.
export const SEND_TRANSIENT_DELAYS_MS = [500, 1500];
export const SEND_MAX_RETRY_AFTER_MS = 5000; // a longer Retry-After is not waited for: the reply would be too late anyway
export const SEND_BUDGET_MS = 20_000; // no new try is started when the waiting so far plus the next wait reaches this

/** Error codes found in a Linq error body, whatever shape it has (flat, nested or a list). */
function errorCodes(body) {
  if (!body || typeof body !== 'object') return [];
  const candidates = [body.code, body.error_code, body.error?.code, body.error?.error_code];
  for (const list of [body.errors, body.error?.errors]) {
    if (Array.isArray(list)) for (const e of list) candidates.push(e?.code, e?.error_code);
  }
  return candidates.filter((c) => (typeof c === 'number' && Number.isFinite(c)) || (typeof c === 'string' && c.trim() !== ''));
}

/**
 * True for Linq error 2007 ("attachment not ready yet"). The parsed body is checked first (numeric or
 * string code); when the body names no code at all, the raw text in the message is the fallback.
 */
export function isAttachmentNotReady(err) {
  const codes = errorCodes(err?.body);
  if (codes.length > 0) return codes.some((c) => Number(c) === ATTACHMENT_NOT_READY);
  return /\b2007\b/.test(String(err?.message ?? ''));
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Whether sending again could pass, and with which key. A send that was refused for sure (2007 attachment not ready,
 * 429 rate limit) was not delivered, so the next one is a new message. A send we do not know the fate of (no answer,
 * HTTP 408 or 5xx) may have been delivered: it is sent again only with the same idempotency key, which makes Linq
 * answer with the first message instead of delivering a second one.
 * @returns {{sameKey: boolean, waitMs: number} | null} null: do not send again
 */
function resend(err) {
  if (err?.networkError) return { sameKey: true, waitMs: null };
  const status = err?.status;
  if (status === 429) {
    const asked = err.retryAfterMs;
    if (Number.isFinite(asked) && asked > SEND_MAX_RETRY_AFTER_MS) return null;
    return { sameKey: false, waitMs: Number.isFinite(asked) ? asked : null };
  }
  if (status === 408 || status >= 500) {
    const asked = err.retryAfterMs;
    if (Number.isFinite(asked) && asked > SEND_MAX_RETRY_AFTER_MS) return null;
    return { sameKey: true, waitMs: Number.isFinite(asked) ? asked : null };
  }
  return null;
}

/**
 * Send a message into an existing chat.
 * Parts: {type:'text', value} and/or {type:'media', url | attachment_id}.
 * Two text parts in a row are not allowed by Linq.
 * Every send carries an idempotency key (inside `message`, as the Linq docs say), so the same reply cannot be
 * delivered twice. A send right after an attachment upload can fail with error 2007 (attachment not ready): when the
 * parts carry media, wait and retry, at most `maxRetries` times. A network error, a 429 or a 5xx is sent again
 * once or twice after a short wait (see resend), as long as the whole send stays under `budgetMs`.
 * @param {string} chatId
 * @param {object[]} parts
 * @param {{replyTo?: string | null, retryDelayMs?: number, maxRetries?: number, sleep?: (ms: number) => Promise<void>,
 *          transientDelaysMs?: number[], budgetMs?: number, now?: () => number}} [opts]
 *   replyTo: the id of a message in this chat; ours is shown attached to it (an iMessage inline reply).
 *   sleep, the delays and the clock are injectable so tests do not wait.
 */
export async function sendToChat(
  chatId,
  parts,
  {
    replyTo = null,
    retryDelayMs = SEND_RETRY_DELAY_MS,
    maxRetries = SEND_MAX_RETRIES,
    sleep = sleepMs,
    transientDelaysMs = SEND_TRANSIENT_DELAYS_MS,
    budgetMs = SEND_BUDGET_MS,
    now = Date.now,
  } = {},
) {
  const hasMedia = Array.isArray(parts) && parts.some((p) => p?.type === 'media');
  const started = now();
  let key = crypto.randomUUID();
  let notReady = 0;
  let transient = 0;
  for (;;) {
    try {
      return await linqFetch('POST', `/chats/${encodeURIComponent(chatId)}/messages`, {
        message: { parts, idempotency_key: key, ...(replyTo ? { reply_to: { message_id: replyTo, part_index: 0 } } : {}) },
      });
    } catch (err) {
      if (hasMedia && notReady < maxRetries && isAttachmentNotReady(err)) {
        notReady++;
        console.warn(`[linq] attachment not ready (2007), retry ${notReady} of ${maxRetries} in ${retryDelayMs} ms`);
        key = crypto.randomUUID(); // refused for sure: the next send is a new message
        await sleep(retryDelayMs);
        continue;
      }
      const again = transient < transientDelaysMs.length ? resend(err) : null;
      if (!again) throw err;
      const waitMs = again.waitMs ?? transientDelaysMs[transient];
      if (now() - started + waitMs >= budgetMs) throw err;
      transient++;
      // Status or kind only: never the text of the message.
      console.warn(`[linq] send failed (${err.networkError ? 'network' : err.status}), sending again in ${waitMs} ms, try ${transient} of ${transientDelaysMs.length}`);
      if (!again.sameKey) key = crypto.randomUUID();
      await sleep(waitMs);
    }
  }
}

/**
 * The most text of one inbound message that anything after the webhook looks at (UTF-16 units). The model is never
 * shown more than 2000 characters of a message (src/brain.js), and several of the word checks that read the text first
 * are quadratic in its length (a few hundred milliseconds at 20,000 characters), so a 100,000 character message must
 * not get past here at full length. The cut is the first thing that happens to the text, for every message, group or private.
 */
export const MAX_INBOUND_TEXT = 2000;

/** `text` cut to MAX_INBOUND_TEXT units, never in the middle of a surrogate pair (an emoji). */
export function clipInboundText(text) {
  if (text.length <= MAX_INBOUND_TEXT) return text;
  let end = MAX_INBOUND_TEXT;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end--; // the first half of a pair: its second half is cut off
  return text.slice(0, end).trimEnd();
}

/**
 * Pull the fields we need out of a message.received event.
 * Handles both webhook versions (2026-02-03 and 2025-01-01).
 * `messageId` is the message itself (to react to it or to reply to it); `mentionsMe` is true when somebody named our
 * line with an iMessage mention, which only exists in group chats. `text` is at most MAX_INBOUND_TEXT long.
 */
export function parseInbound(event) {
  const d = event?.data ?? {};
  const parts = d.parts ?? d.message?.parts ?? [];
  return {
    eventId: event?.event_id,
    messageId: d.id ?? d.message?.id ?? null,
    chatId: d.chat?.id ?? d.chat_id,
    isGroup: Boolean(d.chat?.is_group ?? d.is_group),
    sender: d.sender_handle?.handle ?? d.from_handle?.handle ?? d.from,
    service: d.service ?? d.sender_handle?.service,
    text: clipInboundText(
      parts
        .filter((p) => p.type === 'text' && typeof p.value === 'string')
        .map((p) => p.value)
        .join('\n')
        .trim(),
    ),
    mentionsMe: parts.some((p) => Array.isArray(p?.mentions) && p.mentions.some((m) => m?.is_me === true)),
    media: parts
      .filter((p) => p.type === 'media')
      .map((p) => ({ id: p.id, url: p.url, mime: p.mime_type, size: p.size_bytes, filename: p.filename })),
  };
}

// Native iMessage touches. Each one is a single request with no retry: they are extras, so the caller ignores a failure.

/** Show the typing dots in a chat. They end with our next message, or by themselves after about 85 seconds. */
export async function startTyping(chatId) {
  await linqFetch('POST', `/chats/${encodeURIComponent(chatId)}/typing`);
}

/** Take the typing dots away without sending a message. */
export async function stopTyping(chatId) {
  await linqFetch('DELETE', `/chats/${encodeURIComponent(chatId)}/typing`);
}

/** Put a tapback on a message: love, like, dislike, laugh, emphasize or question. */
export async function react(messageId, type) {
  await linqFetch('POST', `/messages/${encodeURIComponent(messageId)}/reactions`, { operation: 'add', type });
}

/**
 * Send a poll into an existing chat. It has no question of its own: send that as a text first.
 * @param {string} chatId
 * @param {string[]} options at least two texts
 * @returns {Promise<object>} the poll envelope of Linq (message_id and the options with their ids)
 */
export async function sendPoll(chatId, options) {
  return linqFetch('POST', `/chats/${encodeURIComponent(chatId)}/polls`, {
    poll: { options: options.map((text) => ({ text })), idempotency_key: crypto.randomUUID() },
  });
}

/** Offer our contact card (name and picture) in a chat where we already sent something. */
export async function shareContactCard(chatId) {
  await linqFetch('POST', `/chats/${encodeURIComponent(chatId)}/share_contact_card`);
}

/** A chat with its participants: {id, is_group, handles: [{handle, is_me, status, service}]}. */
export async function getChat(chatId) {
  return linqFetch('GET', `/chats/${encodeURIComponent(chatId)}`);
}

/**
 * Open a group chat. The first message may hold no link. The same people give the existing group again, unless it was
 * given a name.
 * @param {{from: string, to: string[], text: string}} group
 * @returns {Promise<object>} Linq's answer, with the new chat and its first message
 */
export async function createGroupChat({ from, to, text }) {
  return linqFetch('POST', '/chats', {
    from,
    to,
    message: { parts: [{ type: 'text', value: text }], idempotency_key: crypto.randomUUID() },
  });
}

/** Give a group chat its name and picture (a public https address). */
export async function nameGroupChat(chatId, { name, iconUrl = null }) {
  await linqFetch('PUT', `/chats/${encodeURIComponent(chatId)}`, {
    display_name: name,
    ...(iconUrl ? { group_chat_icon: iconUrl } : {}),
  });
}

export const MAX_UPLOAD_BYTES = 100 * 1024 * 1024;

/**
 * Pre-upload a file so it can be sent as {type:'media', attachment_id}.
 * Step 1: POST /attachments {filename, content_type, size_bytes} -> upload_url + required_headers.
 * Step 2: PUT the raw bytes to upload_url with required_headers exactly as returned.
 * The upload URL is presigned: no Authorization header is sent to it.
 * @param {{filename: string, contentType: string, data: Buffer|Uint8Array}} file
 * @returns {Promise<{attachmentId: string, downloadUrl: string|null}>}
 */
export async function uploadAttachment({ filename, contentType, data }) {
  if (!filename || !contentType) throw new Error('uploadAttachment: filename and contentType are required');
  if (!(data instanceof Uint8Array) || data.length === 0) throw new Error('uploadAttachment: data must be a non-empty Buffer');
  if (data.length > MAX_UPLOAD_BYTES) throw new Error('uploadAttachment: file is larger than 100 MB');

  const slot = await linqFetch('POST', '/attachments', {
    filename,
    content_type: contentType,
    size_bytes: data.length,
  });
  if (!slot?.attachment_id || !slot?.upload_url) throw new Error('Linq POST /attachments: response has no attachment_id or upload_url');

  const res = await fetch(slot.upload_url, {
    method: slot.http_method || 'PUT',
    headers: slot.required_headers ?? { 'Content-Type': contentType },
    body: data,
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`Linq attachment upload -> ${res.status}: ${text.slice(0, 200)}`);
  }
  return { attachmentId: slot.attachment_id, downloadUrl: slot.download_url ?? null };
}
