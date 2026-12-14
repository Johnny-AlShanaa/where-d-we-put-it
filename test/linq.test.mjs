import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { verifyWebhook, parseInbound, sendToChat, isAttachmentNotReady } from '../src/linq.js';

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

// ---- sending: errors carry status and body, error 2007 is retried ----

const realFetch = globalThis.fetch;
const realKey = process.env.LINQ_API_KEY;

/** Replace fetch with a queue of responses ({status, body}); records the number of calls. */
function mockLinq(t, responses) {
  const state = { calls: 0 };
  process.env.LINQ_API_KEY = 'test-key';
  if (!console.warn.mock) t.mock.method(console, 'warn', () => {});
  globalThis.fetch = async () => {
    const next = responses[Math.min(state.calls, responses.length - 1)];
    state.calls++;
    return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body), { status: next.status });
  };
  t.after(() => {
    globalThis.fetch = realFetch;
    if (realKey === undefined) delete process.env.LINQ_API_KEY;
    else process.env.LINQ_API_KEY = realKey;
  });
  return state;
}

const MEDIA_PARTS = [
  { type: 'text', value: 'hi' },
  { type: 'media', attachment_id: 'att_1' },
];
const notReady = { status: 404, body: { code: 2007, message: 'attachment not ready' } };
const ok = { status: 200, body: { chat_id: 'c1' } };

test('a failed send throws an error with status and parsed body, message unchanged', async (t) => {
  mockLinq(t, [{ status: 400, body: { code: 1001, message: 'bad parts' } }]);
  await assert.rejects(
    () => sendToChat('c1', [{ type: 'text', value: 'hi' }]),
    (err) => {
      assert.equal(err.status, 400);
      assert.deepEqual(err.body, { code: 1001, message: 'bad parts' });
      assert.match(err.message, /^Linq POST \/chats\/c1\/messages -> 400: \{"code":1001/);
      return true;
    },
  );
});

test('a failed send with a body that is not JSON has body null', async (t) => {
  mockLinq(t, [{ status: 502, body: '<html>bad gateway</html>' }]);
  await assert.rejects(
    () => sendToChat('c1', [{ type: 'text', value: 'hi' }]),
    (err) => err.status === 502 && err.body === null && /bad gateway/.test(err.message),
  );
});

test('isAttachmentNotReady reads numeric and string codes in the usual shapes, and falls back to the raw text', () => {
  const e = (body, message = 'Linq error') => Object.assign(new Error(message), { body });
  assert.equal(isAttachmentNotReady(e({ code: 2007 })), true);
  assert.equal(isAttachmentNotReady(e({ code: '2007' })), true);
  assert.equal(isAttachmentNotReady(e({ error: { code: 2007 } })), true);
  assert.equal(isAttachmentNotReady(e({ error: { code: '2007' } })), true);
  assert.equal(isAttachmentNotReady(e({ errors: [{ code: 2007 }] })), true);
  assert.equal(isAttachmentNotReady(e({ error_code: 2007 })), true);
  assert.equal(isAttachmentNotReady(e(null, 'Linq POST /x -> 404: error 2007 attachment not ready')), true);
  assert.equal(isAttachmentNotReady(e({ message: 'attachment not ready' }, 'Linq POST /x -> 404: 2007')), true, 'no code in the body: raw text decides');
  assert.equal(isAttachmentNotReady(e({ code: 2003 }, 'Linq POST /x -> 404: {"code":2003,"detail":"id 2007"}')), false, 'a named code wins over stray digits');
  assert.equal(isAttachmentNotReady(e({ code: 1001 })), false);
  assert.equal(isAttachmentNotReady(e(null, 'Linq POST /x -> 500: id 12007')), false);
  assert.equal(isAttachmentNotReady(new Error('timeout')), false);
  assert.equal(isAttachmentNotReady(null), false);
});

test('error 2007 with a media part: waits and retries, then succeeds', async (t) => {
  const state = mockLinq(t, [notReady, notReady, ok]);
  const waits = [];
  const result = await sendToChat('c1', MEDIA_PARTS, { sleep: async (ms) => waits.push(ms) });
  assert.deepEqual(result, { chat_id: 'c1' });
  assert.equal(state.calls, 3);
  assert.deepEqual(waits, [2500, 2500], 'the default wait is 2.5 s');
});

test('error 2007 is retried at most 2 times, then the error is thrown', async (t) => {
  const state = mockLinq(t, [notReady]);
  const waits = [];
  await assert.rejects(
    () => sendToChat('c1', MEDIA_PARTS, { sleep: async (ms) => waits.push(ms), retryDelayMs: 5 }),
    (err) => err.status === 404 && err.body.code === 2007,
  );
  assert.equal(state.calls, 3, 'one send and two retries');
  assert.deepEqual(waits, [5, 5]);
});

test('error 2007 is retried when the code is a string, or only visible in the raw text', async (t) => {
  let state = mockLinq(t, [{ status: 404, body: { error: { code: '2007' } } }, ok]);
  await sendToChat('c1', MEDIA_PARTS, { sleep: async () => {} });
  assert.equal(state.calls, 2);

  state = mockLinq(t, [{ status: 404, body: 'Error 2007: attachment is not ready yet' }, ok]);
  await sendToChat('c1', MEDIA_PARTS, { sleep: async () => {} });
  assert.equal(state.calls, 2);
});

test('other errors, and text-only sends, are not retried', async (t) => {
  let state = mockLinq(t, [{ status: 400, body: { code: 1001 } }, ok]);
  await assert.rejects(() => sendToChat('c1', MEDIA_PARTS, { sleep: async () => assert.fail('must not wait') }), /400/);
  assert.equal(state.calls, 1);

  state = mockLinq(t, [notReady, ok]);
  await assert.rejects(() => sendToChat('c1', [{ type: 'text', value: 'hi' }], { sleep: async () => assert.fail('must not wait') }), /404/);
  assert.equal(state.calls, 1);
});
