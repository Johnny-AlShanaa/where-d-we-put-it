// The bot in the family's group chat: linking a group to a home, who may do what there, what is never done in a group,
// and the questions that must not mix with the private chat. A fake brain and fake media, an in-memory database, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COPY, handleInbound } from '../src/agent.js';
import { handleGroup } from '../src/group.js';
import { deleteHome, getMember, listMembers } from '../src/core/homes.js';
import { expectAnswer, groupHome, groupScope, takeAnswer } from '../src/core/groups.js';
import { forgetAll, getPending } from '../src/core/items.js';
import { decision, homeCodeOfChat, itemRowsNamed, joinWithApproval, makeWorld, memberRowByChat } from './helpers.mjs';

const A = '+10000000001'; // the owner of the home
const B = '+10000000002'; // a member of A's home
const C = '+10000000003'; // the owner of another home
const D = '+10000000004'; // somebody who never texted the bot

let counter = 0;
const newGroup = () => `group_${++counter}`;
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

/** A world with A (owner), B (member) and C (owner of his own home), a Linq fake and one group chat id. */
async function setup({ linq = fakeLinq(), mediaOptions } = {}) {
  const w = await makeWorld(mediaOptions);
  w.deps.linq = linq;
  await w.send(A, 'START');
  await w.send(C, 'START');
  await joinWithApproval(w, A, B);
  const group = newGroup();
  const n = { v: 0 };
  /** One called message in the group chat. */
  const say = (sender, text, extra = {}) =>
    handleGroup({ eventId: `g${++n.v}`, messageId: `gm_${n.v}`, chatId: group, isGroup: true, sender, service: 'iMessage', text, media: [], mentionsMe: false, ...extra }, w.deps);
  const home = (sender) => getMember(w.db, memberRowByChat(w.db, `chat_${sender.slice(-1)}`).id);
  return { ...w, group, say, home, linq };
}

function fakeLinq() {
  const calls = { typing: [], stop: [] };
  return {
    calls,
    startTyping: async (chat) => void calls.typing.push(chat),
    stopTyping: async (chat) => void calls.stop.push(chat),
  };
}

const text = (reply) => reply?.parts?.[0]?.value;

// ---- linking ----

test('the owner calls the bot in an unlinked group: the group becomes the home\'s, the question is answered, one line says what happens now', async () => {
  const w = await setup();
  w.brain.next = decision({ reply: "The charger is in the hall drawer." });
  const r = await w.say(A, 'Tag, where is the charger?');
  assert.equal(groupHome(w.db, w.group).homeId, w.home(A).home_id);
  assert.equal(groupHome(w.db, w.group).linkedBy, w.home(A).id);
  assert.equal(text(r), `The charger is in the hall drawer.\n\n${COPY.groupLinked.en}`);
  assert.ok(text(r).startsWith('The charger'), 'the answer comes first, no hello');
  assert.match(text(r), /everyone in this group can see/i);
  assert.match(text(r), /Tag, leave/);
  assert.equal(w.brain.calls[0].text, 'where is the charger?', 'the model gets the question without the call');

  // the second time it is only the answer
  const again = await w.say(A, 'Tag, where is the charger?');
  assert.equal(text(again), 'The charger is in the hall drawer.');
  await w.cleanup();
});

test('"Tag, hi" from the owner links the group without asking the model, and says how to ask', async () => {
  const w = await setup();
  const r = await w.say(A, 'Tag, hi');
  assert.equal(w.brain.calls.length, 0);
  assert.equal(text(r), `${COPY.groupHelp.en}\n\n${COPY.groupLinked.en}`);
  assert.ok(groupHome(w.db, w.group));
  assert.ok(!/[A-Z]+-\d\d/.test(text(r)), 'no invite code in a group');
  await w.cleanup();
});

