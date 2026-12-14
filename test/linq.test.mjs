import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { verifyWebhook, parseInbound } from '../src/linq.js';

const rawKey = crypto.randomBytes(24);
const secret = 'whsec_' + rawKey.toString('base64');

function sign(id, ts, body, key = rawKey) {
  const sig = crypto.createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
  return { 'webhook-id': id, 'webhook-timestamp': String(ts), 'webhook-signature': `v1,${sig}` };
}

test('accepts a valid signature', () => {
  const now = 1_800_000_000;
  const body = '{"event_type":"message.received"}';
  const r = verifyWebhook(secret, Buffer.from(body), sign('msg_1', now, body), now);
  assert.deepEqual(r, { ok: true });
});

test('accepts when one of several signatures matches', () => {
  const now = 1_800_000_000;
  const body = '{}';
  const h = sign('msg_2', now, body);
  h['webhook-signature'] = `v1,AAAA ${h['webhook-signature']}`;
  assert.equal(verifyWebhook(secret, Buffer.from(body), h, now).ok, true);
});

test('rejects a tampered body', () => {
  const now = 1_800_000_000;
  const h = sign('msg_3', now, '{"a":1}');
  const r = verifyWebhook(secret, Buffer.from('{"a":2}'), h, now);
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'bad signature');
});

test('rejects a signature made with another key', () => {
  const now = 1_800_000_000;
  const body = '{}';
  const h = sign('msg_4', now, body, crypto.randomBytes(24));
  assert.equal(verifyWebhook(secret, Buffer.from(body), h, now).ok, false);
});

test('rejects a stale timestamp (replay)', () => {
  const now = 1_800_000_000;
  const body = '{}';
  const h = sign('msg_5', now - 301, body);
  const r = verifyWebhook(secret, Buffer.from(body), h, now);
  assert.equal(r.reason, 'timestamp outside replay window');
});

test('rejects missing headers', () => {
  const r = verifyWebhook(secret, Buffer.from('{}'), {}, 1_800_000_000);
  assert.equal(r.reason, 'missing webhook headers');
});

test('parses the 2026-02-03 message.received shape', () => {
  const m = parseInbound({
    event_id: 'evt_1',
    event_type: 'message.received',
    data: {
      chat: { id: 'chat_1', is_group: false },
      sender_handle: { handle: '+10000000000' },
      service: 'iMessage',
      parts: [
        { type: 'text', value: 'blue box, garage' },
        { type: 'media', id: 'att_1', url: 'https://cdn.example/x.jpg', mime_type: 'image/jpeg' },
      ],
    },
  });
  assert.equal(m.chatId, 'chat_1');
  assert.equal(m.text, 'blue box, garage');
  assert.equal(m.media.length, 1);
  assert.equal(m.media[0].url, 'https://cdn.example/x.jpg');
});

test('parses the older message.received shape', () => {
  const m = parseInbound({
    event_id: 'evt_2',
    data: { chat_id: 'chat_2', from: '+10000000001', message: { parts: [{ type: 'text', value: 'hi' }] } },
  });
  assert.equal(m.chatId, 'chat_2');
  assert.equal(m.sender, '+10000000001');
  assert.equal(m.text, 'hi');
});
