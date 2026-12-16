import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  verifyWebhook,
  parseInbound,
  sendToChat,
  isAttachmentNotReady,
  startTyping,
  stopTyping,
  react,
  sendPoll,
  shareContactCard,
  getChat,
  createGroupChat,
  nameGroupChat,
  SEND_TRANSIENT_DELAYS_MS,
  SEND_MAX_RETRY_AFTER_MS,
  SEND_BUDGET_MS,
} from '../src/linq.js';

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

test('the message id and a mention of our line are read from both shapes', () => {
  const now = parseInbound({
    data: {
      id: 'msg_1',
      chat: { id: 'chat_1', is_group: true },
      sender_handle: { handle: '+10000000000' },
      parts: [{ type: 'text', value: 'Tag, where is the drill?', mentions: [{ handle: '+10000000009', is_me: true, range: [0, 3] }] }],
    },
  });
  assert.equal(now.messageId, 'msg_1');
  assert.equal(now.mentionsMe, true);
  assert.equal(now.isGroup, true);

  const older = parseInbound({
    data: {
      chat_id: 'chat_2',
      from: '+10000000001',
      message: { id: 'msg_2', parts: [{ type: 'text', value: 'hi Anna', mentions: [{ handle: '+10000000002', is_me: false, range: [3, 7] }] }] },
    },
  });
  assert.equal(older.messageId, 'msg_2');
  assert.equal(older.mentionsMe, false, 'somebody else was named');
  assert.equal(parseInbound({ data: { chat_id: 'c', from: '+10000000001', message: { parts: [{ type: 'text', value: 'x', mentions: null }] } } }).mentionsMe, false);
});

// ---- sending: errors carry status and body, error 2007 is retried ----

const realFetch = globalThis.fetch;
const realKey = process.env.LINQ_API_KEY;

/**
 * Replace fetch with a queue of responses ({status, body, headers}) or failures ({fail: Error}); records the number of
 * calls and every request body (`state.bodies`, parsed).
 */
function mockLinq(t, responses) {
  const state = { calls: 0, bodies: [] };
  process.env.LINQ_API_KEY = 'test-key';
  if (!console.warn.mock) t.mock.method(console, 'warn', () => {});
  globalThis.fetch = async (url, init) => {
    const next = responses[Math.min(state.calls, responses.length - 1)];
    state.calls++;
    state.bodies.push(init?.body ? JSON.parse(init.body) : null);
    if (next.fail) throw next.fail;
    return new Response(typeof next.body === 'string' ? next.body : JSON.stringify(next.body), { status: next.status, headers: next.headers });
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
    () => sendToChat('c1', [{ type: 'text', value: 'hi' }], { sleep: async () => assert.fail('a 400 is not waited for') }),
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
    () => sendToChat('c1', [{ type: 'text', value: 'hi' }], { sleep: async () => {} }),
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

// ---- sending: the idempotency key, and trying again after a failure that can pass ----

const TEXT = [{ type: 'text', value: 'hi' }];
const keyOf = (body) => body?.message?.idempotency_key;
const tooBusy = (headers) => ({ status: 429, body: { code: 1429, message: 'slow down' }, headers });
const down = { status: 503, body: { message: 'unavailable' } };
const connectionReset = () => ({ fail: Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }) });

test('every send carries an idempotency key inside message, next to the parts, and a new send gets a new key', async (t) => {
  const state = mockLinq(t, [ok]);
  await sendToChat('c1', TEXT);
  await sendToChat('c1', TEXT);
  assert.deepEqual(state.bodies[0].message.parts, TEXT);
  assert.match(keyOf(state.bodies[0]), /^[0-9a-f-]{36}$/);
  assert.notEqual(keyOf(state.bodies[0]), keyOf(state.bodies[1]));
  assert.equal(state.bodies[0].idempotency_key, undefined, 'the key is part of message, not of the top level');
});

test('a 5xx is sent again with the SAME key (the first one may have gone through), then succeeds', async (t) => {
  const state = mockLinq(t, [down, down, ok]);
  const waits = [];
  const result = await sendToChat('c1', TEXT, { sleep: async (ms) => waits.push(ms) });
  assert.deepEqual(result, { chat_id: 'c1' });
  assert.equal(state.calls, 3);
  assert.equal(new Set(state.bodies.map(keyOf)).size, 1, 'one message, one key');
  assert.deepEqual(waits, SEND_TRANSIENT_DELAYS_MS);
});

test('a network error is sent again with the same key, at most twice', async (t) => {
  let state = mockLinq(t, [connectionReset(), ok]);
  await sendToChat('c1', TEXT, { sleep: async () => {} });
  assert.equal(state.calls, 2);
  assert.equal(keyOf(state.bodies[0]), keyOf(state.bodies[1]));

  state = mockLinq(t, [connectionReset()]);
  await assert.rejects(
    () => sendToChat('c1', TEXT, { sleep: async () => {} }),
    (err) => err.networkError === true && /fetch failed/.test(err.message),
  );
  assert.equal(state.calls, 3, 'the first send and two more, no more');
});

test('a 429 is sent again with a NEW key (it was refused for sure) and waits for the Retry-After it was given', async (t) => {
  const state = mockLinq(t, [tooBusy({ 'Retry-After': '2' }), ok]);
  const waits = [];
  await sendToChat('c1', TEXT, { sleep: async (ms) => waits.push(ms) });
  assert.equal(state.calls, 2);
  assert.notEqual(keyOf(state.bodies[0]), keyOf(state.bodies[1]));
  assert.deepEqual(waits, [2000]);
});