test('a member who is not the owner calls the bot in an unlinked group: one line, once an hour per group, nothing is linked', async () => {
  const w = await setup();
  const first = await w.say(B, 'Tag, where is the charger?');
  assert.equal(text(first), COPY.groupNeedOwner.en);
  assert.equal(groupHome(w.db, w.group), null);
  assert.equal(w.brain.calls.length, 0);
  assert.equal(await w.say(B, 'Tag, hello?'), null, 'not twice in an hour');
  assert.equal(await w.say(B, 'Tag, hi'), null, 'not even from another member of that group');
  w.clock.t += 60 * 60 * 1000 + 1;
  assert.equal(text(await w.say(B, 'Tag, hi')), COPY.groupNeedOwner.en, 'an hour later again');
  await w.cleanup();
});

test('somebody the bot does not know calls it in an unlinked group: one line, once an hour, and no home, member or invite code', async () => {
  const w = await setup();
  const homes = count(w.db, 'homes');
  const members = count(w.db, 'members');
  const requests = count(w.db, 'join_requests');
  const invites = count(w.db, 'invites');
  const r = await w.say(D, 'Tag, JOIN ' + homeCodeOfChat(w.db, 'chat_1'));
  assert.equal(text(r), COPY.groupStranger.en);
  assert.equal(await w.say(D, 'Tag, hello'), null);
  assert.deepEqual([count(w.db, 'homes'), count(w.db, 'members'), count(w.db, 'join_requests'), count(w.db, 'invites')], [homes, members, requests, invites]);
  assert.equal(w.brain.calls.length, 0);
  assert.equal(groupHome(w.db, w.group), null);
  assert.ok(!text(r).includes(homeCodeOfChat(w.db, 'chat_1')), 'a code is never shown or used in a group');
  await w.cleanup();
});

test('the lines are in the language of the person', async () => {
  const w = await setup();
  assert.equal(text(await w.say(D, 'Tag, wo ist das Ladegerät?')), COPY.groupStranger.de);
  assert.equal(text(await w.say(B, 'Tag, ¿dónde está el cargador?')), COPY.groupNeedOwner.es);
  await w.cleanup();
});

test('"Tag, leave" from a member of the home unlinks the group and the bot goes silent; the owner can call it back', async () => {
  const w = await setup();
  await w.say(A, 'Tag, hi');
  assert.ok(groupHome(w.db, w.group));
  const r = await w.say(B, 'Tag, leave');
  assert.equal(text(r), COPY.groupLeft.en);
  assert.equal(groupHome(w.db, w.group), null);
  w.brain.calls.length = 0;
  // now it is an unlinked group again: a member who is not the owner is only told what to do
  assert.equal(text(await w.say(B, 'Tag, where is the charger?')), COPY.groupNeedOwner.en);
  assert.equal(w.brain.calls.length, 0);
  // the owner links it again
  await w.say(A, 'Tag, hi');
  assert.ok(groupHome(w.db, w.group));
  await w.cleanup();
});

test('"Tag, leave" does not work for somebody who is not in the home, and in an unlinked group there is nothing to leave', async () => {
  const w = await setup();
  assert.equal(await w.say(A, 'Tag, leave'), null, 'nothing to leave, and nothing linked by it');
  assert.equal(groupHome(w.db, w.group), null);
  await w.say(A, 'Tag, hi');
  for (const who of [C, D]) {
    const r = await w.say(who, 'Tag, bye');
    assert.equal(text(r), COPY.groupMembersOnly.en);
    assert.ok(groupHome(w.db, w.group), 'still linked');
  }
  await w.cleanup();
});

test('stop, bye and the leave words of the other languages end it too', async () => {
  const w = await setup();
  for (const word of ['Tag, stop', 'Tag, bye', 'Tag, tschüss', 'Tag, adiós', 'Tag, au revoir', 'Tag، مع السلامة']) {
    await w.say(A, 'Tag, hi');
    assert.ok(groupHome(w.db, w.group), word);
    await w.say(B, word);
    assert.equal(groupHome(w.db, w.group), null, word);
  }
  await w.cleanup();
});

// ---- who may do what ----

