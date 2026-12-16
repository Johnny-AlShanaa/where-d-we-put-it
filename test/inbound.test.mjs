// Server logs: only the pseudonym, the direction, lengths, counts and timing. Never message text,
// never a phone number. Everything is a fake: no network, no database file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInboundProcessor, safeError, turnLine } from '../src/inbound.js';

const PHONE = '+14155550123';
const SECRET_TEXT = 'my passport number is in the blue folder, call +1 415 555 0123 or me@example.com';

function event(parts, { sender = PHONE, group = false } = {}) {
  return {
    event_type: 'message.received',
    event_id: 'evt_1',
    data: { chat: { id: 'chat_9', is_group: group }, sender_handle: { handle: sender, service: 'iMessage' }, parts },
  };
}
const text = (value) => ({ type: 'text', value });
const media = () => ({ type: 'media', id: 'm1', url: 'https://cdn.example/p.jpg', mime_type: 'image/jpeg', size_bytes: 10, filename: 'p.jpg' });

/** A processor wired to fakes. `clock.t` is advanced by the fake handler to simulate work. */
function setup({ replyText = 'Saved in the garage. Call 415 555 0123 if lost.', deliverFails = false, handleResult } = {}) {
  const logs = [];
  const recorded = [];
  const pings = [];
  const clock = { t: 10_000 };
  const calls = { handle: 0, deliver: 0 };
  const processInbound = createInboundProcessor({
    agentDeps: { fake: true },
    handle: async (msg) => {
      calls.handle++;
      clock.t += 700; // the model call
      return handleResult === undefined ? { parts: [{ type: 'text', value: replyText }, { type: 'media', attachment_id: 'a1' }], summary: replyText } : handleResult;
    },
    deliver: async () => {
      calls.deliver++;
      clock.t += 300; // the send
      if (deliverFails) throw Object.assign(new Error('Linq POST /chats/x/messages -> 500: ' + SECRET_TEXT), { status: 500 });
      return { mediaSent: 1, textOnlyFallback: false };
    },
    record: (turn) => recorded.push(turn),
    ping: (sender) => pings.push(sender),
    log: (line) => logs.push(line),
    now: () => clock.t,
    coalesceMs: 0, // these tests are about logging, not about waiting for more parts (see inbound-coalesce.test.mjs)
  });
  return { processInbound, logs, recorded, pings, clock, calls };
}

test('turnLine measures the text and never prints it', () => {
  const line = turnLine({ who: 'u_abc', direction: 'in', text: SECRET_TEXT, media: 2 });
  assert.equal(line, `[turn] who=u_abc dir=in len=${SECRET_TEXT.length} media=2`);
  assert.ok(!line.includes('passport') && !line.includes('415'));
  assert.equal(turnLine({ who: 'u_abc', direction: 'out', text: 'abc', media: 0, ms: 1234 }), '[turn] who=u_abc dir=out len=3 media=0 ms=1234');
  assert.equal(turnLine({ who: 'u_abc', direction: 'in' }), '[turn] who=u_abc dir=in len=0 media=0');
});

test('inbound then outbound: two log lines with lengths, media counts and the total time, nothing else', async () => {
  const s = setup();
  await s.processInbound(event([text(SECRET_TEXT), media()]), 10_000);
  assert.equal(s.logs.length, 2);
  assert.match(s.logs[0], /^\[turn\] who=u_[0-9a-f]{10} dir=in len=\d+ media=1$/);
  assert.match(s.logs[1], /^\[turn\] who=u_[0-9a-f]{10} dir=out len=\d+ media=1 ms=1000$/);
  assert.ok(s.logs[0].includes(`len=${SECRET_TEXT.length}`));
  assert.ok(s.logs[1].includes('len=47'), 'the reply length, not the reply');
  const all = s.logs.join('\n');
  for (const leak of ['passport', 'blue folder', 'example.com', '415', '5550123', PHONE, 'Saved in the garage']) {
    assert.ok(!all.includes(leak), `the log must not contain "${leak}"`);
  }
});

test('the total time runs from webhook receipt, not from when processing started', async () => {
  const s = setup();
  s.clock.t = 50_000;
  await s.processInbound(event([text('hello')]), 49_000); // received 1 s before processing began
  assert.match(s.logs[1], /ms=2000$/); // 1000 before + 700 model + 300 send
});

test('the turns mirror still gets the redacted text, and the user counter one ping', async () => {
  const s = setup();
  await s.processInbound(event([text(SECRET_TEXT)]), 10_000);
  assert.equal(s.recorded.length, 2);
  assert.equal(s.recorded[0].direction, 'in');
  assert.ok(!s.recorded[0].text.includes('example.com') && !s.recorded[0].text.includes('555'), 'numbers and e-mails are masked');
  assert.match(s.recorded[0].text, /\[email\]/);
  assert.match(s.recorded[0].text, /passport number is in the blue folder/);
  assert.equal(s.recorded[1].direction, 'out');
  assert.equal(s.recorded[1].media, 1);
  assert.match(s.recorded[0].who, /^u_[0-9a-f]{10}$/);
  assert.deepEqual(s.pings, [PHONE]);
});

test('what people write in a group is never answered, stored or counted, and its log line says nothing about it', async () => {
  const s = setup();
  await s.processInbound(event([text('hi all')], { group: true }), 10_000);
  assert.equal(s.calls.handle, 0);
  assert.deepEqual(s.logs, ['[group] message ignored']);
  assert.deepEqual([s.recorded, s.pings], [[], []], 'no turn, so nothing for the live feed either, and no user counted');
});

test('an event without a chat or a sender is ignored without a log line', async () => {
  const s = setup();
  await s.processInbound({ event_type: 'message.received', data: { parts: [text('x')] } }, 10_000);
  assert.equal(s.logs.length, 0);
  assert.equal(s.calls.handle, 0);
});

test('no reply from the agent: no send and no outbound line', async () => {
  const s = setup({ handleResult: null });
  await s.processInbound(event([text('hello')]), 10_000);
  assert.equal(s.calls.deliver, 0);
  assert.equal(s.logs.length, 1);
});

test('a failed send throws to the caller and writes no outbound line', async () => {
  const s = setup({ deliverFails: true });
  await assert.rejects(() => s.processInbound(event([text('hello')]), 10_000), /500/);
  assert.equal(s.logs.length, 1);
  assert.equal(s.recorded.length, 1);
});

test('safeError: an error from another service shows only its status, others a redacted message', () => {
  const fromLinq = Object.assign(new Error('Linq POST -> 400: ' + SECRET_TEXT), { status: 400 });
  assert.equal(safeError(fromLinq), 'HTTP 400');
  const local = safeError(new Error('call +1 415 555 0123 failed'));
  assert.ok(!local.includes('555'));
  assert.match(local, /^Error: call \[number\] failed$/);
  assert.equal(safeError(Object.assign(new Error('x'), { code: 'TIMEOUT' })), 'TIMEOUT: x');
  assert.equal(safeError(undefined), 'Error');
});
