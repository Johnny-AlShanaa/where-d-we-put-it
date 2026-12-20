// When handling a message throws (the agent, the voice step or the database), the person must not be left with nothing and the
// message must not be lost as a "repeat": the log gets the kind of the error only, the event id is forgotten so a second
// delivery of the event is handled again, and one short line asks the person to send it again. Only for a failure BEFORE
// any reply was sent. Everything is a fake: no network, no real waiting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInboundProcessor } from '../src/inbound.js';
import { GUARD_COPY } from '../src/guard-copy.js';
import { createHomeFor } from '../src/core/homes.js';
import { senderHasher, senderKey } from '../src/core/invites.js';
import { openDb } from '../src/store.js';

const PHONE = '+14155550177';
const GROUP = 'group_chat_fail';
const SECRET = 'my safe code is 4417 and the spare key is under the green pot';

let counter = 0;
function event(parts, { chat = 'chat_fail', sender = PHONE, group = false } = {}) {
  counter++;
  return {
    event_type: 'message.received',
    event_id: `evt_fail_${counter}`,
    data: { id: `msg_fail_${counter}`, chat: { id: chat, is_group: group }, sender_handle: { handle: sender, service: 'iMessage' }, parts },
  };
}
const text = (value) => ({ type: 'text', value });
const mention = (value) => ({ type: 'text', value, mentions: [{ is_me: true, start: 0, end: 3 }] });

const boom = () => Object.assign(new Error(`could not handle: ${SECRET} from ${PHONE}`), { code: 'ERR_BOOM' });

function setup({ handle, deliver, record, forgetEvent, handleGroupMessage, voice, agentDeps = { fake: true }, coalesceMs = 0, timers } = {}) {
  const logs = [];
  const delivered = [];
  const forgotten = [];
  const handled = [];
  const processInbound = createInboundProcessor({
    agentDeps,
    handle:
      handle ??
      (async (msg) => {
        handled.push(msg);
        throw boom();
      }),
    handleGroupMessage:
      handleGroupMessage ??
      (async (msg) => {
        handled.push(msg);
        throw boom();
      }),
    deliver:
      deliver ??
      (async (chatId, parts) => {
        delivered.push({ chatId, parts });
        return { mediaSent: 0, textOnlyFallback: false };
      }),
    record: record ?? (() => {}),
    forgetEvent: forgetEvent ?? ((id) => forgotten.push(id)),
    voice,
    ping: () => {},
    log: (line) => logs.push(line),
    isMirrorSender: () => false,
    coalesceMs,
    coalesceMaxMs: coalesceMs === 0 ? 0 : 5000,
    ...(timers ? { setTimer: timers.setTimer, clearTimer: timers.clearTimer } : {}),
  });
  return { processInbound, logs, delivered, forgotten, handled };
}

const sentText = (d) => d.parts.map((p) => p.value).join('');

test('a failure while handling: the event id is forgotten, one apology is sent, and the failure still reaches the caller', async () => {
  const s = setup();
  const e = event([text('where is the drill')]);
  await assert.rejects(() => s.processInbound(e), /could not handle/);
  assert.deepEqual(s.forgotten, [e.event_id], 'a second delivery of this event is handled again');
  assert.equal(s.delivered.length, 1, 'one apology');
  assert.equal(s.delivered[0].chatId, 'chat_fail');
  assert.equal(sentText(s.delivered[0]), GUARD_COPY.wentWrong.en);
  assert.equal(sentText(s.delivered[0]), 'Something went wrong on my side, please send that again.');
});

test('the log has the kind of the error only: no message text, no phone number, no secret from the error', async () => {
  const s = setup();
  await assert.rejects(() => s.processInbound(event([text(SECRET)])));
  const failed = s.logs.filter((l) => l.includes('failed'));
  assert.equal(failed.length, 1);
  assert.match(failed[0], /^\[inbound\] who=u_[0-9a-f]{10} failed before a reply: Error ERR_BOOM$/);
  const all = s.logs.join('\n');
  for (const secret of ['4417', 'green pot', '415555', 'could not handle']) assert.ok(!all.includes(secret), `the log does not show "${secret}"`);

  const weird = setup({ handle: async () => { throw Object.assign(new Error('x'), { name: 'Weird Name <b>', code: 'with spaces and 4417' }); } });
  await assert.rejects(() => weird.processInbound(event([text('hello')])));
  assert.ok(weird.logs.some((l) => l.endsWith('failed before a reply: other other')), 'an odd name or code is shown as "other"');

  const http = setup({ handle: async () => { throw Object.assign(new Error('overloaded'), { status: 529 }); } });
  await assert.rejects(() => http.processInbound(event([text('hello')])));
  assert.ok(http.logs.some((l) => l.endsWith('failed before a reply: HTTP 529')));
});