test('a member does what a private message does: ask, save with a photo, move, lend, undo', async () => {
  const w = await setup();
  await w.say(A, 'Tag, hi');
  w.brain.next = decision({ reply: 'Saved: tent in the garage.', actions: [{ type: 'add_items', place: 'garage', use_photo: true, items: [{ name: 'Tent' }] }] });
  const saved = await w.say(B, 'Tag, the tent is in the garage', w.photo());
  assert.match(text(saved), /Saved: tent/);
  const [tent] = itemRowsNamed(w.db, 'Tent');
  assert.equal(tent.place, 'garage');
  assert.ok(tent.photo_id, 'the photo was kept with it');

  w.brain.next = (input) => decision({ reply: 'Moved.', actions: [{ type: 'move_item', item_id: input.catalog[0].id, new_place: 'attic' }] });
  await w.say(B, 'Tag, the tent is in the attic now');
  assert.equal(itemRowsNamed(w.db, 'Tent')[0].place, 'attic');

  w.brain.next = (input) => decision({ reply: 'Sam has it.', actions: [{ type: 'set_holder', item_id: input.catalog[0].id, holder: 'Sam', by_me: false }] });
  await w.say(B, 'Tag, I lent the tent to Sam');
  assert.equal(itemRowsNamed(w.db, 'Tent')[0].held_by, 'Sam');

  const undone = await w.say(B, 'Tag, undo');
  assert.match(text(undone), /^Undone:/);
  assert.equal(itemRowsNamed(w.db, 'Tent')[0].held_by, null);
  await w.cleanup();
});

test('somebody who is not in the home may ask: the model gets the home\'s catalog and no name, and nothing is stored about them', async () => {
  const w = await setup();
  await w.say(A, 'Tag, hi');
  w.brain.next = decision({ reply: 'Noted.', actions: [{ type: 'add_items', place: 'shelf', use_photo: false, items: [{ name: 'Lamp' }] }] });
  await w.say(B, 'Tag, the lamp is on the shelf');
  w.brain.next = (input) => decision({ reply: `It is on the ${input.catalog[0].place}.` });
  const members = listMembers(w.db, w.home(A).home_id).length;
  const rows = count(w.db, 'members');
  const r = await w.say(D, 'Tag, where is the lamp?');
  assert.equal(text(r), 'It is on the shelf.');
  const input = w.brain.calls.at(-1);
  assert.equal(input.catalog.length, 1, "the home's catalog");
  assert.equal(input.memberName, undefined, 'no invented name');
  assert.equal(input.memberRole, undefined);
  assert.equal(input.memberNamed, undefined);
  assert.equal(input.pending, undefined);
  assert.equal(input.images, undefined);
  assert.deepEqual([count(w.db, 'members'), listMembers(w.db, w.home(A).home_id).length], [rows, members], 'no member made');

  // the owner of another home asks too, and his own home is left alone
  const itemsOfC = w.db.prepare('SELECT COUNT(*) AS n FROM items WHERE home_id = ?').get(w.home(C).home_id).n;
  assert.equal(text(await w.say(C, 'Tag, where is the lamp?')), 'It is on the shelf.');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM items WHERE home_id = ?').get(w.home(C).home_id).n, itemsOfC);
  await w.cleanup();
});

test('somebody who is not in the home cannot change anything: a decision with an action is not run, one line says why', async () => {
  const w = await setup();
  await w.say(A, 'Tag, hi');
  w.brain.next = decision({ reply: 'Saved!', actions: [{ type: 'add_items', place: 'drawer', use_photo: false, items: [{ name: 'Charger' }] }] });
  const items = count(w.db, 'items');
  const members = count(w.db, 'members');
  for (const who of [D, C]) {
    const r = await w.say(who, 'Tag, the charger is in the drawer');
    assert.equal(text(r), COPY.groupMembersOnly.en);
    assert.ok(!/[A-Z]+-\d\d/.test(text(r)), 'the code stays with the owner');
  }
  const cases = [
    { type: 'move_place', place: 'x', new_place: 'y' },
    { type: 'undo' },
    { type: 'delete_item', item_id: 'x' },
    { type: 'set_my_name', name: 'Tom' },
    { type: 'need_place', items: [{ name: 'Lamp' }] },
    { type: 'forget_all_request' },
    { type: 'invite_help' },
  ];
  for (const action of cases) {
    w.brain.next = decision({ reply: 'Done!', actions: [action] });
    assert.equal(text(await w.say(D, 'Tag, do it')), COPY.groupMembersOnly.en, action.type);
  }
  assert.deepEqual([count(w.db, 'items'), count(w.db, 'members'), count(w.db, 'pending'), count(w.db, 'undo_log')], [items, members, 0, 0]);
  // a photo of a stranger is never downloaded or kept
  w.brain.next = decision({ reply: 'Saved!', actions: [{ type: 'add_items', place: 'drawer', use_photo: true, items: [{ name: 'Charger' }] }] });
  await w.say(D, 'Tag, here', w.photo());
  assert.equal(w.media.saved.length, 0);
  assert.equal(w.brain.calls.at(-1).images, undefined);
  await w.cleanup();
});

