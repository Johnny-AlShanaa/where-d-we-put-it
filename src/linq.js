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
  if (!res.ok) throw new Error(`Linq ${method} ${pathname} -> ${res.status}: ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/**
 * Send a message into an existing chat.
 * Parts: {type:'text', value} and/or {type:'media', url | attachment_id}.
 * Two text parts in a row are not allowed by Linq.
 */
export function sendToChat(chatId, parts) {
  return linqFetch('POST', `/chats/${encodeURIComponent(chatId)}/messages`, { message: { parts } });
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
