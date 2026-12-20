// A photo and its caption arrive as two events, about a second apart, in either order. They must be
// handled as ONE message, and one chat is handled one turn at a time. Everything is a fake: a fake
// clock for the timers, a fake agent and a fake send. No network, no real waiting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInboundProcessor, mergeParts, parseWaitMs, DEFAULT_COALESCE_MS, DEFAULT_COALESCE_MAX_MS } from '../src/inbound.js';

const PHONE_A = '+14155550101';
const PHONE_B = '+14155550102';

let counter = 0;
function event(parts, { chat = 'chat_1', sender = PHONE_A, group = false, service = 'iMessage' } = {}) {
  counter++;
  return {
    event_type: 'message.received',
    event_id: `evt_${counter}`,
    data: { chat: { id: chat, is_group: group }, sender_handle: { handle: sender, service }, parts },
  };
}
const text = (value) => ({ type: 'text', value });
const photo = (id = 'm1') => ({ type: 'media', id, url: `https://cdn.example/${id}.jpg`, mime_type: 'image/jpeg', size_bytes: 10, filename: `${id}.jpg` });

/** A manual clock for setTimer and clearTimer: nothing runs until `advance` moves time forward. */
function fakeTimers() {
  let t = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    get now() {
      return t;
    },
    get pending() {
      return pending.size;
    },
    setTimer(fn, ms) {
      const id = nextId++;
      pending.set(id, { at: t + ms, fn });
      return id;
    },
    clearTimer(id) {
      pending.delete(id);
    },
    advance(ms) {
      const target = t + ms;
      for (;;) {
        let next = null;
        for (const [id, timer] of pending) {
          if (timer.at <= target && (!next || timer.at < next.timer.at)) next = { id, timer };
        }
        if (!next) break;
        pending.delete(next.id);
        t = Math.max(t, next.timer.at);
        next.timer.fn();
      }
      t = target;
    },
  };
}

/** Let queued promise callbacks run. */
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A gate: `wait()` blocks until `open()`. */
function gate() {
  let open;
  const promise = new Promise((resolve) => {
    open = resolve;
  });
  return { wait: () => promise, open };
}