test('the apology is in the language of the message', async () => {
  const cases = [
    ['Wo ist der Bohrer und wo ist die Leiter?', 'de'],
    ['Où est la perceuse et où est l échelle ?', 'fr'],
    ['¿Dónde está el taladro y dónde está la escalera?', 'es'],
    [String.fromCodePoint(0x0623, 0x064a, 0x0646, 0x0020, 0x0627, 0x0644, 0x0645, 0x062b, 0x0642, 0x0628), 'ar'],
    ['where is the drill', 'en'],
  ];
  for (const [question, lang] of cases) {
    const s = setup();
    await assert.rejects(() => s.processInbound(event([text(question)])));
    assert.equal(sentText(s.delivered[0]), GUARD_COPY.wentWrong[lang], lang);
  }
  assert.notEqual(GUARD_COPY.wentWrong.de, GUARD_COPY.wentWrong.en);
});

test('a message with no words in it: the language of the person, else English', async () => {
  const db = openDb(':memory:');
  const hash = senderHasher(db);
  const made = createHomeFor(db, { senderHash: hash(senderKey(PHONE)), chatId: 'chat_fail', now: Date.UTC(2026, 11, 14) });
  db.prepare('UPDATE members SET preferred_lang = ? WHERE id = ?').run('fr', made.member.id);

  const known = setup({ agentDeps: { db } });
  await assert.rejects(() => known.processInbound(event([text('1234')])));
  assert.equal(sentText(known.delivered[0]), GUARD_COPY.wentWrong.fr, 'the language their home was set to');

  const stranger = setup({ agentDeps: { db } });
  await assert.rejects(() => stranger.processInbound(event([text('1234')], { sender: '+14155550999', chat: 'chat_other' })));
  assert.equal(sentText(stranger.delivered[0]), GUARD_COPY.wentWrong.en);

  const noDb = setup();
  await assert.rejects(() => noDb.processInbound(event([text('1234')])));
  assert.equal(sentText(noDb.delivered[0]), GUARD_COPY.wentWrong.en, 'a broken database does not stop the apology');
});

test('a failed apology is swallowed: the original failure is what the caller sees, and the event is still forgotten', async () => {
  const sends = [];
  const s = setup({ deliver: async (chatId, parts) => { sends.push(chatId); throw new Error('Linq is down'); } });
  const e = event([text('where is the drill')]);
  await assert.rejects(() => s.processInbound(e), /could not handle/);
  assert.equal(sends.length, 1, 'tried once');
  assert.deepEqual(s.forgotten, [e.event_id]);
});

test('a store that cannot forget does not stop the apology', async () => {
  const s = setup({ forgetEvent: () => { throw new Error('database is locked'); } });
  await assert.rejects(() => s.processInbound(event([text('where is the drill')])), /could not handle/);
  assert.equal(s.delivered.length, 1);
});

test('a message that was handled is not forgotten and gets no apology; silence is not a failure', async () => {
  const ok = setup({ handle: async () => ({ parts: [{ type: 'text', value: 'Noted.' }], summary: 'Noted.' }) });
  await ok.processInbound(event([text('the drill is in the garage')]));
  assert.deepEqual(ok.forgotten, []);
  assert.equal(ok.delivered.length, 1);
  assert.equal(sentText(ok.delivered[0]), 'Noted.');

  const quiet = setup({ handle: async () => null });
  await quiet.processInbound(event([text('thanks')]));
  assert.deepEqual(quiet.forgotten, []);
  assert.equal(quiet.delivered.length, 0);
});

test('a failure of the reply itself (the send) does not forget the event and sends no apology: the answer may have arrived', async () => {
  const sends = [];
  const s = setup({
    handle: async () => ({ parts: [{ type: 'text', value: 'The drill is in the garage.' }], summary: 'The drill is in the garage.' }),
    deliver: async (chatId, parts) => { sends.push(parts); throw new Error('timeout after the message went out'); },
  });
  await assert.rejects(() => s.processInbound(event([text('where is the drill')])), /timeout/);
  assert.deepEqual(s.forgotten, []);
  assert.equal(sends.length, 1, 'no second message');
});