test('somebody who is not in the home still gets the history of a thing ("I can\'t find it"), because that only reads', async () => {
  const w = await setup();
  await w.say(A, 'Tag, hi');
  w.brain.next = decision({ reply: 'Saved.', actions: [{ type: 'add_items', place: 'drawer', use_photo: false, items: [{ name: 'Charger' }] }] });
  await w.say(B, 'Tag, the charger is in the drawer');
  w.brain.next = (input) => decision({ reply: 'x', actions: [{ type: 'trace_item', item_id: input.catalog[0].id }] });
  const r = await w.say(D, "Tag, I can't find the charger");
  assert.match(text(r), /Charger should be in drawer/);
  await w.cleanup();
});

// ---- what is never done in a group ----

test('private things get one line and are never done: dashboard, admin, JOIN, a code, opening a group, how to add somebody, the list, erasing', async () => {
  const w = await setup();
  await w.say(A, 'Tag, hi');
  const code = homeCodeOfChat(w.db, 'chat_1');
  const before = [count(w.db, 'dashboard_tokens'), count(w.db, 'admin_tokens'), count(w.db, 'join_requests'), count(w.db, 'pending')];

  // words the private chat understands as commands: no model, no action
  for (const word of ['dashboard', 'settings', 'Einstellungen', 'admin', 'stats', `JOIN ${code}`, 'join', '4821', 'JOIN 4821', 'group chat', 'open a group chat']) {
    for (const sender of [A, B, D]) {
      const r = await w.say(sender, `Tag, ${word}`);
      assert.equal(text(r), COPY.groupPrivate.en, `${sender} ${word}`);
    }
  }
  assert.equal(w.brain.calls.length, 0, 'none of them reached the model');

  // wording the model recognises: its decision is not run
  for (const action of [{ type: 'dashboard_link' }, { type: 'invite_help' }, { type: 'export_list' }, { type: 'forget_all_request' }]) {
    w.brain.next = decision({ reply: `Here is the code ${code}`, actions: [action] });
    for (const sender of [A, B]) {
      const r = await w.say(sender, 'Tag, how do I add my brother?');
      assert.equal(text(r), COPY.groupPrivate.en, action.type);
      assert.ok(!text(r).includes(code));
    }
  }
  assert.deepEqual([count(w.db, 'dashboard_tokens'), count(w.db, 'admin_tokens'), count(w.db, 'join_requests'), count(w.db, 'pending')], before);
  await w.cleanup();
});

test('HELP in a group is the group\'s how-to and never shows the invite code', async () => {
  const w = await setup();
  await w.say(A, 'Tag, hi');
  const code = homeCodeOfChat(w.db, 'chat_1');
  for (const sender of [A, B, D]) {
    for (const [word, lang] of [['help', 'en'], ['hello', 'en'], ['?', 'en'], ['hilfe', 'de'], ['hola', 'es']]) {
      const r = await w.say(sender, `Tag, ${word}`);
      assert.equal(text(r), COPY.groupHelp[lang], `${sender} ${word}`);
      assert.ok(!text(r).includes(code));
    }
    assert.equal(text(await w.say(sender, 'Tag?')), COPY.groupHelp.en);
  }
  assert.equal(w.brain.calls.length, 0);
  await w.cleanup();
});

