// A message in a group chat is only looked at when it calls the bot. Everything else must leave no trace: no turn in the
// database, no log line with the sender or the length, no counter ping, no typing dots, no voice work, no timer.
// Fakes only: a fake clock for the timers, fake handlers and senders. No network, no real waiting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInboundProcessor } from '../src/inbound.js';
import { insertTurn } from '../src/store.js';
import { COPY } from '../src/agent.js';
import { groupHome, expectAnswer, ANSWER_WINDOW_MS } from '../src/core/groups.js';
import { decision, joinWithApproval, makeWorld } from './helpers.mjs';

const OWNER = '+10000000001';
const MEMBER = '+10000000002';
const GROUP = 'group_chat_x';

let counter = 0;
function event(parts, { chat = GROUP, sender = MEMBER, group = true } = {}) {
  counter++;
  return {
    event_type: 'message.received',
    event_id: `evt_${counter}`,
    data: { id: `msg_${counter}`, chat: { id: chat, is_group: group }, sender_handle: { handle: sender, service: 'iMessage' }, parts },
  };
}
const text = (value) => ({ type: 'text', value });
const mention = (value) => ({ type: 'text', value, mentions: [{ is_me: true, start: 0, end: 3 }] });
const photo = (id = 'm1') => ({ type: 'media', id, url: `https://cdn.example/${id}.jpg`, mime_type: 'image/jpeg', size_bytes: 10, filename: `${id}.jpg` });
const voiceNote = () => ({ type: 'media', id: 'a1', url: 'https://cdn.example/a1.m4a', mime_type: 'audio/x-m4a', size_bytes: 10, filename: 'a1.m4a' });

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
        for (const [id, timer] of pending) if (timer.at <= target && (!next || timer.at < next.timer.at)) next = { id, timer };
        if (!next) break;
        pending.delete(next.id);
        t = Math.max(t, next.timer.at);
        next.timer.fn();
      }
      t = target;
    },
  };
}

