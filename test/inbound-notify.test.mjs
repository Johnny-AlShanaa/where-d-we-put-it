// Messages for other chats (reply.notify): sent after the main reply, in order per chat, safe log lines,
// and a failed one never loses the main reply. Everything is a fake: no network, no database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createInboundProcessor } from '../src/inbound.js';

const PIN = '4821';

function event({ chat, sender, value = 'JOIN MAPLE-42' }) {
  return {
    event_type: 'message.received',
    event_id: `evt_${chat}_${sender}`,
    data: { chat: { id: chat, is_group: false }, sender_handle: { handle: sender, service: 'iMessage' }, parts: [{ type: 'text', value }] },
  };
}

const note = (chatId) => ({
  chatId,
  parts: [{ type: 'text', value: `Someone (***02) wants to join your home. Code: ${PIN}` }],
  summary: 'Someone (***02) wants to join your home. Code: ****',
});

function setup({ handle, deliver } = {}) {
  const logs = [];
  const recorded = [];
  const delivered = [];
  const processInbound = createInboundProcessor({
    agentDeps: {},
    handle: handle ?? (async () => ({ parts: [{ type: 'text', value: 'I asked the owner.' }], summary: 'I asked the owner.', notify: [note('chat_owner')] })),
    deliver:
      deliver ??
      (async (chatId, parts) => {
        delivered.push({ chatId, parts });
        return { mediaSent: 0, textOnlyFallback: false };
      }),
    record: (turn) => recorded.push(turn),
    ping: () => {},
    log: (line) => logs.push(line),
    coalesceMs: 0,
  });
  return { processInbound, logs, recorded, delivered };
}

test('the main reply goes first, then the notification to the other chat, with safe log lines', async () => {
  const s = setup();
  await s.processInbound(event({ chat: 'chat_req', sender: '+14155550123' }), 1000);
  assert.deepEqual(s.delivered.map((d) => d.chatId), ['chat_req', 'chat_owner']);
  assert.match(s.delivered[1].parts[0].value, new RegExp(PIN), 'the owner really gets the code');

  assert.equal(s.logs.length, 3, 'in, out, and one line for the notification');
  assert.match(s.logs[0], /^\[turn\] who=u_[0-9a-f]{10} dir=in /);
  assert.match(s.logs[1], /^\[turn\] who=u_[0-9a-f]{10} dir=out len=18 media=0 ms=\d+$/);
  assert.match(s.logs[2], /^\[turn\] who=u_[0-9a-f]{10} dir=out len=\d+ media=0 ms=\d+$/);
  const all = s.logs.join('\n');
  for (const leak of [PIN, 'wants to join', '4155550123', 'chat_owner', 'chat_req']) assert.ok(!all.includes(leak), `the log must not contain "${leak}"`);
});

test('a notification is never written to the public turns mirror (it can hold a code)', async () => {
  const s = setup();
  await s.processInbound(event({ chat: 'chat_req', sender: '+14155550123' }), 1000);
  assert.equal(s.recorded.length, 2, 'only the incoming message and the main reply');
  assert.ok(!JSON.stringify(s.recorded).includes(PIN));
  assert.ok(!JSON.stringify(s.recorded).includes('wants to join'));
});

test('a failed notification is logged by status only and the requester reply is not lost', async () => {
  const delivered = [];
  const s = setup({
    deliver: async (chatId, parts) => {
      if (chatId === 'chat_owner') throw Object.assign(new Error(`Linq POST -> 500: ${PIN} ${parts[0].value}`), { status: 500 });
      delivered.push(chatId);
      return { mediaSent: 0, textOnlyFallback: false };
    },
  });
  await s.processInbound(event({ chat: 'chat_req', sender: '+14155550123' }), 1000); // does not reject
  assert.deepEqual(delivered, ['chat_req'], 'the main reply was sent');
  assert.equal(s.recorded.length, 2);
  const failure = s.logs.find((l) => l.startsWith('[notify]'));
  assert.match(failure, /^\[notify\] who=u_[0-9a-f]{10} failed: HTTP 500$/);
  assert.ok(!s.logs.join('\n').includes(PIN));
});

test('if the main reply cannot be sent the owner is still told, and the failure is reported once', async () => {
  const delivered = [];
  const s = setup({
    deliver: async (chatId) => {
      if (chatId === 'chat_req') throw Object.assign(new Error('boom'), { status: 502 });
      delivered.push(chatId);
      return { mediaSent: 0, textOnlyFallback: false };
    },
  });
  await assert.rejects(s.processInbound(event({ chat: 'chat_req', sender: '+14155550123' }), 1000), /boom/);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(delivered, ['chat_owner']);
});

test('a notification waits for the turn that is still running in the target chat (replies keep their order)', async () => {
  const order = [];
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const s = setup({
    handle: async (msg) => {
      if (msg.chatId === 'chat_owner') {
        await gate; // the owner's own turn is slow
        return { parts: [{ type: 'text', value: 'owner reply' }], summary: 'owner reply' };
      }
      return { parts: [{ type: 'text', value: 'asked' }], summary: 'asked', notify: [note('chat_owner')] };
    },
    deliver: async (chatId, parts) => {
      order.push(`${chatId}:${parts[0].value.startsWith('Someone') ? 'notice' : parts[0].value}`);
      return { mediaSent: 0, textOnlyFallback: false };
    },
  });
  const ownerTurn = s.processInbound(event({ chat: 'chat_owner', sender: '+14155550001', value: 'where is the drill?' }), 1000);
  await new Promise((r) => setTimeout(r, 10));
  const requesterTurn = s.processInbound(event({ chat: 'chat_req', sender: '+14155550002' }), 1000);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(order, ['chat_req:asked'], 'the notice is held back while the owner chat is busy');
  release();
  await Promise.all([ownerTurn, requesterTurn]);
  assert.deepEqual(order, ['chat_req:asked', 'chat_owner:owner reply', 'chat_owner:notice']);
});

test('two chats that notify each other at the same time do not wait for each other forever', async () => {
  const delivered = [];
  const s = setup({
    handle: async (msg) => ({
      parts: [{ type: 'text', value: `reply to ${msg.chatId}` }],
      summary: 'reply',
      notify: [note(msg.chatId === 'chat_a' ? 'chat_b' : 'chat_a')],
    }),
    deliver: async (chatId) => {
      await new Promise((r) => setTimeout(r, 5));
      delivered.push(chatId);
      return { mediaSent: 0, textOnlyFallback: false };
    },
  });
  await Promise.race([
    Promise.all([
      s.processInbound(event({ chat: 'chat_a', sender: '+14155550001' }), 1000),
      s.processInbound(event({ chat: 'chat_b', sender: '+14155550002' }), 1000),
    ]),
    new Promise((_, reject) => setTimeout(() => reject(new Error('deadlock')), 2000)),
  ]);
  assert.equal(delivered.length, 4);
});

test('a reply without notify, or with an empty or broken list, behaves as before', async () => {
  for (const notify of [undefined, [], null, [{ chatId: '', parts: [] }], [{ chatId: 'x' }]]) {
    const s = setup({ handle: async () => ({ parts: [{ type: 'text', value: 'ok' }], summary: 'ok', notify }) });
    await s.processInbound(event({ chat: 'chat_req', sender: '+14155550123' }), 1000);
    assert.deepEqual(s.delivered.map((d) => d.chatId), ['chat_req']);
    assert.equal(s.logs.length, 2);
  }
});