test('a message of a member in a group never replaces the chat where he gets one-time codes', async () => {
  const w = await setup();
  const ownerChat = memberRowByChat(w.db, 'chat_1');
  assert.equal(ownerChat.chat_id, 'chat_1');
  await w.say(A, 'Tag, hi');
  w.brain.next = decision({ reply: 'Saved.', actions: [{ type: 'add_items', place: 'drawer', use_photo: false, items: [{ name: 'Charger' }] }] });
  await w.say(A, 'Tag, the charger is in the drawer');
  await w.say(B, 'Tag, hello');
  const chats = listMembers(w.db, ownerChat.home_id).map((m) => m.chat_id).sort();
  assert.deepEqual(chats, ['chat_1', 'chat_2'], 'the private chats of the owner and of B');
  assert.ok(!chats.includes(w.group));

  // a person who asks to join gets his code to the owner's PRIVATE chat
  const asked = await w.send(D, `JOIN ${homeCodeOfChat(w.db, 'chat_1')}`);
  assert.equal(asked.notify[0].chatId, 'chat_1');
  await w.cleanup();
});

test('a message in a group does not touch the name question of the private chat, and asks none', async () => {
  const w = await makeWorld(undefined, { askNames: true });
  w.deps.linq = fakeLinq();
  const first = await w.send(A, 'START');
  assert.ok(first);
  w.brain.next = decision({ reply: 'Saved.', actions: [{ type: 'add_items', place: 'drawer', use_photo: false, items: [{ name: 'Charger' }] }] });
  const saved = await w.send(A, 'the charger is in the drawer');
  assert.match(text(saved), /what should I call you/i, 'asked once, in the private chat');
  const before = memberRowByChat(w.db, 'chat_1').name_ask;
  assert.ok(before > 0, 'the question is open');

  const group = newGroup();
  const say = (t) => handleGroup({ eventId: 'e', messageId: 'm', chatId: group, isGroup: true, sender: A, text: t, media: [], mentionsMe: false }, w.deps);
  await say('Tag, hi');
  w.brain.next = decision({ reply: 'It is in the drawer.' });
  const r = await say('Tag, where is the charger?');
  assert.equal(text(r), 'It is in the drawer.', 'no name question in a group');
  assert.equal(memberRowByChat(w.db, 'chat_1').name_ask, before, 'still open for the private chat');
  assert.equal(w.brain.calls.at(-1).pending, undefined, 'the model is not told to expect a name here');
  await w.cleanup();
});

// ---- questions of the group and of the private chat do not mix ----

test('a question the bot asked in the group is not answered by the next private message, and the other way round', async () => {
  const w = await setup();
  await w.say(A, 'Tag, hi');
  const which = decision({ reply: 'Which one, the phone charger or the laptop one?' });

  // asked in the group
  w.brain.next = which;
  await w.say(B, 'Tag, where is the charger?');
  w.brain.next = decision({ reply: 'ok' });
  await w.send(B, 'the laptop one');
  assert.equal(w.brain.calls.at(-1).pending, undefined, 'the private message does not see the group question');
  w.brain.next = decision({ reply: 'The laptop one is in the bag.' });
  await w.say(B, 'Tag, the laptop one'); // the private message did not take the group question away
  assert.deepEqual(w.brain.calls.at(-1).pending, { kind: 'question', payload: { said: 'where is the charger?', asked: which.reply } }, 'the group answer does');

  // asked in the private chat
  w.brain.next = which;
  await w.send(B, 'where is the charger?');
  w.brain.next = decision({ reply: 'ok' });
  await w.say(B, 'Tag, the laptop one');
  assert.equal(w.brain.calls.at(-1).pending, undefined, 'the group message does not see the private question');
  const back = await w.send(B, 'the laptop one');
  assert.ok(back);
  assert.equal(w.brain.calls.at(-1).pending?.kind, 'question', 'the private answer does');
  await w.cleanup();
});

