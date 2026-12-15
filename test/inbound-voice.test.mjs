// The voice step inside the inbound processor (src/inbound.js, option `voice`): the work starts when the audio part
// arrives (during the quiet time), the batch is handled with the transcript, a slow transcription of one chat never holds
// up another chat, and a voice message that cannot be understood still gets its one line. Fakes only: a fake clock for the
// timers, a fake transcriber, a fake agent, a fake send. No network, no model.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createInboundProcessor } from '../src/inbound.js';
import { openDb } from '../src/store.js';
import { createVoice, VOICE_COPY } from '../src/voice.js';
import { deferred } from './luxor-fake.mjs';
import { m4aBytes } from './voice-fake.mjs';

const PHONE_A = '+14155550101';
const PHONE_B = '+14155550102';

let counter = 0;
function event(parts, { chat = 'chat_1', sender = PHONE_A, group = false } = {}) {
  counter++;
  return { event_type: 'message.received', event_id: `evt_${counter}`, data: { chat: { id: chat, is_group: group }, sender_handle: { handle: sender, service: 'iMessage' }, parts } };
}
const text = (value) => ({ type: 'text', value });
const photo = (id = 'm1') => ({ type: 'media', id, url: `https://cdn.example/${id}.jpg`, mime_type: 'image/jpeg', size_bytes: 10, filename: `${id}.jpg` });
const audio = (id = 'v1') => ({ type: 'media', id, url: `https://cdn.linqapp.com/${id}.m4a`, mime_type: 'audio/x-m4a', size_bytes: 64, filename: `${id}.m4a` });

