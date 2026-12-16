// The owner asks the bot to open the family's group chat itself ("group"). The bot asks once (everybody in it sees each
// other's number), and on YES it reads the numbers from Linq, opens the group, links it to the home and names it.
// A fake Linq only: no network, no real numbers. The numbers are fake handles and must never be stored or logged.
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import { COPY } from '../src/agent.js';
import { handleGroup } from '../src/group.js';
import { groupHome } from '../src/core/groups.js';
import { setMemberPreferredLang } from '../src/core/homes.js';
import { getPending } from '../src/core/items.js';
import { decision, joinWithApproval, makeWorld, memberRowByChat } from './helpers.mjs';

const A = '+10000000001'; // the owner
const B = '+10000000002';
const E = '+10000000005';
const BOT = '+19995550000'; // our own number as Linq reports it

/** A fake Linq: a private chat `chat_<last digit>` lists the person and our number; `fail` makes some calls fail. */
function fakeLinq({ fail = {}, created = 'group_new', nameFails = false, noId = false, without = [] } = {}) {
  const linq = {
    calls: { getChat: [], createGroupChat: [], nameGroupChat: [] },
    async getChat(chatId) {
      linq.calls.getChat.push(chatId);
      if (fail[chatId]) throw Object.assign(new Error(`could not read ${fail[chatId].secret ?? ''}`), { status: 503 });
      const person = `+1000000000${chatId.slice(-1)}`;
      return {
        id: chatId,
        is_group: false,
        handles: [
          { handle: person, is_me: false, status: 'active' },
          { handle: BOT, is_me: true, status: 'active' },
          ...without,
        ],
      };
    },
    async createGroupChat(args) {
      linq.calls.createGroupChat.push(args);
      if (fail.create) throw Object.assign(new Error(`rejected ${args.to.join(',')}`), { status: 422 });
      return noId ? { chat: {} } : { chat: { id: created } };
    },
    async nameGroupChat(chatId, options) {
      linq.calls.nameGroupChat.push({ chatId, ...options });
      if (nameFails) throw Object.assign(new Error('nope'), { status: 500 });
    },
  };
  return linq;
}

async function setup({ linq = fakeLinq(), members = [B], lang } = {}) {
  const w = await makeWorld();
  w.deps.linq = linq;
  w.deps.publicUrl = 'https://where.example';
  await w.send(A, 'START');
  if (lang) w.brain.next = decision({ lang, reply: 'ok' });
  for (const m of members) await joinWithApproval(w, A, m);
  let n = 0;
  const say = (chatId, sender, text) =>
    handleGroup({ eventId: `g${++n}`, messageId: `gm_${n}`, chatId, isGroup: true, sender, service: 'iMessage', text, media: [], mentionsMe: false }, w.deps);
  const owner = () => memberRowByChat(w.db, 'chat_1');
  const waiting = () => getPending(w.db, owner().id, w.clock.t);
  const text = (r) => r?.parts?.[0]?.value;
  return { ...w, linq, say, owner, waiting, text };
}

/** The whole database as one string, to look for a number in it. */
function dump(db) {
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((t) => t.name);
  return tables.map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all())).join('\n');
}