test('a photo waiting for its place in the group is not completed by a private message, and a private one not by the group', async () => {
  const w = await setup();
  await w.say(A, 'Tag, hi');
  const asks = decision({ reply: 'Where did you put it?', actions: [{ type: 'need_place', photo: 1, items: [{ name: 'Charger' }] }] });
  const b = memberRowByChat(w.db, 'chat_2');
  const scope = groupScope(w.db, w.group);

  // the group asks, B answers in private
  w.brain.next = asks;
  const q = await w.say(B, 'Tag, this one', w.photo());
  assert.match(text(q), /Where did you put it/);
  assert.equal(getPending(w.db, b.id, w.clock.t), null, 'nothing is waiting in his private chat');
  assert.equal(getPending(w.db, `${b.id}|${scope}`, w.clock.t)?.kind, 'need_place');
  w.brain.next = decision({ reply: 'ok' });
  await w.send(B, 'in the garage');
  assert.equal(w.brain.calls.at(-1).pending, undefined, 'the private message does not see the open question of the group');
  assert.equal(getPending(w.db, `${b.id}|${scope}`, w.clock.t)?.kind, 'need_place', 'and did not use it up');
  // the group answer completes it
  w.brain.next = decision({ reply: 'Saved.', actions: [{ type: 'add_items', place: 'garage', use_photo: true, photo: 1, items: [{ name: 'Charger' }] }] });
  await w.say(B, 'Tag, in the garage');
  assert.equal(w.brain.calls.at(-1).pending?.kind, 'need_place');
  assert.equal(getPending(w.db, `${b.id}|${scope}`, w.clock.t), null);
  assert.equal(itemRowsNamed(w.db, 'Charger')[0].place, 'garage');

  // the private chat asks, the group answers
  w.brain.next = asks;
  await w.send(B, 'this one', w.photo());
  assert.equal(getPending(w.db, b.id, w.clock.t)?.kind, 'need_place');
  w.brain.next = decision({ reply: 'ok' });
  await w.say(B, 'Tag, in the attic');
  assert.equal(w.brain.calls.at(-1).pending, undefined, 'the group message does not see the private question');
  assert.equal(getPending(w.db, b.id, w.clock.t)?.kind, 'need_place', 'and did not use it up');
  await w.cleanup();
});

test('a private "forget everything" question is not cancelled or confirmed by a message in the group', async () => {
  const w = await setup();
  await w.say(A, 'Tag, hi');
  w.brain.next = decision({ reply: 'Saved.', actions: [{ type: 'add_items', place: 'drawer', use_photo: false, items: [{ name: 'Charger' }] }] });
  await w.send(A, 'the charger is in the drawer');
  w.brain.next = decision({ reply: 'x', actions: [{ type: 'forget_all_request' }] });
  const ask = await w.send(A, 'forget everything');
  assert.match(text(ask), /YES/);
  const owner = memberRowByChat(w.db, 'chat_1');
  w.brain.next = decision({ reply: 'ok' });
  await w.say(A, 'Tag, yes');
  assert.equal(getPending(w.db, owner.id, w.clock.t)?.kind, 'confirm_forget', 'a yes in the group is only a message');
  assert.equal(itemRowsNamed(w.db, 'Charger').length, 1);
  await w.cleanup();
});

// ---- the answer is expected from the person who was asked ----

test('after a question of the bot the same person\'s next message is the answer: the memory is per person and per group', async () => {
  const w = await setup();
  await w.say(A, 'Tag, hi');
  w.brain.next = decision({ reply: 'Which one?' });
  await w.say(B, 'Tag, where is the charger?');
  assert.equal(takeAnswer(w.group, 'someone-else', w.clock.t), false);
  assert.equal(takeAnswer('another-group', B, w.clock.t), false);
  assert.equal(takeAnswer(w.group, B, w.clock.t), true, 'B was asked');
  assert.equal(takeAnswer(w.group, B, w.clock.t), false, 'once');

  // a fixed line (the how-to has a question mark in its example) and an answer without a question do not ask for one
  await w.say(B, 'Tag, help');
  w.brain.next = decision({ reply: 'It is in the drawer.' });
  await w.say(B, 'Tag, where is the charger?');
  assert.equal(takeAnswer(w.group, B, w.clock.t), false);
  await w.cleanup();
});

// ---- typing dots ----

