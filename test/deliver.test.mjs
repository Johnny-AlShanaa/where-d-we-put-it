import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deliverReply } from '../src/deliver.js';

const SECRET_TEXT = 'your passport is in the bedroom safe';
const withPhotos = [
  { type: 'text', value: SECRET_TEXT },
  { type: 'media', attachment_id: 'att_1' },
  { type: 'media', attachment_id: 'att_2' },
];

/** A send double: `failures` is how many calls fail first (with a Linq-like error). */
function fakeSend(failures = 0) {
  const sent = [];
  const send = async (chatId, parts) => {
    sent.push({ chatId, parts });
    if (sent.length <= failures) throw Object.assign(new Error(`Linq POST -> 500: ${SECRET_TEXT}`), { status: 500 });
    return { ok: true };
  };
  return { send, sent };
}

test('a reply that goes through is sent once and every photo is counted', async () => {
  const { send, sent } = fakeSend();
  const result = await deliverReply('c1', withPhotos, { send, warn: () => assert.fail('no warning expected') });
  assert.deepEqual(result, { mediaSent: 2, textOnlyFallback: false });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].parts, withPhotos);
});

test('if the send with photos fails, the text goes out alone, once, and no photo is counted', async () => {
  const { send, sent } = fakeSend(1);
  const warnings = [];
  const result = await deliverReply('c1', withPhotos, { send, warn: (line) => warnings.push(line) });
  assert.deepEqual(result, { mediaSent: 0, textOnlyFallback: true });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].chatId, 'c1');
  assert.deepEqual(sent[1].parts, [{ type: 'text', value: SECRET_TEXT }]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /2 photo/);
  assert.match(warnings[0], /500/);
  assert.ok(!warnings[0].includes('passport') && !warnings[0].includes('safe'), 'the warning never carries message text');
});

test('a text-only reply that fails is not retried: the error goes up', async () => {
  const { send, sent } = fakeSend(1);
  await assert.rejects(() => deliverReply('c1', [{ type: 'text', value: 'hi' }], { send, warn: () => {} }), /500/);
  assert.equal(sent.length, 1);
});

test('if the text-only fallback fails too, that error goes up and there is no third try', async () => {
  const { send, sent } = fakeSend(2);
  await assert.rejects(() => deliverReply('c1', withPhotos, { send, warn: () => {} }), /500/);
  assert.equal(sent.length, 2);
});

test('when the photo send got no answer at all (network), no second, different message follows: it might have arrived', async () => {
  const sent = [];
  const send = async (chatId, parts) => {
    sent.push({ chatId, parts });
    throw Object.assign(new TypeError('fetch failed'), { networkError: true });
  };
  await assert.rejects(() => deliverReply('c1', withPhotos, { send, warn: () => {} }), /fetch failed/);
  assert.equal(sent.length, 1, 'no text-only fallback: the reply with photos may be on its way');
});

test('replyTo is passed on, and a refused one is left out instead of losing the answer', async () => {
  const sent = [];
  const refuse = async (chatId, parts, opts) => {
    sent.push({ parts, replyTo: opts?.replyTo ?? null });
    if (opts?.replyTo) throw Object.assign(new Error('Linq POST -> 400'), { status: 400 });
    return { ok: true };
  };
  const warnings = [];
  const result = await deliverReply('c1', withPhotos, { replyTo: 'msg_1', send: refuse, warn: (line) => warnings.push(line) });
  assert.deepEqual(result, { mediaSent: 2, textOnlyFallback: false }, 'the photos are still there');
  assert.deepEqual(sent.map((s) => s.replyTo), ['msg_1', null]);
  assert.equal(warnings.length, 1);
  assert.doesNotMatch(warnings[0], /passport/);

  // A send whose fate is open (a 5xx) is not repeated without it: that could deliver the answer twice.
  const open = async () => {
    throw Object.assign(new Error('Linq POST -> 500'), { status: 500 });
  };
  await assert.rejects(deliverReply('c1', [{ type: 'text', value: 'x' }], { replyTo: 'msg_1', send: open, warn: () => assert.fail('no second send') }));
});