test('the database failing while the turn is written is a failure before any reply too', async () => {
  const s = setup({ record: () => { throw Object.assign(new Error('disk full'), { code: 'ERR_SQLITE_ERROR' }); } });
  const e = event([text('where is the drill')]);
  await assert.rejects(() => s.processInbound(e), /disk full/);
  assert.deepEqual(s.forgotten, [e.event_id]);
  assert.equal(s.handled.length, 0, 'the agent was never reached');
  assert.equal(s.delivered.length, 1);
  assert.equal(sentText(s.delivered[0]), GUARD_COPY.wentWrong.en);
  assert.ok(s.logs.some((l) => /failed before a reply: Error ERR_SQLITE_ERROR$/.test(l)));
  assert.ok(!s.logs.join('\n').includes('disk full'));
});

test('a failing voice step is a failure before any reply too', async () => {
  const s = setup({ voice: { prefetch: () => {}, handle: async () => { throw new Error('transcription failed'); } } });
  const e = event([text('hello there')]);
  await assert.rejects(() => s.processInbound(e), /transcription failed/);
  assert.deepEqual(s.forgotten, [e.event_id]);
  assert.equal(s.delivered.length, 1);
});

test('several messages merged into one turn: every event of the batch is forgotten, the person is asked once', async () => {
  let t = 0;
  let nextId = 1;
  const pending = new Map();
  const timers = {
    setTimer(fn, ms) {
      const id = nextId++;
      pending.set(id, { at: t + ms, fn });
      return id;
    },
    clearTimer: (id) => pending.delete(id),
  };
  const advance = (ms) => {
    t += ms;
    for (const [id, timer] of [...pending]) {
      if (timer.at <= t) {
        pending.delete(id);
        timer.fn();
      }
    }
  };
  const s = setup({ coalesceMs: 2000, timers });
  const first = event([text('the drill')]);
  const second = event([text('is in the garage')]);
  const a = s.processInbound(first, 0);
  const b = s.processInbound(second, 500);
  advance(3000);
  await assert.rejects(() => a, /could not handle/);
  await b; // the others of a batch just end
  assert.deepEqual(s.forgotten, [first.event_id, second.event_id]);
  assert.equal(s.delivered.length, 1, 'one apology for the one turn');
  assert.equal(s.handled.length, 1);
});

test('a group message that is not for the bot stays silent: nothing is forgotten, nothing is sent', async () => {
  const s = setup();
  await s.processInbound(event([text('who is picking up the kids?')], { chat: GROUP, group: true }));
  assert.equal(s.handled.length, 0);
  assert.deepEqual(s.forgotten, []);
  assert.equal(s.delivered.length, 0);
  assert.ok(!s.logs.some((l) => l.includes('failed')));
});

test('a group message that calls the bot and fails gets the apology in the group', async () => {
  const s = setup();
  const e = event([mention('bot where is the drill')], { chat: GROUP, group: true });
  await assert.rejects(() => s.processInbound(e), /could not handle/);
  assert.deepEqual(s.forgotten, [e.event_id]);
  assert.equal(s.delivered.length, 1);
  assert.equal(s.delivered[0].chatId, GROUP);
  assert.equal(sentText(s.delivered[0]), GUARD_COPY.wentWrong.en);
});

// ---- the event store ----

test('forgetEvent: an event id seen once is a repeat, until it is forgotten', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-forget-'));
  try {
    const storePath = new URL('../src/store.js', import.meta.url).href;
    const code = `
      const { firstTimeEvent, forgetEvent } = await import(${JSON.stringify(storePath)});
      const out = [];
      out.push(firstTimeEvent('evt_a'));   // first delivery
      out.push(firstTimeEvent('evt_a'));   // a repeat
      forgetEvent('evt_a');                // handling failed before any reply
      out.push(firstTimeEvent('evt_a'));   // the second delivery is handled again
      out.push(firstTimeEvent('evt_b'));   // another event is not touched by it
      forgetEvent('evt_never_seen');       // nothing to forget: no error
      forgetEvent(undefined);
      out.push(firstTimeEvent('evt_b'));
      console.log(JSON.stringify(out));
    `;
    const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], {
      env: { ...process.env, DATA_DIR: dir },
      encoding: 'utf8',
      cwd: path.dirname(fileURLToPath(import.meta.url)),
    });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(run.stdout.trim().split('\n').pop()), [true, false, true, true, false]);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