/** A processor whose group handler is a fake that only says what it was given. */
function setup({ coalesceMs = 2000, coalesceMaxMs = 5000, handleGroupMessage, mirror = false } = {}) {
  const timers = fakeTimers();
  const logs = [];
  const recorded = [];
  const pinged = [];
  const handled = [];
  const delivered = [];
  const prefetched = [];
  const privateHandled = [];
  const processInbound = createInboundProcessor({
    agentDeps: { fake: true },
    handle: async (msg) => {
      privateHandled.push(msg);
      return { parts: [{ type: 'text', value: 'private' }], summary: 'private' };
    },
    handleGroupMessage:
      handleGroupMessage ??
      (async (msg) => {
        handled.push(msg);
        return { parts: [{ type: 'text', value: `group reply ${handled.length}` }], summary: `group reply ${handled.length}` };
      }),
    voice: { prefetch: (msg) => prefetched.push(msg), handle: async (msg, next) => next(msg) },
    deliver: async (chatId, parts, options) => {
      delivered.push({ chatId, parts, options });
      return { mediaSent: 0, textOnlyFallback: false };
    },
    record: (turn) => recorded.push(turn),
    isMirrorSender: () => mirror,
    ping: (sender) => pinged.push(sender),
    log: (line) => logs.push(line),
    now: () => timers.now,
    coalesceMs,
    coalesceMaxMs,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  return { processInbound, timers, logs, recorded, pinged, handled, delivered, prefetched, privateHandled };
}

const IGNORED = '[group] message ignored';

test('a group message that does not call the bot leaves nothing: one log line, no turn, no ping, no timer, no handler', async () => {
  const s = setup();
  for (const words of ['dinner at 7?', 'who has the car keys', 'this is the Tag of my sister', 'price tag is too high', 'Guten Tag zusammen', 'jeden Tag']) {
    await s.processInbound(event([text(words)]), 0);
  }
  assert.deepEqual(s.logs, new Array(6).fill(IGNORED));
  assert.equal(s.handled.length, 0);
  assert.equal(s.recorded.length, 0);
  assert.equal(s.pinged.length, 0);
  assert.equal(s.delivered.length, 0);
  assert.equal(s.prefetched.length, 0);
  assert.equal(s.timers.pending, 0, 'nothing waits for more');
  assert.ok(!s.logs.join('\n').match(/who=|len=|\+1000/), 'no sender, no length, no number in any line');
});

test('a message that calls the bot is handled once, answered as a reply to it, and logged like a private turn', async () => {
  const s = setup({ mirror: true });
  const done = s.processInbound(event([text('Tag, where is the charger?')]), 0);
  assert.equal(s.handled.length, 0, 'it waits the quiet time for a photo');
  s.timers.advance(2000);
  await done;
  assert.equal(s.handled.length, 1);
  assert.equal(s.handled[0].text, 'Tag, where is the charger?');
  assert.equal(s.handled[0].isGroup, true);
  assert.equal(s.privateHandled.length, 0, 'never the private handler');
  assert.equal(s.delivered.length, 1);
  assert.equal(s.delivered[0].chatId, GROUP);
  assert.deepEqual(s.delivered[0].options, { replyTo: s.handled[0].messageId });
  assert.ok(s.handled[0].messageId);
  assert.deepEqual(s.recorded.map((t) => [t.direction, t.public]), [['in', true], ['out', true]]);
  assert.equal(s.pinged.length, 1);
  assert.equal(s.logs.filter((l) => l.startsWith('[turn]')).length, 2);
  assert.ok(!s.logs.join('\n').includes('charger'), 'the words never reach the log');
  assert.equal(s.prefetched.length, 0, 'no voice work for a group');
});

test('the public feed follows the sender: a called message of somebody who is not the demo phone is not public', async () => {
  const s = setup({ mirror: false });
  const done = s.processInbound(event([text('Tag, hi')]), 0);
  s.timers.advance(2000);
  await done;
  assert.deepEqual(s.recorded.map((t) => t.public), [false, false]);
});

test('an iMessage mention is a call, even with no word of its own', async () => {
  const s = setup();
  const done = s.processInbound(event([mention('@Tag where are the keys')]), 0);
  s.timers.advance(2000);
  await done;
  assert.equal(s.handled.length, 1);
  const bare = s.processInbound(event([{ type: 'text', value: '￼', mentions: [{ is_me: true }] }]), 100);
  s.timers.advance(2000);
  await bare;
  assert.equal(s.handled.length, 2);
});

test('a photo and a caption that calls the bot, in either order, are one called message', async () => {
  const s = setup();
  const first = s.processInbound(event([photo('m1')]), 0);
  s.timers.advance(1000);
  const second = s.processInbound(event([text("Tag, it's on the shelf")]), 1000);
  s.timers.advance(2000);
  await Promise.all([first, second]);
  assert.equal(s.handled.length, 1);
  assert.equal(s.handled[0].text, "Tag, it's on the shelf");
  assert.deepEqual(s.handled[0].media.map((m) => m.id), ['m1']);
  assert.equal(s.delivered.length, 1);
  assert.equal(s.pinged.length, 2, 'both parts count once the batch is known to be called');
  assert.equal(s.recorded.filter((t) => t.direction === 'in').length, 2);
  assert.equal(s.logs.filter((l) => l === IGNORED).length, 0, 'the held photo was not "ignored"');

  const caption = s.processInbound(event([text('Tag, this is the tent')]), 10_000);
  s.timers.advance(1000);
  const picture = s.processInbound(event([photo('m2')]), 11_000);
  s.timers.advance(2000);
  await Promise.all([caption, picture]);
  assert.equal(s.handled.length, 2);
  assert.deepEqual(s.handled[1].media.map((m) => m.id), ['m2']);
  assert.equal(s.delivered.length, 2);
});

test('a photo that nobody called is dropped when the wait ends: nothing recorded, pinged or handled, one ignore line', async () => {
  const s = setup();
  const done = s.processInbound(event([photo('m1')]), 0);
  assert.equal(s.logs.length, 0, 'nothing is said about a photo that may still get its call');
  assert.equal(s.recorded.length, 0);
  assert.equal(s.pinged.length, 0);
  s.timers.advance(2000);
  await done;
  assert.deepEqual(s.logs, [IGNORED]);
  assert.equal(s.handled.length, 0);
  assert.equal(s.recorded.length, 0);
  assert.equal(s.pinged.length, 0);
  assert.equal(s.delivered.length, 0);
  assert.equal(s.timers.pending, 0);
});

test('words that do not call the bot are never merged into a batch that did, and are dropped', async () => {
  const s = setup();
  const first = s.processInbound(event([text('Tag, where is the tent?')]), 0);
  s.timers.advance(500);
  await s.processInbound(event([text('lol my brother lost his tent too')]), 500);
  s.timers.advance(2000);
  await first;
  assert.equal(s.handled.length, 1);
  assert.equal(s.handled[0].text, 'Tag, where is the tent?', 'the other words are not part of it');
  assert.equal(s.logs.filter((l) => l === IGNORED).length, 1);
  assert.equal(s.recorded.filter((t) => t.direction === 'in').length, 1);
});

test('somebody else\'s words next to a called message are their own business: buffers are per sender', async () => {
  const s = setup();
  const first = s.processInbound(event([text('Tag, where is the tent?')], { sender: MEMBER }), 0);
  const second = s.processInbound(event([text('Tag, where are the keys?')], { sender: OWNER }), 100);
  s.timers.advance(2000);
  await Promise.all([first, second]);
  assert.equal(s.handled.length, 2);
  assert.deepEqual(s.handled.map((m) => m.sender).sort(), [MEMBER, OWNER].sort());
});

test('voice in a group is never read: the audio part is dropped, a voice note alone is ignored, and the prefetch never starts', async () => {
  const s = setup();
  await s.processInbound(event([voiceNote()]), 0);
  s.timers.advance(2000);
  assert.deepEqual(s.logs, [IGNORED]);
  assert.equal(s.prefetched.length, 0);

  // a call with a voice note next to it: the words are handled, the audio is not in the message
  const done = s.processInbound(event([text('Tag, hi'), voiceNote()]), 5000);
  s.timers.advance(2000);
  await done;
  assert.equal(s.handled.length, 1);
  assert.deepEqual(s.handled[0].media, []);
  assert.equal(s.prefetched.length, 0);
});

test('after the bot asked somebody something, that person\'s next message in that group is handled once, then it is ignored again', async () => {
  const s = setup();
  expectAnswer(GROUP, MEMBER, s.timers.now);
  const answer = s.processInbound(event([text('the laptop one')]), 0);
  s.timers.advance(2000);
  await answer;
  assert.equal(s.handled.length, 1, 'the answer');
  assert.equal(s.handled[0].text, 'the laptop one');

  await s.processInbound(event([text('and then we went to lunch')]), 3000);
  assert.equal(s.handled.length, 1, 'only that one message');
  assert.equal(s.logs.filter((l) => l === IGNORED).length, 1);

  // somebody else, or another group, or too late: nothing
  expectAnswer(GROUP, MEMBER, s.timers.now);
  await s.processInbound(event([text('the laptop one')], { sender: OWNER }), 3000);
  await s.processInbound(event([text('the laptop one')], { chat: 'other_group' }), 3000);
  assert.equal(s.handled.length, 1);
  s.timers.advance(ANSWER_WINDOW_MS + 1);
  await s.processInbound(event([text('the laptop one')]), s.timers.now);
  assert.equal(s.handled.length, 1, 'two minutes are over');
});

test('the answer of a person may be a photo with words: still one called message', async () => {
  const s = setup();
  expectAnswer(GROUP, MEMBER, s.timers.now);
  const first = s.processInbound(event([text('this one')]), 0);
  s.timers.advance(500);
  const second = s.processInbound(event([photo('m1')]), 500);
  s.timers.advance(2000);
  await Promise.all([first, second]);
  assert.equal(s.handled.length, 1);
  assert.deepEqual(s.handled[0].media.map((m) => m.id), ['m1']);
});

test('a private chat is not changed by any of this: it is logged, recorded and handled as before', async () => {
  const s = setup();
  const done = s.processInbound(event([text('where is the charger?')], { chat: 'chat_1', sender: OWNER, group: false }), 0);
  s.timers.advance(2000);
  await done;
  assert.equal(s.privateHandled.length, 1);
  assert.equal(s.handled.length, 0);
  assert.equal(s.logs.filter((l) => l === IGNORED).length, 0);
  assert.equal(s.recorded.length, 2);
  assert.equal(s.delivered[0].options, undefined, 'a private answer is not a reply to anything');
});

test('with no waiting (COALESCE_MS=0) a call is handled at once and anything else is still ignored', async () => {
  const s = setup({ coalesceMs: 0 });
  await s.processInbound(event([text('what time is dinner')]), 0);
  assert.equal(s.handled.length, 0);
  assert.deepEqual(s.logs, [IGNORED]);
  await s.processInbound(event([photo('m1')]), 0);
  assert.equal(s.logs.filter((l) => l === IGNORED).length, 2, 'a photo alone has no caption to wait for');
  await s.processInbound(event([text('Tag, hi')]), 0);
  assert.equal(s.handled.length, 1);
});

// ---- the real handler, the real database ----

/** A processor with the real group handler on top of an in-memory database; every turn goes to its `turns` table. */
async function realSetup() {
  const w = await makeWorld();
  await w.send(OWNER, 'START');
  await joinWithApproval(w, OWNER, MEMBER);
  const s = (() => {
    const timers = fakeTimers();
    const logs = [];
    const delivered = [];
    const processInbound = createInboundProcessor({
      agentDeps: w.deps,
      deliver: async (chatId, parts, options) => {
        delivered.push({ chatId, parts, options });
        return { mediaSent: 0, textOnlyFallback: false };
      },
      record: (turn) => insertTurn(w.db, turn),
      isMirrorSender: () => false,
      ping: () => {},
      log: (line) => logs.push(line),
      now: () => timers.now,
      coalesceMs: 2000,
      coalesceMaxMs: 5000,
      setTimer: timers.setTimer,
      clearTimer: timers.clearTimer,
    });
    return { processInbound, timers, logs, delivered };
  })();
  const turns = () => w.db.prepare('SELECT * FROM turns').all();
  return { w, s, turns };
}

test('end to end: chatter in a group leaves no turn, the owner\'s call links the group and is answered, later chatter is still nothing', async () => {
  const { w, s, turns } = await realSetup();
  const before = turns().length;
  await s.processInbound(event([text('anyone seen my sunglasses?')], { sender: OWNER }), 0);
  await s.processInbound(event([text('no idea, ask Tag')]), 0);
  assert.equal(turns().length, before, 'nothing of it is stored');
  assert.equal(groupHome(w.db, GROUP), null);
  assert.deepEqual(s.logs, [IGNORED, IGNORED]);

  w.brain.next = decision({ reply: 'The sunglasses are on the hall shelf.' });
  const done = s.processInbound(event([text('Tag, where are my sunglasses?')], { sender: OWNER }), 0);
  s.timers.advance(2000);
  await done;
  assert.ok(groupHome(w.db, GROUP));
  assert.equal(s.delivered.length, 1);
  assert.equal(s.delivered[0].chatId, GROUP);
  assert.ok(s.delivered[0].options.replyTo);
  assert.ok(s.delivered[0].parts[0].value.startsWith('The sunglasses are on the hall shelf.'));
  assert.ok(s.delivered[0].parts[0].value.includes(COPY.groupLinked.en));
  assert.equal(turns().length, before + 2, 'the called message and its answer, nothing else');

  await s.processInbound(event([text('thanks, found them!')], { sender: OWNER }), 5000);
  await s.processInbound(event([text('dinner is ready')], { sender: MEMBER }), 5000);
  assert.equal(turns().length, before + 2);
  assert.equal(s.delivered.length, 1);
  assert.equal(w.brain.calls.length, 1, 'the model was asked once');
  await w.cleanup();
});

test('end to end: a question of the bot gets its answer without the name, from the person asked and nobody else', async () => {
  const { w, s } = await realSetup();
  w.brain.next = decision({ reply: 'ok' });
  const link = s.processInbound(event([text('Tag, hi')], { sender: OWNER }), 0);
  s.timers.advance(2000);
  await link;
  w.brain.next = decision({ reply: 'Which one, the phone charger or the laptop one?' });
  const ask = s.processInbound(event([text('Tag, where is the charger?')], { sender: MEMBER }), 10_000);
  s.timers.advance(2000);
  await ask;
  assert.equal(w.brain.calls.length, 1);

  w.brain.next = decision({ reply: 'The laptop one is in the bag.' });
  await s.processInbound(event([text('the laptop one')], { sender: OWNER }), 12_000); // somebody else: ignored
  assert.equal(w.brain.calls.length, 1);
  const answer = s.processInbound(event([text('the laptop one')], { sender: MEMBER }), 12_000);
  s.timers.advance(2000);
  await answer;
  assert.equal(w.brain.calls.length, 2);
  assert.deepEqual(w.brain.calls[1].pending?.payload?.said, 'where is the charger?');
  assert.equal(s.delivered.at(-1).parts[0].value, 'The laptop one is in the bag.');
  await w.cleanup();
});