for (const word of ['group', 'group chat', 'Family group', 'open a group chat', 'make a group', 'Group chat please']) {
  test(`the owner says "${word}": one question, nothing is opened yet`, async () => {
    const s = await setup();
    const r = await s.send(A, word);
    assert.equal(s.text(r), COPY.groupOpenAsk.en(2));
    assert.match(s.text(r), /see each other's number/);
    assert.match(s.text(r), /YES/);
    assert.equal(s.waiting()?.kind, 'confirm_forget');
    assert.equal(s.waiting().payload.openGroup, true);
    assert.equal(s.brain.calls.length, 0, 'a command, no model');
    assert.deepEqual(s.linq.calls.createGroupChat, []);
    assert.deepEqual(s.linq.calls.getChat, [], 'no number is read before the owner agrees');
    await s.cleanup();
  });
}

test('the words of the other languages are the same command, answered in the language of the owner', async () => {
  const s = await setup();
  for (const [lang, word] of [['de', 'Gruppenchat'], ['es', 'chat de grupo'], ['fr', 'discussion de groupe'], ['ar', 'مجموعة'], ['ar', 'مجموعة محادثة']]) {
    setMemberPreferredLang(s.db, s.owner().id, lang);
    assert.equal(s.text(await s.send(A, word)), COPY.groupOpenAsk[lang](2), word);
  }
  await s.cleanup();
});

test('a sentence that only contains the word is not the command', async () => {
  const s = await setup();
  s.brain.next = decision({ reply: 'It is in the group box in the attic.' });
  const r = await s.send(A, 'where is the group photo?');
  assert.equal(s.text(r), 'It is in the group box in the attic.');
  assert.equal(s.waiting(), null);
  assert.equal(s.brain.calls.length, 1);
  await s.cleanup();
});

test('YES opens it: the numbers come from Linq, the group is linked, named, and the owner is told', async () => {
  const s = await setup();
  await s.send(A, 'group');
  const warn = mock.method(console, 'warn', () => {});
  const log = mock.method(console, 'log', () => {});
  const r = await s.send(A, 'YES');
  const output = [...warn.mock.calls, ...log.mock.calls].map((c) => c.arguments.join(' ')).join('\n');
  mock.restoreAll();

  assert.equal(s.text(r), COPY.groupOpened.en(2));
  assert.deepEqual(s.linq.calls.getChat.sort(), ['chat_1', 'chat_2']);
  assert.equal(s.linq.calls.createGroupChat.length, 1);
  const [call] = s.linq.calls.createGroupChat;
  assert.equal(call.from, BOT, 'from our own number (the handle that is_me)');
  assert.deepEqual([...call.to].sort(), [A, B], 'the two people, never our own number');
  assert.equal(call.text, COPY.groupFirst.en);
  assert.ok(!/https?:|www\./i.test(call.text), 'Linq refuses a link in the first message of a new chat');
  assert.equal(groupHome(s.db, 'group_new').homeId, s.owner().home_id);
  assert.equal(groupHome(s.db, 'group_new').linkedBy, s.owner().id);
  assert.deepEqual(s.linq.calls.nameGroupChat, [{ chatId: 'group_new', name: 'Our home', iconUrl: 'https://where.example/brand/avatar-512.png' }]);
  assert.equal(s.waiting(), null, 'the question is over');

  // numbers are never stored and never logged
  const everything = `${dump(s.db)}\n${output}`;
  for (const number of [A, B, BOT]) assert.ok(!everything.includes(number), 'a number was kept');

  // the group works at once, and the answer is only the answer
  s.brain.next = decision({ reply: 'The charger is in the hall drawer.' });
  assert.equal(s.text(await s.say('group_new', B, 'Tag, where is the charger?')), 'The charger is in the hall drawer.');
  await s.cleanup();
});

test('the name and the questions are in the language of the owner', async () => {
  const s = await setup();
  setMemberPreferredLang(s.db, s.owner().id, 'de');
  await s.send(A, 'Gruppenchat');
  const r = await s.send(A, 'ja');
  assert.equal(s.text(r), COPY.groupOpened.de(2));
  assert.equal(s.linq.calls.nameGroupChat[0].name, 'Unser Zuhause');
  assert.equal(s.linq.calls.createGroupChat[0].text, COPY.groupFirst.de);
  await s.cleanup();
});

test('NO, or any other message, cancels it: nothing is opened and the other message is answered as usual', async () => {
  const s = await setup();
  await s.send(A, 'group');
  assert.equal(s.text(await s.send(A, 'no')), COPY.groupOpenCancelled.en);
  assert.equal(s.waiting(), null);
  assert.deepEqual(s.linq.calls.createGroupChat, []);

  await s.send(A, 'group');
  s.brain.next = decision({ reply: 'It is in the drawer.' });
  assert.equal(s.text(await s.send(A, 'where is the charger?')), 'It is in the drawer.');
  assert.equal(s.waiting(), null);
  assert.equal(await s.send(A, 'yes').then((r) => s.text(r)), 'It is in the drawer.', 'a late YES is just a message');
  assert.deepEqual(s.linq.calls.createGroupChat, []);
  await s.cleanup();
});

test('a YES that comes from somebody else, or from a group, does not open anything', async () => {
  const s = await setup();
  await s.send(A, 'group');
  s.brain.next = decision({ reply: 'ok' });
  await s.send(B, 'yes');
  await s.say('some_group', A, 'Tag, yes');
  assert.deepEqual(s.linq.calls.createGroupChat, []);
  assert.equal(s.waiting()?.payload?.openGroup, true, 'the question is still the owner\'s, in the private chat');
  await s.cleanup();
});

test('the owner alone cannot have a group: one line with the JOIN code, no question', async () => {
  const s = await setup({ members: [] });
  const r = await s.send(A, 'group');
  assert.equal(s.text(r), COPY.groupOpenNeedMore.en(s.db.prepare('SELECT invite_code FROM homes').get().invite_code));
  assert.match(s.text(r), /JOIN [A-Z]+-\d+/);
  assert.equal(s.waiting(), null);
  await s.cleanup();
});

test('somebody who is not the owner is told that the owner can do it, and nothing is asked', async () => {
  const s = await setup();
  const r = await s.send(B, 'group');
  assert.equal(s.text(r), COPY.groupOpenOwnerOnly.en);
  assert.equal(getPending(s.db, memberRowByChat(s.db, 'chat_2').id, s.clock.t), null);
  assert.equal(s.waiting(), null);
  await s.cleanup();
});

test('without Linq functions it says honestly that it cannot, and nothing is asked', async () => {
  for (const linq of [null, undefined, { startTyping: async () => {} }, { getChat: async () => ({}) }]) {
    const s = await setup({ linq });
    s.deps.linq = linq;
    const r = await s.send(A, 'group');
    assert.equal(s.text(r), COPY.groupOpenUnavailable.en);
    assert.equal(s.waiting(), null);
    await s.cleanup();
  }
});

test('a member whose chat cannot be read is left out; the others still get their group', async () => {
  const s = await setup({ members: [B, E], linq: fakeLinq({ fail: { chat_5: { secret: E } } }) });
  assert.equal(s.text(await s.send(A, 'group')), COPY.groupOpenAsk.en(3));
  const warn = mock.method(console, 'warn', () => {});
  const r = await s.send(A, 'yes');
  const output = warn.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
  mock.restoreAll();
  assert.equal(s.text(r), COPY.groupOpened.en(2), 'the honest number: two people are in it');
  assert.deepEqual([...s.linq.calls.createGroupChat[0].to].sort(), [A, B]);
  assert.ok(groupHome(s.db, 'group_new'));
  assert.ok(!output.includes(E), 'the failure message is not printed, only its status');
  assert.match(output, /503/);
  await s.cleanup();
});

test('fewer than two readable people: an honest line, and no group is created or linked', async () => {
  const s = await setup({ linq: fakeLinq({ fail: { chat_2: {} } }) });
  await s.send(A, 'group');
  const warn = mock.method(console, 'warn', () => {});
  const r = await s.send(A, 'yes');
  mock.restoreAll();
  assert.equal(s.text(r), COPY.groupOpenFailed.en);
  assert.deepEqual(s.linq.calls.createGroupChat, []);
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM home_groups').get().n, 0);
  assert.equal(s.waiting(), null, 'asking again starts a new question');
  assert.equal(s.text(await s.send(A, 'group')), COPY.groupOpenAsk.en(2));
  await s.cleanup();
});

test('a chat that does not look like a private chat of one person is not used', async () => {
  // a chat that lists a third person is not "the private chat of B"
  const linq = fakeLinq({ without: [{ handle: '+10000000009', is_me: false, status: 'active' }] });
  const s = await setup({ linq });
  await s.send(A, 'group');
  assert.equal(s.text(await s.send(A, 'yes')), COPY.groupOpenFailed.en);
  assert.deepEqual(linq.calls.createGroupChat, []);
  await s.cleanup();
});

test('Linq refuses to create the group, or answers without a chat id: an honest line and nothing linked', async () => {
  for (const linq of [fakeLinq({ fail: { create: true } }), fakeLinq({ noId: true })]) {
    const s = await setup({ linq });
    await s.send(A, 'group');
    const warn = mock.method(console, 'warn', () => {});
    const r = await s.send(A, 'yes');
    const output = warn.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
    mock.restoreAll();
    assert.equal(s.text(r), COPY.groupOpenFailed.en);
    assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM home_groups').get().n, 0);
    assert.deepEqual(linq.calls.nameGroupChat, []);
    assert.ok(!output.includes(B) && !output.includes(A), 'no number in what was logged');
    await s.cleanup();
  }
});

test('the name cannot be set: the group is still opened and linked, the owner is not told about it', async () => {
  const s = await setup({ linq: fakeLinq({ nameFails: true }) });
  await s.send(A, 'group');
  const warn = mock.method(console, 'warn', () => {});
  const r = await s.send(A, 'yes');
  mock.restoreAll();
  assert.equal(s.text(r), COPY.groupOpened.en(2));
  assert.ok(groupHome(s.db, 'group_new'));
  await s.cleanup();
});

test('without a public address there is no picture, and the group is still named', async () => {
  const s = await setup();
  delete s.deps.publicUrl;
  const before = process.env.PUBLIC_URL;
  delete process.env.PUBLIC_URL;
  await s.send(A, 'group');
  await s.send(A, 'yes');
  if (before !== undefined) process.env.PUBLIC_URL = before;
  assert.equal(s.linq.calls.nameGroupChat[0].name, 'Our home');
  assert.equal(s.linq.calls.nameGroupChat[0].iconUrl, null);
  await s.cleanup();
});

test('Linq gives back a group the home already has: it is linked again, once', async () => {
  const s = await setup();
  await s.say('group_new', A, 'Tag, hi'); // the owner linked it by hand earlier
  assert.ok(groupHome(s.db, 'group_new'));
  await s.send(A, 'group');
  assert.equal(s.text(await s.send(A, 'yes')), COPY.groupOpened.en(2));
  assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM home_groups').get().n, 1);
  await s.cleanup();
});

test('"group" typed inside a group chat is for the private chat: it opens nothing there', async () => {
  const s = await setup();
  await s.say('group_new', A, 'Tag, hi');
  const r = await s.say('group_new', A, 'Tag, group chat');
  assert.equal(s.text(r), COPY.groupPrivate.en);
  assert.equal(s.waiting(), null);
  assert.deepEqual(s.linq.calls.getChat, []);
  await s.cleanup();
});