test('a retry_after in the body counts too, and a Retry-After longer than the cap is not waited for', async (t) => {
  let state = mockLinq(t, [{ status: 429, body: { retry_after: 1 } }, ok]);
  const waits = [];
  await sendToChat('c1', TEXT, { sleep: async (ms) => waits.push(ms) });
  assert.deepEqual(waits, [1000]);

  const tooLong = String(SEND_MAX_RETRY_AFTER_MS / 1000 + 1);
  state = mockLinq(t, [tooBusy({ 'Retry-After': tooLong }), ok]);
  await assert.rejects(() => sendToChat('c1', TEXT, { sleep: async () => assert.fail('must not wait') }), /429/);
  assert.equal(state.calls, 1, 'the reply would be too late anyway');
});

test('a 4xx other than 408 and 429 is never sent again, and without a key nothing is sent', async (t) => {
  for (const status of [400, 401, 403, 404, 422]) {
    const state = mockLinq(t, [{ status, body: { message: 'no' } }, ok]);
    await assert.rejects(() => sendToChat('c1', TEXT, { sleep: async () => assert.fail('must not wait') }), new RegExp(String(status)));
    assert.equal(state.calls, 1, String(status));
  }
  delete process.env.LINQ_API_KEY;
  globalThis.fetch = async () => assert.fail('no request without a key');
  await assert.rejects(() => sendToChat('c1', TEXT), /LINQ_API_KEY/);
});

test('the whole send stays inside its budget: no new try starts when the waiting would reach it', async (t) => {
  const state = mockLinq(t, [down]);
  let clock = 0;
  const waits = [];
  await assert.rejects(
    () =>
      sendToChat('c1', TEXT, {
        budgetMs: 1000,
        now: () => clock,
        sleep: async (ms) => {
          waits.push(ms);
          clock += ms;
        },
      }),
    /503/,
  );
  assert.deepEqual(waits, [500], 'the second wait (1500 ms) would pass the budget');
  assert.equal(state.calls, 2);
  assert.ok(SEND_BUDGET_MS <= 20_000);
});

test('error 2007 and a 5xx in the same send: the key changes after 2007 and stays after the 5xx', async (t) => {
  const state = mockLinq(t, [notReady, down, ok]);
  await sendToChat('c1', MEDIA_PARTS, { sleep: async () => {} });
  const [first, second, third] = state.bodies.map(keyOf);
  assert.notEqual(first, second, 'after 2007 the message was not delivered: new key');
  assert.equal(second, third, 'after the 5xx the same key goes again');
});

test('the log line of a retry has the status and the count, never the message', async (t) => {
  mockLinq(t, [down, ok]);
  await sendToChat('c1', [{ type: 'text', value: 'my passport is in the safe' }], { sleep: async () => {} });
  const lines = console.warn.mock.calls.map((c) => c.arguments.join(' '));
  assert.ok(lines.some((l) => /send failed \(503\)/.test(l)));
  assert.ok(!lines.some((l) => l.includes('passport')));
});

// ---- native touches: one request each, with exactly what the Linq docs ask for ----

test('a reply can be attached to the message it answers', async (t) => {
  const state = mockLinq(t, [ok]);
  await sendToChat('c1', [{ type: 'text', value: 'hi' }], { replyTo: 'msg_1' });
  assert.deepEqual(state.bodies[0].message.reply_to, { message_id: 'msg_1', part_index: 0 });
  await sendToChat('c1', [{ type: 'text', value: 'hi' }]);
  assert.equal('reply_to' in state.bodies[1].message, false);
});

test('typing, tapback, poll, contact card and group chat requests', async (t) => {
  const calls = [];
  mockLinq(t, [ok]);
  const inner = globalThis.fetch;
  globalThis.fetch = (url, init) => {
    calls.push(`${init.method} ${new URL(url).pathname.replace('/api/partner/v3', '')}`);
    return inner(url, init);
  };
  const bodyOf = async (run) => {
    let sent;
    const f = globalThis.fetch;
    globalThis.fetch = (url, init) => {
      sent = init.body ? JSON.parse(init.body) : null;
      return f(url, init);
    };
    await run();
    globalThis.fetch = f;
    return sent;
  };

  assert.equal(await bodyOf(() => startTyping('c 1')), null);
  assert.equal(await bodyOf(() => stopTyping('c 1')), null);
  assert.deepEqual(await bodyOf(() => react('m1', 'love')), { operation: 'add', type: 'love' });
  const poll = await bodyOf(() => sendPoll('c1', ['Phone charger', 'Laptop charger']));
  assert.deepEqual(poll.poll.options, [{ text: 'Phone charger' }, { text: 'Laptop charger' }]);
  assert.match(poll.poll.idempotency_key, /^[0-9a-f-]{36}$/);
  assert.equal(await bodyOf(() => shareContactCard('c1')), null);
  await getChat('c1');
  const group = await bodyOf(() => createGroupChat({ from: '+10000000009', to: ['+10000000000', '+10000000001'], text: 'Hello' }));
  assert.deepEqual([group.from, group.to, group.message.parts], ['+10000000009', ['+10000000000', '+10000000001'], [{ type: 'text', value: 'Hello' }]]);
  assert.deepEqual(await bodyOf(() => nameGroupChat('g1', { name: 'Home' })), { display_name: 'Home' });

  assert.deepEqual(calls, [
    'POST /chats/c%201/typing',
    'DELETE /chats/c%201/typing',
    'POST /messages/m1/reactions',
    'POST /chats/c1/polls',
    'POST /chats/c1/share_contact_card',
    'GET /chats/c1',
    'POST /chats',
    'PUT /chats/g1',
  ]);
});