test('the typing dots start when a called message is handled, are never awaited, and a failure changes nothing', async () => {
  const hanging = fakeLinq();
  hanging.startTyping = (chat) => {
    hanging.calls.typing.push(chat);
    return new Promise(() => {}); // never ends
  };
  const w = await setup({ linq: hanging });
  await w.say(A, 'Tag, hi');
  assert.deepEqual(hanging.calls.typing, [], 'a fixed line needs no dots');
  w.brain.next = decision({ reply: 'It is in the drawer.' });
  const r = await w.say(A, 'Tag, where is the charger?');
  assert.equal(text(r), 'It is in the drawer.', 'the answer did not wait for the dots');
  assert.deepEqual(hanging.calls.typing, [w.group]);

  const failing = fakeLinq();
  failing.startTyping = async () => {
    throw new Error('HTTP 500');
  };
  w.deps.linq = failing;
  assert.equal(text(await w.say(B, 'Tag, where is the charger?')), 'It is in the drawer.');
  w.deps.linq = undefined;
  assert.equal(text(await w.say(B, 'Tag, where is the charger?')), 'It is in the drawer.', 'no Linq functions at all');
  await w.cleanup();
});

test('an acknowledgement needs no answer in a group either, and the dots are taken away', async () => {
  const linq = fakeLinq();
  const w = await setup({ linq });
  await w.say(A, 'Tag, hi');
  assert.equal(await w.say(B, 'Tag, thanks'), null);
  assert.equal(w.brain.calls.length, 0);
  assert.deepEqual(linq.calls.typing, [w.group]);
  assert.deepEqual(linq.calls.stop, [w.group], 'the dots are taken away again');
  await w.cleanup();
});

// ---- a home that goes away takes its group with it ----

test('a home that was erased, deleted or moved away leaves its group silent', async () => {
  const w = await setup();
  await w.say(A, 'Tag, hi');
  const home = w.home(A).home_id;
  const b = memberRowByChat(w.db, 'chat_2');
  const scope = groupScope(w.db, w.group);
  w.brain.next = decision({ reply: 'Where?', actions: [{ type: 'need_place', photo: 1, items: [{ name: 'Charger' }] }] });
  await w.say(B, 'Tag, this one', w.photo());
  assert.ok(getPending(w.db, `${b.id}|${scope}`, w.clock.t));

  // "forget everything" empties the home and its group goes quiet with the open question
  forgetAll(w.db, home);
  assert.equal(groupHome(w.db, w.group), null);
  assert.equal(getPending(w.db, `${b.id}|${scope}`, w.clock.t), null);
  w.brain.calls.length = 0;
  assert.equal(text(await w.say(B, 'Tag, where is the charger?')), COPY.groupNeedOwner.en);
  assert.equal(w.brain.calls.length, 0);

  // deleting the home
  await w.say(A, 'Tag, hi');
  assert.ok(groupHome(w.db, w.group));
  deleteHome(w.db, home);
  assert.equal(groupHome(w.db, w.group), null);
  assert.equal(count(w.db, 'home_groups'), 0);
  assert.equal(count(w.db, 'pending'), 0);
  // the owner is gone with the home: nobody is known here any more, so it is the one line for strangers, then silence
  assert.equal(text(await w.say(A, 'Tag, where is the charger?')), COPY.groupStranger.en);
  assert.equal(await w.say(A, 'Tag, where is the charger?'), null);
  await w.cleanup();
});

test('"forget everything" confirmed in the private chat also unlinks the group', async () => {
  const w = await setup();
  await w.say(A, 'Tag, hi');
  w.brain.next = decision({ reply: 'x', actions: [{ type: 'forget_all_request' }] });
  await w.send(A, 'forget everything');
  await w.send(A, 'yes');
  assert.equal(groupHome(w.db, w.group), null);
  await w.cleanup();
});

test('group messages still never go through the private entry: handleInbound ignores a group', async () => {
  const w = await setup();
  const members = count(w.db, 'members');
  const r = await handleInbound({ eventId: 'x', chatId: w.group, isGroup: true, sender: D, text: 'Tag, hi', media: [] }, w.deps);
  assert.equal(r, null);
  assert.equal(count(w.db, 'members'), members);
  await w.cleanup();
});

test('expectAnswer is exported for the inbound step and keeps its window', () => {
  expectAnswer('g-x', 'p', 1000);
  assert.equal(takeAnswer('g-x', 'p', 1000 + 119_000), true);
});
