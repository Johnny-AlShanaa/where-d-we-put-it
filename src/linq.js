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
  const res = await fetch(`${API}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(10_000),
  });
  const text = await res.text();
  if (!res.ok) {
    // The message stays as before; status and the parsed JSON body (null if it was not JSON) ride along.
    const err = new Error(`Linq ${method} ${pathname} -> ${res.status}: ${text.slice(0, 300)}`);
    err.status = res.status;
    err.body = parseJson(text);
    throw err;
  }
  return text ? JSON.parse(text) : null;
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
 * Send a message into an existing chat.
 * Parts: {type:'text', value} and/or {type:'media', url | attachment_id}.
 * Two text parts in a row are not allowed by Linq.
 * A send right after an attachment upload can fail with error 2007 (attachment not ready): when the
 * parts carry media, wait and retry, at most `maxRetries` times.
 * @param {string} chatId
 * @param {object[]} parts
 * @param {{retryDelayMs?: number, maxRetries?: number, sleep?: (ms: number) => Promise<void>}} [opts]
 *   sleep and the delay are injectable so tests do not wait.
 */
export async function sendToChat(chatId, parts, { retryDelayMs = SEND_RETRY_DELAY_MS, maxRetries = SEND_MAX_RETRIES, sleep = sleepMs } = {}) {
  const hasMedia = Array.isArray(parts) && parts.some((p) => p?.type === 'media');
  for (let attempt = 0; ; attempt++) {
    try {
      return await linqFetch('POST', `/chats/${encodeURIComponent(chatId)}/messages`, { message: { parts } });
    } catch (err) {
      if (!hasMedia || attempt >= maxRetries || !isAttachmentNotReady(err)) throw err;
      console.warn(`[linq] attachment not ready (2007), retry ${attempt + 1} of ${maxRetries} in ${retryDelayMs} ms`);
      await sleep(retryDelayMs);
    }
  }
}

/**
 * Pull the fields we need out of a message.received event.
 * Handles both webhook versions (2026-02-03 and 2025-01-01).
 */
export function parseInbound(event) {
  const d = event?.data ?? {};
  const parts = d.parts ?? d.message?.parts ?? [];
  return {
    eventId: event?.event_id,
    chatId: d.chat?.id ?? d.chat_id,
    isGroup: Boolean(d.chat?.is_group ?? d.is_group),
    sender: d.sender_handle?.handle ?? d.from_handle?.handle ?? d.from,
    service: d.service ?? d.sender_handle?.service,
    text: parts
      .filter((p) => p.type === 'text' && typeof p.value === 'string')
      .map((p) => p.value)
      .join('\n')
      .trim(),
    media: parts
      .filter((p) => p.type === 'media')
      .map((p) => ({ id: p.id, url: p.url, mime: p.mime_type, size: p.size_bytes, filename: p.filename })),
  };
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