function setup({ coalesceMs = 2000, coalesceMaxMs = 5000, handle, deliver } = {}) {
  const timers = fakeTimers();
  const logs = [];
  const recorded = [];
  const handled = [];
  const delivered = [];
  const processInbound = createInboundProcessor({
    agentDeps: { fake: true },
    handle:
      handle ??
      (async (msg) => {
        handled.push(msg);
        return { parts: [{ type: 'text', value: `reply ${handled.length}` }], summary: `reply ${handled.length}` };
      }),
    deliver:
      deliver ??
      (async (chatId, parts) => {
        delivered.push({ chatId, parts });
        return { mediaSent: 0, textOnlyFallback: false };
      }),
    record: (turn) => recorded.push(turn),
    ping: () => {},
    log: (line) => logs.push(line),
    now: () => timers.now,
    coalesceMs,
    coalesceMaxMs,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  return { processInbound, timers, logs, recorded, handled, delivered };
}

test('the caption comes first, the photo a second later: the agent is called once with both', async () => {
  const s = setup();
  const first = s.processInbound(event([text("it's on the shelf")]), 0);
  s.timers.advance(1000);
  const second = s.processInbound(event([photo('m1')]), 1000);
  assert.equal(s.handled.length, 0, 'nothing is handled while parts may still come');
  s.timers.advance(1999);
  assert.equal(s.handled.length, 0, 'the quiet time restarted with the photo');
  s.timers.advance(1);
  await Promise.all([first, second]);
  assert.equal(s.handled.length, 1);
  assert.equal(s.handled[0].text, "it's on the shelf");
  assert.equal(s.handled[0].media.length, 1);
  assert.equal(s.handled[0].media[0].id, 'm1');
  assert.equal(s.delivered.length, 1, 'one reply for the one merged message');
});

test('the photo comes first, the caption after it: the same merged message', async () => {
  const s = setup();
  const first = s.processInbound(event([photo('m1')]), 0);
  s.timers.advance(1000);
  const second = s.processInbound(event([text("it's on the shelf")]), 1000);
  s.timers.advance(2000);
  await Promise.all([first, second]);
  assert.equal(s.handled.length, 1);
  assert.equal(s.handled[0].text, "it's on the shelf");
  assert.deepEqual(s.handled[0].media.map((m) => m.id), ['m1']);
});

test('the merged message takes eventId, chatId, sender, service and isGroup from the first part', async () => {
  const s = setup();
  const e1 = event([photo('m1')]);
  const e2 = event([text('shelf')]);
  const p1 = s.processInbound(e1, 0);
  const p2 = s.processInbound(e2, 100);
  s.timers.advance(2100);
  await Promise.all([p1, p2]);
  const msg = s.handled[0];
  assert.equal(msg.eventId, e1.event_id);
  assert.equal(msg.chatId, 'chat_1');
  assert.equal(msg.sender, PHONE_A);
  assert.equal(msg.service, 'iMessage');
  assert.equal(msg.isGroup, false);
});

test('several texts and photos merge in arrival order, empty texts are skipped', async () => {
  const s = setup();
  const ps = [
    s.processInbound(event([text('first')]), 0),
    s.processInbound(event([photo('m1')]), 10),
    s.processInbound(event([text('   ')]), 20),
    s.processInbound(event([text('second'), photo('m2')]), 30),
  ];
  s.timers.advance(2030);
  await Promise.all(ps);
  assert.equal(s.handled.length, 1);
  assert.equal(s.handled[0].text, 'first\nsecond');
  assert.deepEqual(s.handled[0].media.map((m) => m.id), ['m1', 'm2']);
});

test('mergeParts: one part is returned as it is', () => {
  const only = { eventId: 'e', chatId: 'c', sender: 's', text: 'hi', media: [] };
  assert.equal(mergeParts([only]), only);
});

test('two messages further apart than the quiet time are two turns, in order', async () => {
  const s = setup();
  const p1 = s.processInbound(event([text('one')]), 0);
  s.timers.advance(2000);
  await p1;
  const p2 = s.processInbound(event([text('two')]), 2500);
  s.timers.advance(2000);
  await p2;
  assert.deepEqual(s.handled.map((m) => m.text), ['one', 'two']);
  assert.equal(s.delivered.length, 2);
});

test('a steady trickle never waits longer than the maximum', async () => {
  const s = setup({ coalesceMs: 2000, coalesceMaxMs: 5000 });
  const ps = [];
  let handledAt = null;
  for (let i = 0; i < 8; i++) {
    ps.push(s.processInbound(event([text(`part ${i}`)]), s.timers.now));
    s.timers.advance(1000);
    await tick();
    if (handledAt === null && s.handled.length > 0) handledAt = s.timers.now;
  }
  // The first batch was closed 5000 ms after its first part, although a part came every second.
  assert.equal(handledAt, 5000);
  assert.equal(s.handled[0].text, 'part 0\npart 1\npart 2\npart 3\npart 4');
  s.timers.advance(2000);
  await Promise.all(ps);
  assert.equal(s.handled.length, 2);
  assert.equal(s.handled[1].text, 'part 5\npart 6\npart 7');
  assert.equal(s.timers.pending, 0, 'no timer is left behind');
});

test('two chats at the same time are two independent batches', async () => {
  const s = setup();
  const a1 = s.processInbound(event([photo('a')], { chat: 'chat_A', sender: PHONE_A }), 0);
  s.timers.advance(500);
  const b1 = s.processInbound(event([text('b text')], { chat: 'chat_B', sender: PHONE_B }), 500);
  s.timers.advance(500);
  const a2 = s.processInbound(event([text('a text')], { chat: 'chat_A', sender: PHONE_A }), 1000);
  s.timers.advance(2000);
  await Promise.all([a1, a2, b1]);
  assert.equal(s.handled.length, 2);
  const byChat = Object.fromEntries(s.handled.map((m) => [m.chatId, m]));
  assert.equal(byChat.chat_A.text, 'a text');
  assert.equal(byChat.chat_A.media.length, 1);
  assert.equal(byChat.chat_B.text, 'b text');
  assert.equal(byChat.chat_B.media.length, 0);
});

test('the same chat: the second batch starts only after the first batch was sent', async () => {
  const order = [];
  const sendGate = gate();
  const s = setup({
    coalesceMs: 0,
    handle: async (msg) => {
      order.push(`handle ${msg.text}`);
      return { parts: [{ type: 'text', value: msg.text }], summary: msg.text };
    },
    deliver: async (chatId, parts) => {
      order.push(`deliver ${parts[0].value} start`);
      if (parts[0].value === 'one') await sendGate.wait();
      order.push(`deliver ${parts[0].value} end`);
      return { mediaSent: 0 };
    },
  });
  const p1 = s.processInbound(event([text('one')]), 0);
  const p2 = s.processInbound(event([text('two')]), 1);
  const other = s.processInbound(event([text('elsewhere')], { chat: 'chat_B', sender: PHONE_B }), 2);
  await other;
  assert.ok(order.includes('deliver elsewhere end'), 'another chat is not held back');
  assert.ok(!order.includes('handle two'), 'the second turn of the same chat waits');
  sendGate.open();
  await Promise.all([p1, p2]);
  const mine = order.filter((line) => !line.includes('elsewhere'));
  assert.deepEqual(mine, ['handle one', 'deliver one start', 'deliver one end', 'handle two', 'deliver two start', 'deliver two end']);
});

test('an error in one batch does not stop the next batch of the same chat', async () => {
  let n = 0;
  const s = setup({
    coalesceMs: 0,
    handle: async (msg) => {
      n++;
      if (n === 1) throw Object.assign(new Error('model down'), { code: 'BRAIN_DOWN' });
      return { parts: [{ type: 'text', value: msg.text }], summary: msg.text };
    },
  });
  const p1 = s.processInbound(event([text('one')]), 0);
  const p2 = s.processInbound(event([text('two')]), 1);
  await assert.rejects(p1, /model down/);
  await p2;
  assert.equal(n, 2);
  assert.equal(s.delivered.length, 2);
  assert.match(s.delivered[0].parts[0].value, /Something went wrong on my side/, 'the failed first batch got the one line to send it again (nothing had been sent)');
  assert.equal(s.delivered[1].parts[0].value, 'two');
});

test('a failed batch rejects the promise of its first event only, once', async () => {
  const s = setup({
    handle: async () => {
      throw new Error('boom');
    },
  });
  const p1 = s.processInbound(event([text('caption')]), 0);
  const p2 = s.processInbound(event([photo('m1')]), 100);
  s.timers.advance(2100);
  await assert.rejects(p1, /boom/);
  await p2; // the second event of the same batch just waits for the end
});

test('coalesceMs 0 handles each message right away, still one turn at a time per chat', async () => {
  const s = setup({ coalesceMs: 0 });
  const p1 = s.processInbound(event([text("it's on the shelf")]), 0);
  const p2 = s.processInbound(event([photo('m1')]), 1);
  await Promise.all([p1, p2]);
  assert.equal(s.timers.pending, 0, 'no timer is ever started');
  assert.equal(s.handled.length, 2, 'not merged');
  assert.equal(s.handled[0].text, "it's on the shelf");
  assert.equal(s.handled[1].media.length, 1);
});

test('the log lines stay per event, the out line counts from the first part', async () => {
  const s = setup();
  s.timers.advance(1000);
  const p1 = s.processInbound(event([text("it's on the shelf")]), s.timers.now); // received at 1000
  s.timers.advance(1000);
  const p2 = s.processInbound(event([photo('m1')]), s.timers.now); // received at 2000
  s.timers.advance(2000); // the quiet time ends at 4000
  await Promise.all([p1, p2]);
  const lines = s.logs.map((l) => l.replace(/who=u_[0-9a-f]{10}/, 'who=U'));
  assert.deepEqual(lines, [
    '[turn] who=U dir=in len=17 media=0',
    '[turn] who=U dir=in len=0 media=1',
    '[turn] who=U dir=out len=7 media=0 ms=3000', // 4000 minus the first part's 1000
  ]);
  assert.deepEqual(s.recorded.map((r) => r.direction), ['in', 'in', 'out']);
  const all = s.logs.join('\n');
  assert.ok(!all.includes('shelf') && !all.includes(PHONE_A), 'no text and no phone number in the log');
});

test('a group chat is logged but never buffered or handled', async () => {
  const s = setup();
  await s.processInbound(event([text('hi all')], { group: true }), 0);
  assert.equal(s.timers.pending, 0);
  assert.equal(s.handled.length, 0);
  assert.equal(s.logs.length, 1);
});

test('two senders in one chat id are kept apart', async () => {
  const s = setup();
  const a = s.processInbound(event([text('from a')], { sender: PHONE_A }), 0);
  const b = s.processInbound(event([text('from b')], { sender: PHONE_B }), 0);
  s.timers.advance(2000);
  await Promise.all([a, b]);
  assert.deepEqual(s.handled.map((m) => m.text).sort(), ['from a', 'from b']);
});

test('parseWaitMs: whole numbers from 0 up, anything else the fallback', () => {
  assert.equal(parseWaitMs('1500', 7), 1500);
  assert.equal(parseWaitMs(' 300 ', 7), 300);
  assert.equal(parseWaitMs('0', 7), 0);
  assert.equal(parseWaitMs(0, 7), 0);
  assert.equal(parseWaitMs(250, 7), 250);
  for (const bad of [undefined, null, '', ' ', 'abc', '-5', -5, '1.5', 1.5, '12ms', NaN, Infinity, {}, '1e3']) {
    assert.equal(parseWaitMs(bad, 7), 7, `${String(bad)} falls back`);
  }
});

test('the defaults are 2000 and 5000 ms, and the env values are used when no option is given', async () => {
  assert.equal(DEFAULT_COALESCE_MS, 2000);
  assert.equal(DEFAULT_COALESCE_MAX_MS, 5000);
  const saved = { quiet: process.env.COALESCE_MS, max: process.env.COALESCE_MAX_MS };
  try {
    const delays = [];
    const build = () =>
      createInboundProcessor({
        agentDeps: {},
        handle: async () => null,
        record: () => {},
        ping: () => {},
        log: () => {},
        setTimer: (fn, ms) => delays.push(ms) && delays.length,
        clearTimer: () => {},
      });

    delete process.env.COALESCE_MS;
    delete process.env.COALESCE_MAX_MS;
    build()(event([text('x')]), 0);
    assert.deepEqual(delays, [5000, 2000], 'unset: the defaults (max timer first, then the quiet timer)');

    delays.length = 0;
    process.env.COALESCE_MS = '300';
    process.env.COALESCE_MAX_MS = '900';
    build()(event([text('x')]), 0);
    assert.deepEqual(delays, [900, 300], 'set: the env values');

    delays.length = 0;
    process.env.COALESCE_MS = '-1';
    process.env.COALESCE_MAX_MS = 'soon';
    build()(event([text('x')]), 0);
    assert.deepEqual(delays, [5000, 2000], 'negative or invalid: the defaults');
  } finally {
    for (const [name, value] of [['COALESCE_MS', saved.quiet], ['COALESCE_MAX_MS', saved.max]]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('the agent is told how long the message already waited: the quiet time for more parts counts', async () => {
  const s = setup();
  const first = s.processInbound(event([text("it's on the shelf")]), 0);
  s.timers.advance(1000);
  const second = s.processInbound(event([photo('m1')]), 1000);
  s.timers.advance(2000);
  await Promise.all([first, second]);
  assert.equal(s.handled[0].waitedMs, 3000, '1 s until the photo, then 2 s quiet');
});

test('the agent is told how long the message already waited: the turn before it counts too', async () => {
  const turnGate = gate();
  const waits = [];
  const s = setup({
    coalesceMs: 0,
    handle: async (msg) => {
      waits.push(msg.waitedMs);
      if (msg.text === 'one') await turnGate.wait();
      return { parts: [{ type: 'text', value: msg.text }], summary: msg.text };
    },
  });
  const p1 = s.processInbound(event([text('one')]), 0);
  const p2 = s.processInbound(event([text('two')]), 500);
  await tick();
  s.timers.advance(4000);
  turnGate.open();
  await Promise.all([p1, p2]);
  assert.deepEqual(waits, [0, 3500], 'the second message was received at 500 ms and was handled at 4000 ms');
});

test('nothing to say (an acknowledgement): no send, no out line, and the next message is still handled', async () => {
  let n = 0;
  const s = setup({
    coalesceMs: 0,
    handle: async (msg) => {
      n++;
      return n === 1 ? null : { parts: [{ type: 'text', value: msg.text }], summary: msg.text };
    },
  });
  await s.processInbound(event([text('ok')]), 0);
  assert.equal(s.delivered.length, 0);
  assert.ok(!s.logs.some((line) => /dir=out/.test(line)), 'no out line for a reply that was not sent');
  await s.processInbound(event([text('where is the tape?')]), 1);
  assert.equal(s.delivered.length, 1);
});

test('mergeParts: the message with the words, the one with the photo, and a mention in any part', () => {
  const photo = { eventId: 'e1', messageId: 'm_photo', chatId: 'c', sender: 's', text: '', media: [{ id: 'a' }], mentionsMe: false };
  const words = { eventId: 'e2', messageId: 'm_words', chatId: 'c', sender: 's', text: 'Tag, garage', media: [], mentionsMe: true };
  for (const parts of [[photo, words], [words, photo]]) {
    const merged = mergeParts(parts);
    assert.equal(merged.messageId, 'm_words');
    assert.equal(merged.photoMessageId, 'm_photo');
    assert.equal(merged.mentionsMe, true);
  }
});