function fakeTimers() {
  let t = 0;
  let nextId = 1;
  const pending = new Map();
  return {
    get now() {
      return t;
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
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A processor with the real voice step, a fake transcriber (`transcribe(job, n)` decides what it does) and a fake agent. */
function setup({ transcribe, configured = true, withVoice = true } = {}) {
  const timers = fakeTimers();
  const logs = [];
  const handled = [];
  const delivered = [];
  const jobs = [];
  const transcriber = {
    configured: () => configured,
    async transcribe(job) {
      jobs.push({ at: timers.now });
      return transcribe ? transcribe(job, jobs.length) : { text: 'the scissors are in the kitchen drawer', audioSeconds: 3, proof: { readyMs: 400, runMs: 2000 } };
    },
  };
  const voice = withVoice ? createVoice({ transcriber, db: openDb(':memory:'), env: {}, download: async () => m4aBytes(), now: () => timers.now, log: (l) => logs.push(l) }) : null;
  const processInbound = createInboundProcessor({
    agentDeps: { fake: true },
    handle: async (msg) => {
      handled.push(msg);
      return { parts: [{ type: 'text', value: `reply to: ${msg.text}` }], summary: 'reply' };
    },
    voice,
    deliver: async (chatId, parts) => {
      delivered.push({ chatId, parts, at: timers.now });
      return { mediaSent: 0, textOnlyFallback: false };
    },
    record: () => {},
    ping: () => {},
    log: (line) => logs.push(line),
    now: () => timers.now,
    coalesceMs: 2000,
    coalesceMaxMs: 5000,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });
  return { processInbound, timers, logs, handled, delivered, jobs };
}

test('the transcription starts when the audio arrives, not after the quiet time; the agent is called once, with the words and no audio', async () => {
  const s = setup();
  const done = s.processInbound(event([audio()]), 0);
  await tick();
  assert.equal(s.jobs.length, 1, 'started during the 2 s wait');
  assert.equal(s.handled.length, 0, 'the batch itself still waits for more parts');
  s.timers.advance(2000);
  await done;
  assert.equal(s.jobs.length, 1, 'the batch used the job that was already running');
  assert.equal(s.handled.length, 1);
  assert.equal(s.handled[0].text, 'the scissors are in the kitchen drawer');
  assert.deepEqual(s.handled[0].media, []);
  assert.equal(s.delivered[0].parts[0].value, 'reply to: the scissors are in the kitchen drawer');
});

test('a voice message and its photo arrive as two events: one batch, the photo kept, the words as text', async () => {
  const s = setup();
  const first = s.processInbound(event([photo('m1')]), 0);
  s.timers.advance(1000);
  const second = s.processInbound(event([audio('v1')]), 1000);
  s.timers.advance(2000);
  await Promise.all([first, second]);
  assert.equal(s.handled.length, 1);
  assert.equal(s.handled[0].text, 'the scissors are in the kitchen drawer');
  assert.deepEqual(s.handled[0].media.map((m) => m.id), ['m1']);
  assert.equal(s.jobs.length, 1);
});

test('without the voice step an audio part goes to the agent as it was (and is ignored there), nothing is started', async () => {
  const s = setup({ withVoice: false });
  const done = s.processInbound(event([audio()]), 0);
  s.timers.advance(2000);
  await done;
  assert.equal(s.jobs.length, 0);
  assert.equal(s.handled[0].media.length, 1);
});

test('a voice message that cannot be understood: the agent is not called, the person gets the one line', async () => {
  const s = setup({ configured: false });
  const done = s.processInbound(event([audio()]), 0);
  s.timers.advance(2000);
  await done;
  assert.equal(s.handled.length, 0);
  assert.equal(s.delivered.length, 1);
  assert.equal(s.delivered[0].parts.length, 1);
  assert.equal(s.delivered[0].parts[0].value, VOICE_COPY.unavailable.en);
  // the usual two log lines (in, out) and the voice line; no text, no number
  const all = s.logs.join('\n');
  assert.match(all, /\[turn\] who=u_[0-9a-f]{10} dir=in len=0 media=1/);
  assert.match(all, /\[turn\] who=u_[0-9a-f]{10} dir=out len=\d+ media=0 ms=\d+/);
  assert.match(all, /\[voice\] who=u_[0-9a-f]{10} skipped reason=off/);
  assert.ok(!all.includes('4155550101') && !all.includes('scissors'));
});

test('the answer time counts the transcription: the out line shows the milliseconds from the arrival', async () => {
  const gate = deferred();
  const s = setup({ transcribe: async () => gate.promise.then(() => ({ text: 'keys in the bowl', audioSeconds: 2, proof: {} })) });
  const done = s.processInbound(event([audio()]), 0);
  s.timers.advance(2000);
  await tick();
  assert.equal(s.handled.length, 0, 'still transcribing');
  s.timers.advance(3500); // the sandbox took 5.5 s in all
  gate.resolve();
  await done;
  assert.match(s.logs.join('\n'), /dir=out .* ms=5500/);
});

test('a slow transcription in one chat does not hold up another chat', async () => {
  const gate = deferred();
  const s = setup({
    transcribe: async (job, n) => (n === 1 ? gate.promise.then(() => ({ text: 'slow words', audioSeconds: 2, proof: {} })) : { text: 'quick words', audioSeconds: 2, proof: {} }),
  });
  const slow = s.processInbound(event([audio('v1')], { chat: 'chat_A', sender: PHONE_A }), 0);
  const typed = s.processInbound(event([text('where is the hammer')], { chat: 'chat_B', sender: PHONE_B }), 0);
  s.timers.advance(2000);
  await typed;
  assert.deepEqual(s.delivered.map((d) => d.chatId), ['chat_B'], 'chat B was answered while chat A is still being transcribed');
  assert.equal(s.handled.length, 1);

  gate.resolve();
  await slow;
  assert.deepEqual(s.delivered.map((d) => d.chatId), ['chat_B', 'chat_A']);
  assert.equal(s.handled[1].text, 'slow words');
});

test('in the same chat replies keep their order: a text sent after a voice message is answered after it', async () => {
  const gate = deferred();
  const s = setup({ transcribe: async () => gate.promise.then(() => ({ text: 'the first, spoken', audioSeconds: 2, proof: {} })) });
  const spoken = s.processInbound(event([audio()]), 0);
  s.timers.advance(2000); // the voice batch is flushed and waits for the words
  const typed = s.processInbound(event([text('the second, typed')]), 2000);
  s.timers.advance(2000);
  await tick();
  assert.equal(s.handled.length, 0, 'the typed one waits behind the voice one');
  gate.resolve();
  await Promise.all([spoken, typed]);
  assert.deepEqual(s.handled.map((m) => m.text), ['the first, spoken', 'the second, typed']);
  assert.deepEqual(s.delivered.map((d) => d.parts[0].value), ['reply to: the first, spoken', 'reply to: the second, typed']);
});

test('a group chat is never transcribed', async () => {
  const s = setup();
  await s.processInbound(event([audio()], { group: true }), 0);
  s.timers.advance(2000);
  assert.equal(s.jobs.length, 0);
  assert.equal(s.handled.length, 0);
});

test('a transcriber that crashes in a way nobody planned still gives the person a line, never silence and never an unhandled error', async () => {
  const s = setup({ transcribe: async () => Promise.reject(new TypeError('surprise')) });
  const done = s.processInbound(event([audio()]), 0);
  s.timers.advance(2000);
  await done;
  assert.equal(s.delivered[0].parts[0].value, VOICE_COPY.unavailable.en);
  assert.equal(s.handled.length, 0);
});
