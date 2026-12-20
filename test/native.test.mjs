// Native iMessage touches (src/native.js): typing dots, tapbacks, replies attached to a message, a poll for "which one?",
// our contact card. Everything is a fake: the Linq client records its calls (in order), the timers are manual, the model and
// the media are the doubles of test/helpers.mjs. No network, no real waiting.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { createInboundProcessor } from '../src/inbound.js';
import { CARD_EVERY_MS, CARD_NO_CARD_PAUSE_MS, createNative, MAX_POLLS, POLL_TTL_MS, TYPING_MAX_MS, TYPING_REFRESH_MS } from '../src/native.js';
import { ACK_PHRASE_ENTRIES, ACK_WORD_ENTRIES, ackTapback, THANKS_PHRASE_ENTRIES, THANKS_WORD_ENTRIES } from '../src/core/ack.js';
import { pollOptions } from '../src/core/poll-options.js';
import { openDb } from '../src/store.js';
import { chatIdFor, decision, makeWorld } from './helpers.mjs';

const A = '+10000000001';
const SECRET = 'my passport is in the blue folder, call +1 415 555 0123';

// ---- doubles ----

/** The Linq client: every call is written to `order` when it is made. `fail` names calls that answer with an error. */
function fakeApi({ fail = {}, order = [] } = {}) {
  const api = { order, calls: [] };
  const make = (name, line, result) => async (...args) => {
    order.push(line(...args));
    api.calls.push([name, ...args]);
    if (fail[name]) throw fail[name];
    return result ? result(...args) : undefined;
  };
  api.startTyping = make('startTyping', (chat) => `typing:${chat}`);
  api.stopTyping = make('stopTyping', (chat) => `typing-stop:${chat}`);
  api.react = make('react', (id, type) => `react:${id}:${type}`);
  api.shareContactCard = make('shareContactCard', (chat) => `card:${chat}`);
  let polls = 0;
  api.sendPoll = make('sendPoll', (chat, options) => `poll:${chat}:${options.join('|')}`, (chat, options) => {
    polls++;
    return {
      chat_id: chat,
      message_id: `poll_${polls}`,
      poll: { total_voters: 0, options: options.map((text, i) => ({ option_id: `opt_${polls}_${i}`, text, voters: [] })) },
    };
  });
  return api;
}
const linqError = (status, extra = {}) => Object.assign(new Error(`Linq POST /x -> ${status}: ${SECRET}`), { status, ...extra });

/** A manual clock for the timers and for `now`: nothing runs until `advance` moves time forward. */
function fakeTime() {
  const time = { t: 1_800_000_000_000, nextId: 1, pending: new Map() };
  return Object.assign(time, {
    now: () => time.t,
    setTimer(fn, ms) {
      const id = time.nextId++;
      time.pending.set(id, { at: time.t + ms, fn });
      return id;
    },
    clearTimer: (id) => time.pending.delete(id),
    advance(ms) {
      const target = time.t + ms;
      for (;;) {
        let next = null;
        for (const [id, timer] of time.pending) if (timer.at <= target && (!next || timer.at < next.timer.at)) next = { id, timer };
        if (!next) break;
        time.pending.delete(next.id);
        time.t = Math.max(time.t, next.timer.at);
        next.timer.fn();
      }
      time.t = target;
    },
  });
}

const msgOf = (extra = {}) => ({ chatId: 'chat_1', sender: '+14155550101', service: 'iMessage', isGroup: false, messageId: 'm1', text: 'hello', media: [], ...extra });

// ---- the tapback for an acknowledgement ----

test('ackTapback: a heart for thanks in every language and spelling, a thumbs up for the rest, nothing for other messages', () => {
  for (const text of ['thanks', 'Thank you so much', 'thaaanks', 'thx', 'danke', 'Vielen Dank', 'gracias', 'Muchas gracias!', 'merci', 'Merci beaucoup', 'ok thanks 👍', '🙏', '❤️', 'Danke!!! 🙏']) {
    assert.equal(ackTapback(text), 'love', `"${text}"`);
  }
  for (const text of ['ok', 'OK', 'okay', 'k', 'great', 'got it', 'sounds good', 'alles klar', 'vale', 'perfecto', "d'accord", 'parfait', '👍', '👌']) {
    assert.equal(ackTapback(text), 'like', `"${text}"`);
  }
  for (const text of ['', 'hello', 'ok the keys are in the drawer', 'thanks, where is the drill?', 'yes', null, undefined]) assert.equal(ackTapback(text), null, `"${text}"`);
});

test('every Arabic thanks entry is a heart, every thanks entry is an acknowledgement, and the lists stay inside the acknowledgement lists', () => {
  const words = new Set(ACK_WORD_ENTRIES);
  const phrases = new Set(ACK_PHRASE_ENTRIES);
  for (const entry of THANKS_WORD_ENTRIES) {
    assert.ok(words.has(entry), `"${entry}" is also an acknowledgement word`);
    assert.equal(ackTapback(entry), 'love', `"${entry}"`);
  }
  for (const entry of THANKS_PHRASE_ENTRIES) {
    assert.ok(phrases.has(entry), `"${entry}" is also an acknowledgement phrase`);
    assert.equal(ackTapback(entry), 'love', `"${entry}"`);
  }
  assert.ok([...THANKS_WORD_ENTRIES, ...THANKS_PHRASE_ENTRIES].filter((e) => /\p{Script=Arabic}/u.test(e)).length >= 10);
  // The words that only say "ok" stay a thumbs up.
  const okOnly = ACK_WORD_ENTRIES.filter((e) => !THANKS_WORD_ENTRIES.includes(e) && /\p{Script=Arabic}/u.test(e));
  assert.ok(okOnly.length > 0);
  for (const entry of okOnly) assert.equal(ackTapback(entry), 'like', `"${entry}"`);
});

// ---- the options of a poll ----

const things = (...pairs) => pairs.map(([name, place]) => ({ name, place }));

test('pollOptions: two to four saved things named in the question, in the order they are named', () => {
  const catalog = things(['phone charger', 'office'], ['laptop charger', 'drawer'], ['tent', 'attic']);
  assert.deepEqual(pollOptions('Which one, the phone charger or the laptop charger?', catalog), ['phone charger', 'laptop charger']);
  assert.deepEqual(pollOptions('Which one, the LAPTOP charger or the tent or the Phone Charger?', catalog), ['laptop charger', 'tent', 'phone charger']);
  assert.deepEqual(pollOptions('Welches meinst du, das Café oder die Lampe?', things(['Café', 'Küche'], ['Lampe', 'Flur'])), ['Café', 'Lampe'], 'accents and other languages');
});

test('pollOptions: no poll for an open question, one thing, too many things, or a name that is part of a longer word', () => {
  const catalog = things(['phone charger', 'office'], ['laptop charger', 'drawer'], ['tent', 'attic'], ['lamp', 'hall'], ['rope', 'shed'], ['key', 'door']);
  assert.equal(pollOptions('Where did you put it?', catalog), null);
  assert.equal(pollOptions('Where did you put the tent?', catalog), null, 'one thing is no choice');
  assert.equal(pollOptions('Which one: the phone charger, the laptop charger, the tent, the lamp or the rope?', catalog), null, 'five');
  assert.equal(pollOptions('Which one, the keyboard or the tenth lamp?', things(['key', 'door'], ['lamp', 'hall'])), null, '"key" in "keyboard" is not the key');
  assert.equal(pollOptions('', catalog), null);
  assert.equal(pollOptions('Which one?', null), null);
});

test('pollOptions: a name inside a longer saved name that is also in the question is not a thing of its own', () => {
  const catalog = things(['scissors', 'drawer'], ['kitchen scissors', 'kitchen']);
  assert.equal(pollOptions('Where did you put the kitchen scissors?', catalog), null, 'only the kitchen scissors are asked about');
  assert.deepEqual(pollOptions('Which one, the kitchen scissors or the scissors?', catalog), ['kitchen scissors', 'scissors']);
});

test('pollOptions: things the question names in short ("the black one or the red one") are found by the word that sets them apart', () => {
  const chargers = things(['red charger', 'office drawer'], ['black charger', 'bedroom closet'], ['tent', 'attic']);
  assert.deepEqual(pollOptions('Which charger did you move to the kitchen, the black one or the red one?', chargers), ['black charger', 'red charger']);
  assert.deepEqual(pollOptions("Which passport do you mean, Leo's or Mia's?", things(['Passport of Mia', 'safe'], ['passport of Leo', 'desk drawer'])), ['passport of Leo', 'Passport of Mia']);
  assert.deepEqual(pollOptions("Which passport do you mean, Leo's or Mia's?", things(['passport of Mia', 'safe'], ["Leo's passport", 'desk drawer'])), ["Leo's passport", 'passport of Mia'], 'small words do not count');
  assert.deepEqual(pollOptions('Which box, 2 or 1?', things(['box 1', 'attic'], ['box 2', 'attic'])), ['box 2', 'box 1'], 'a number counts');
});

test('pollOptions: other endings and the Arabic article are the same word', () => {
  const chargers = things(['black charger', 'kitchen'], ['red charger', 'kitchen']);
  assert.deepEqual(pollOptions('You have two chargers saved in the kitchen: a black one and a red one. Which one should I delete?', chargers), ['black charger', 'red charger']);
  const ar = things(['الشاحن الأحمر', 'المكتب'], ['الشاحن الأسود', 'غرفة النوم']);
  assert.deepEqual(pollOptions('أي شاحن تقصد؟ عندي شاحن أسود في غرفة النوم وشاحن أحمر في المكتب.', ar), ['الشاحن الأسود', 'الشاحن الأحمر']);
  assert.deepEqual(pollOptions('أي شاحن تقصد؟ عندي الشاحن الأسود في غرفة النوم والشاحن الأحمر في المكتب.', ar), ['الشاحن الأسود', 'الشاحن الأحمر'], 'the glued "and"');
  const de = things(['rotes Ladegerät', 'Büro'], ['schwarzes Ladegerät', 'Schlafzimmer']);
  assert.deepEqual(pollOptions('Welches Ladegerät meinst du, das schwarze oder das rote?', de), ['schwarzes Ladegerät', 'rotes Ladegerät']);
});

test('pollOptions: a short name that is not clear cut gives no poll', () => {
  const chargers = things(['red charger', 'office drawer'], ['black charger', 'bedroom closet']);
  assert.equal(pollOptions('Which charger do you mean?', chargers), null, 'no word sets them apart');
  assert.equal(pollOptions('Which charger do you mean, the red one?', chargers), null, 'one thing is no choice');
  assert.equal(pollOptions('Is it the black one or the red one?', chargers), null, 'the word they share is not there');
  assert.equal(pollOptions('Where did you put the red charger? In the black bag?', chargers), null, 'one full name is no choice');
  const phones = things(['red phone charger', 'a'], ['red laptop charger', 'b'], ['black phone charger', 'c']);
  assert.equal(pollOptions('Which charger, the red laptop one or the black phone one?', phones), null, 'the words of the third one are there too');
  const scissors = things(['kitchen scissors', 'drawer'], ['paper scissors', 'kitchen'], ['garden scissors', 'garage']);
  assert.equal(pollOptions('Which scissors, the paper ones in the kitchen or the garden ones?', scissors), null, '"kitchen" is a place here');
  const five = things(['red charger', 'a'], ['blue charger', 'b'], ['black charger', 'c'], ['white charger', 'd'], ['green charger', 'e']);
  assert.equal(pollOptions('Which charger: the red, the blue, the black, the white or the green one?', five), null, 'five');
});

test('pollOptions: two things with one name get "name, place"; the same name in the same place is not clear cut', () => {
  assert.deepEqual(pollOptions('Which charger do you mean?', things(['charger', 'office'], ['charger', 'drawer'])), ['charger, office', 'charger, drawer']);
  assert.deepEqual(
    pollOptions('Which one, the tent or the charger?', things(['charger', 'office'], ['charger', 'drawer'], ['tent', 'attic'])),
    ['tent', 'charger, office', 'charger, drawer'],
  );
  assert.equal(pollOptions('Which charger do you mean?', things(['charger', 'office'], ['charger', 'office'])), null);
  assert.equal(pollOptions('Which one, the tent or the charger?', things(['charger', 'a'], ['charger', 'b'], ['charger', 'c'], ['charger', 'd'], ['tent', 'e'])), null, 'four things share a name and one more: five');
});

// ---- typing dots ----

test('typing: started once per chat while they show, not for an acknowledgement, the operator, a group, the web or an SMS chat', () => {
  const api = fakeApi();
  const time = fakeTime();
  const native = createNative({ api, now: time.now });
  native.typing(msgOf());
  native.typing(msgOf({ text: 'and a photo' }));
  assert.deepEqual(api.order, ['typing:chat_1'], 'the second part of the same batch does not start them again');
  time.advance(TYPING_REFRESH_MS);
  native.typing(msgOf());
  assert.equal(api.order.length, 2, 'a minute later they are started again');

  const quiet = fakeApi();
  const n2 = createNative({ api: quiet });
  n2.typing(msgOf({ text: 'thanks' }));
  n2.typing(msgOf({ text: '👍' }));
  n2.typing(msgOf({ text: 'admin' }));
  n2.typing(msgOf({ isGroup: true }));
  n2.typing(msgOf({ service: 'web' }));
  n2.typing(msgOf({ service: 'SMS' }));
  n2.typing(msgOf({ chatId: undefined }));
  assert.deepEqual(quiet.order, []);
  n2.typing(msgOf({ text: 'thanks', media: [{ id: 'p' }] }));
  n2.typing(msgOf({ chatId: 'chat_2', service: undefined }));
  assert.deepEqual(quiet.order, ['typing:chat_1', 'typing:chat_2'], 'a photo with "thanks" is a real message, an unknown service is allowed');
});

test('typing: taken away only when we started them, and starting them again after our message went out works', () => {
  const api = fakeApi();
  const native = createNative({ api });
  native.typingStop(msgOf()); // never started
  native.typing(msgOf());
  native.typingStop(msgOf());
  native.typingStop(msgOf()); // already taken away
  native.typing(msgOf());
  native.sent(msgOf(), {}); // our message ends the dots by itself: nothing to stop
  native.typingStop(msgOf());
  native.typing(msgOf());
  assert.deepEqual(api.order, ['typing:chat_1', 'typing-stop:chat_1', 'typing:chat_1', 'typing:chat_1']);
});

test('keepTyping: refreshed every minute, never longer than 3 minutes, taken away when nothing is sent, left alone when the result was sent', async () => {
  const api = fakeApi();
  const time = fakeTime();
  const native = createNative({ api, now: time.now, setTimer: time.setTimer, clearTimer: time.clearTimer });
  native.keepTyping(msgOf());
  time.advance(TYPING_REFRESH_MS);
  time.advance(TYPING_REFRESH_MS);
  assert.deepEqual(api.order, ['typing:chat_1', 'typing:chat_1', 'typing:chat_1']);
  time.advance(TYPING_MAX_MS);
  assert.deepEqual(api.order, ['typing:chat_1', 'typing:chat_1', 'typing:chat_1', 'typing-stop:chat_1'], 'after 3 minutes they are taken away and no timer is left');
  assert.equal(time.pending.size, 0);

  api.order.length = 0;
  const done = native.keepTyping(msgOf());
  done.stop(true); // the result went out: that ended the dots
  time.advance(TYPING_MAX_MS * 2);
  assert.deepEqual(api.order, ['typing:chat_1'], 'no refresh and no stop after a sent result');
  assert.equal(time.pending.size, 0);

  api.order.length = 0;
  const failed = native.keepTyping(msgOf());
  failed.stop(false);
  failed.stop(false);
  assert.deepEqual(api.order, ['typing:chat_1', 'typing-stop:chat_1'], 'once');
  assert.equal(native.keepTyping(msgOf({ isGroup: true })), null);
  await native.idle();
});

// ---- tapbacks ----

test('silent: a heart for thanks, a thumbs up for ok, nothing for a photo, a missing id or another service', async () => {
  const api = fakeApi();
  const native = createNative({ api });
  native.silent(msgOf({ text: 'Thanks!', messageId: 'a' }));
  native.silent(msgOf({ text: 'ok', messageId: 'b' }));
  native.silent(msgOf({ text: '👍', messageId: 'c' }));
  native.silent(msgOf({ text: 'danke', messageId: null }));
  native.silent(msgOf({ text: 'thanks', messageId: 'd', media: [{ id: 'p' }] }));
  native.silent(msgOf({ text: 'thanks', messageId: 'e', service: 'SMS' }));
  native.silent(msgOf({ text: 'something else', messageId: 'f' }));
  await native.idle();
  assert.deepEqual(api.order, ['react:a:love', 'react:b:like', 'react:c:like']);
});

test('silent also takes the dots away when they were started', () => {
  const api = fakeApi();
  const native = createNative({ api });
  native.typing(msgOf({ text: 'hello' }));
  native.silent(msgOf({ text: 'hello' }));
  assert.deepEqual(api.order, ['typing:chat_1', 'typing-stop:chat_1']);
});

test('beforeSend: a heart on the message with the photo, only when the reply says a photo was saved', async () => {
  const api = fakeApi();
  const native = createNative({ api });
  native.beforeSend(msgOf({ messageId: 'words', photoMessageId: 'pic' }), { savedPhoto: true });
  native.beforeSend(msgOf({ messageId: 'one' }), { savedPhoto: true });
  native.beforeSend(msgOf({ messageId: 'two' }), {});
  native.beforeSend(msgOf({ messageId: 'three' }), { savedPhoto: false });
  native.beforeSend(msgOf({ messageId: null }), { savedPhoto: true });
  native.beforeSend(msgOf({ messageId: 'four', isGroup: true }), { savedPhoto: true });
  await native.idle();
  assert.deepEqual(api.order, ['react:pic:love', 'react:one:love']);
});

test('attach: the id of the message only when another one is waiting', () => {
  const native = createNative({ api: fakeApi() });
  assert.equal(native.attach(msgOf({ messageId: 'm7' }), true), 'm7');
  assert.equal(native.attach(msgOf({ messageId: 'm7' }), false), null);
  assert.equal(native.attach(msgOf({ messageId: null }), true), null);
  assert.equal(native.attach(msgOf({ service: 'SMS' }), true), null);
});

// ---- the contact card (needs a member in the database) ----

async function withMember(run) {
  const w = await makeWorld();
  try {
    await w.send(A, 'hello');
    const member = () => w.db.prepare('SELECT id, card_shared_at FROM members').all()[0];
    await run({ ...w, member, msg: msgOf({ chatId: chatIdFor(A), sender: A }) });
  } finally {
    await w.cleanup();
  }
}

test('the card: shared after the first reply, written before the call, not again for 30 days, then again', () =>
  withMember(async ({ db, member, msg }) => {
    const api = fakeApi();
    const time = fakeTime();
    const seenInCall = [];
    api.shareContactCard = async (chat) => {
      seenInCall.push(member().card_shared_at); // the time is already stored while the call runs
      api.order.push(`card:${chat}`);
    };
    const native = createNative({ api, db, now: time.now });
    assert.equal(member().card_shared_at, null, 'a member with no record');
    native.sent(msg, {});
    await native.idle();
    assert.deepEqual(api.order, [`card:${msg.chatId}`]);
    assert.deepEqual(seenInCall, [time.t]);
    native.sent(msg, {});
    time.advance(CARD_EVERY_MS - 1);
    native.sent(msg, {});
    await native.idle();
    assert.equal(api.order.length, 1, 'not again inside 30 days');
    time.advance(1);
    native.sent(msg, {});
    await native.idle();
    assert.equal(api.order.length, 2, 'after 30 days');
    assert.equal(member().card_shared_at, time.t);
  }));

test('the card: never for a group, the web or an SMS chat, or for somebody who is no member', () =>
  withMember(async ({ db, msg }) => {
    const api = fakeApi();
    const native = createNative({ api, db });
    native.sent({ ...msg, isGroup: true }, {});
    native.sent({ ...msg, service: 'web' }, {});
    native.sent({ ...msg, service: 'SMS' }, {});
    native.sent({ ...msg, sender: '+19999999999' }, {});
    await native.idle();
    assert.deepEqual(api.order, []);
  }));

test('the card: a failed call is one log line and is not repeated all day', () =>
  withMember(async ({ db, member, msg }) => {
    const api = fakeApi({ fail: { shareContactCard: linqError(500) } });
    const logs = [];
    const native = createNative({ api, db, log: (l) => logs.push(l) });
    native.sent(msg, {});
    await native.idle();
    assert.deepEqual(logs, ['[native] card failed: HTTP 500']);
    assert.ok(member().card_shared_at > 0, 'stays set');
    native.sent(msg, {});
    await native.idle();
    assert.equal(api.order.length, 1);
  }));

test('the card: "no card yet" (404 or error 2012) clears the time and pauses every chat for an hour', () =>
  withMember(async ({ db, member, msg }) => {
    for (const error of [linqError(404), linqError(400, { body: { error: { code: 2012 } } }), Object.assign(new Error('x 2012'), {})]) {
      const api = fakeApi({ fail: { shareContactCard: error } });
      const time = fakeTime();
      const logs = [];
      const native = createNative({ api, db, now: time.now, log: (l) => logs.push(l) });
      native.sent(msg, {});
      await native.idle();
      assert.equal(member().card_shared_at, null, 'cleared, so it works once the card exists');
      assert.equal(logs.length, 1);
      native.sent(msg, {});
      native.sent({ ...msg, chatId: 'chat_other', sender: '+19999999999' }, {});
      await native.idle();
      assert.equal(api.order.length, 1, 'no call per message while there is no card');
      time.advance(CARD_NO_CARD_PAUSE_MS);
      api.shareContactCard = async (chat) => api.order.push(`card:${chat}`);
      native.sent(msg, {});
      await native.idle();
      assert.equal(api.order.length, 2, 'an hour later it asks again');
      assert.ok(member().card_shared_at > 0);
      db.prepare('UPDATE members SET card_shared_at = NULL').run();
    }
  }));

// ---- polls and votes ----

const vote = (poll, option, { chat = 'chat_1', handle = '+14155550101', isMe = false, id = `v_${poll}_${option}` } = {}) => ({
  event_type: 'poll.vote.added',
  event_id: id,
  data: { message_id: poll, option_id: option, direction: 'inbound', chat: { id: chat, is_group: false }, sender_handle: { handle, is_me: isMe, service: 'iMessage' }, service: 'iMessage' },
});

test('polls: off unless switched on; on, the poll follows the reply and a vote is the text of the option, once', async () => {
  const off = fakeApi();
  createNative({ api: off, polls: false }).sent(msgOf(), { pollOptions: ['one', 'two'] });
  assert.deepEqual(off.order, []);

  const api = fakeApi();
  const native = createNative({ api, polls: true });
  native.sent(msgOf(), { pollOptions: ['phone charger', 'laptop charger'] });
  native.sent(msgOf(), { pollOptions: ['only one'] });
  native.sent(msgOf(), {});
  await native.idle();
  assert.deepEqual(api.order, ['poll:chat_1:phone charger|laptop charger']);

  const event = native.pollVote(vote('poll_1', 'opt_1_1'));
  assert.equal(event.event_type, 'message.received');
  assert.equal(event.data.chat.id, 'chat_1');
  assert.equal(event.data.chat.is_group, false);
  assert.equal(event.data.sender_handle.handle, '+14155550101');
  assert.deepEqual(event.data.parts, [{ type: 'text', value: 'laptop charger' }]);
  assert.equal(native.pollVote(vote('poll_1', 'opt_1_0')), null, 'a later vote on the same poll is ignored');
});

test('polls: votes that are not ours to answer are ignored', async () => {
  const api = fakeApi();
  const time = fakeTime();
  const native = createNative({ api, polls: true, now: time.now });
  native.sent(msgOf(), { pollOptions: ['a thing', 'b thing'] });
  await native.idle();
  assert.equal(native.pollVote(vote('poll_unknown', 'opt_1_0')), null, 'a poll we do not know (after a restart)');
  assert.equal(native.pollVote(vote('poll_1', 'opt_nope')), null, 'an option we do not know');
  assert.equal(native.pollVote(vote('poll_1', 'opt_1_0', { chat: 'chat_2' })), null, 'another chat');
  assert.equal(native.pollVote(vote('poll_1', 'opt_1_0', { isMe: true })), null, 'our own vote');
  assert.equal(native.pollVote({ event_type: 'poll.vote.added', data: {} }), null);
  assert.equal(native.pollVote(undefined), null);
  time.advance(POLL_TTL_MS + 1);
  assert.equal(native.pollVote(vote('poll_1', 'opt_1_0')), null, 'older than 24 hours');
});

test('polls: at most 500 are remembered, the oldest go first', async () => {
  const api = fakeApi();
  const native = createNative({ api, polls: true });
  for (let i = 0; i < MAX_POLLS + 5; i++) native.sent(msgOf(), { pollOptions: ['a thing', 'b thing'] });
  await native.idle();
  assert.equal(native.pollVote(vote('poll_1', 'opt_1_0')), null, 'the first one is forgotten');
  assert.notEqual(native.pollVote(vote(`poll_${MAX_POLLS + 5}`, `opt_${MAX_POLLS + 5}_0`)), null);
});

test('polls: a failed poll is one log line, and the card still follows', () =>
  withMember(async ({ db, msg }) => {
    const api = fakeApi({ fail: { sendPoll: linqError(500) } });
    const logs = [];
    const native = createNative({ api, db, polls: true, log: (l) => logs.push(l) });
    native.sent(msg, { pollOptions: ['a thing', 'b thing'] });
    await native.idle();
    assert.deepEqual(logs, ['[native] poll failed: HTTP 500']);
    assert.deepEqual(api.order, [`poll:${msg.chatId}:a thing|b thing`, `card:${msg.chatId}`]);
  }));

// ---- inside the inbound processor (fake agent and send) ----

const text = (value) => ({ type: 'text', value });
const photoPart = (id) => ({ type: 'media', id, url: `https://cdn.example/${id}.jpg`, mime_type: 'image/jpeg', size_bytes: 10, filename: `${id}.jpg` });
let eventCounter = 0;
function event(parts, { id = `m${++eventCounter}`, chat = 'chat_1', sender = '+14155550101', service = 'iMessage', group = false } = {}) {
  return { event_type: 'message.received', event_id: `evt_${++eventCounter}`, data: { id, chat: { id: chat, is_group: group }, sender_handle: { handle: sender, service }, parts } };
}
const reply = (value = 'Saved.', extra = {}) => ({ parts: [{ type: 'text', value }], summary: value, ...extra });
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** An inbound processor with fake agent and send, wired to a native with a recording Linq client. */
function rig({ handle = async () => reply(), deliver, failApi = {}, nativeOpts = {}, coalesceMs = 0, withNative = true, db } = {}) {
  const order = [];
  const logs = [];
  const api = fakeApi({ fail: failApi, order });
  const time = fakeTime();
  const native = withNative ? createNative({ api, db, log: (l) => logs.push(l), now: time.now, setTimer: time.setTimer, clearTimer: time.clearTimer, ...nativeOpts }) : null;
  const delivered = [];
  const send =
    deliver ??
    (async (chatId, parts, opts) => {
      order.push(`deliver:${chatId}${opts?.replyTo ? `:to ${opts.replyTo}` : ''}`);
      return { mediaSent: 0 };
    });
  const processInbound = createInboundProcessor({
    agentDeps: { fake: true, db },
    handle: async (msg) => {
      order.push(`handle:${msg.messageId}`);
      return handle(msg);
    },
    deliver: async (...args) => {
      delivered.push(args);
      return send(...args);
    },
    record: () => {},
    ping: () => {},
    isMirrorSender: () => false,
    native,
    log: (l) => logs.push(l),
    coalesceMs,
    coalesceMaxMs: 500,
  });
  return { processInbound, order, logs, api, native, time, delivered };
}

test('inbound: the normal order is typing, tapback, reply, card; a poll comes right after its question', async () => {
  const w = await makeWorld();
  try {
    await w.send(A, 'hello'); // the member exists
    const r = rig({ db: w.db, nativeOpts: { polls: true }, handle: async () => reply('Saved.', { savedPhoto: true, pollOptions: ['phone charger', 'laptop charger'] }) });
    await r.processInbound(event([text('drill, garage'), photoPart('p1')], { id: 'm_words', chat: chatIdFor(A), sender: A }));
    assert.deepEqual(r.order, [`typing:${chatIdFor(A)}`, 'handle:m_words', 'react:m_words:love', `deliver:${chatIdFor(A)}`, `poll:${chatIdFor(A)}:phone charger|laptop charger`, `card:${chatIdFor(A)}`]);
  } finally {
    await w.cleanup();
  }
});

test('inbound: the heart goes on the message with the photo when the words came in another message', async () => {
  const r = rig({ handle: async () => reply('Saved.', { savedPhoto: true }), coalesceMs: 20 });
  const first = r.processInbound(event([text('drill, garage')], { id: 'm_words' }));
  const second = r.processInbound(event([photoPart('p1')], { id: 'm_photo' }));
  await Promise.all([first, second]);
  assert.deepEqual(r.order.filter((l) => l.startsWith('react')), ['react:m_photo:love']);
  assert.equal(r.order.filter((l) => l.startsWith('typing')).length, 1, 'the two parts of one batch start the dots once');
});

test('inbound: thanks gets a heart and no message, ok a thumbs up, and neither starts the dots', async () => {
  const r = rig({ handle: async () => null });
  await r.processInbound(event([text('Thanks!')], { id: 'm_thanks' }));
  await r.processInbound(event([text('ok')], { id: 'm_ok' }));
  await r.native.idle();
  assert.deepEqual(r.order, ['handle:m_thanks', 'react:m_thanks:love', 'handle:m_ok', 'react:m_ok:like']);
  assert.equal(r.delivered.length, 0);
});

test('inbound: the dots never hang: nothing to say, a failed send, a failed handling and a voice failure all take them away', async () => {
  const none = rig({ handle: async () => null });
  await none.processInbound(event([text('where is the drill')], { id: 'a' }));
  assert.deepEqual(none.order, ['typing:chat_1', 'handle:a', 'typing-stop:chat_1']);

  const sendFails = rig({ deliver: async () => { throw linqError(500); } });
  await assert.rejects(() => sendFails.processInbound(event([text('hello')], { id: 'b' })), /500/);
  assert.deepEqual(sendFails.order, ['typing:chat_1', 'handle:b', 'typing-stop:chat_1']);

  const handleFails = rig({ handle: async () => { throw new Error('model down'); } });
  await assert.rejects(() => handleFails.processInbound(event([text('hello')], { id: 'c' })), /model down/);
  assert.deepEqual(handleFails.order, ['typing:chat_1', 'handle:c', 'typing-stop:chat_1', 'deliver:chat_1'], 'then the one line to send it again (src/inbound.js, recover)');

  const sent = rig();
  await sent.processInbound(event([text('hello')], { id: 'd' }));
  assert.ok(!sent.order.some((l) => l.startsWith('typing-stop')), 'a sent message ends them by itself');
});

test('inbound: no touches for the operator command, a group, the web or an SMS chat', async () => {
  const r = rig();
  await r.processInbound(event([text('admin')], { id: 'a' }));
  await r.processInbound(event([text('hello')], { id: 'b', group: true }));
  await r.processInbound(event([text('hello')], { id: 'c', service: 'web' }));
  await r.processInbound(event([text('hello')], { id: 'd', service: 'SMS' }));
  await r.native.idle();
  assert.deepEqual(r.order, ['handle:a', 'deliver:chat_1', 'handle:c', 'deliver:chat_1', 'handle:d', 'deliver:chat_1']);
});

test('inbound: without native nothing changes (the send gets no third argument)', async () => {
  const seen = [];
  const r = rig({ withNative: false, deliver: async (...args) => (seen.push(args.length), { mediaSent: 0 }) });
  await r.processInbound(event([text('hello')]));
  await r.processInbound(event([text('thanks')]));
  assert.deepEqual(seen, [2, 2]);
});

test('inbound: the reply is attached to its message only when another message of the chat is already waiting', async () => {
  // In the queue: the second message arrives while the first is being handled.
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  let calls = 0;
  const queue = rig({ handle: async () => (++calls === 1 ? gate.then(() => reply('One.')) : reply('Two.')) });
  const first = queue.processInbound(event([text('where are the keys')], { id: 'm1' }));
  await tick();
  const second = queue.processInbound(event([text('and the tent')], { id: 'm2' }));
  await tick();
  release();
  await Promise.all([first, second]);
  assert.deepEqual(queue.order.filter((l) => l.startsWith('deliver')), ['deliver:chat_1:to m1', 'deliver:chat_1'], 'the first answer is attached, the last one is plain');

  // In the buffer: the second message is still waiting for more parts when the first answer goes out.
  let release2;
  const gate2 = new Promise((resolve) => (release2 = resolve));
  let calls2 = 0;
  const buffered = rig({ coalesceMs: 30, handle: async () => (++calls2 === 1 ? gate2.then(() => reply('One.')) : reply('Two.')) });
  const a = buffered.processInbound(event([text('where are the keys')], { id: 'b1' }));
  await new Promise((resolve) => setTimeout(resolve, 80)); // the first batch is handled and waits for the model
  const b = buffered.processInbound(event([text('and the tent')], { id: 'b2' }));
  await tick();
  release2();
  await Promise.all([a, b]);
  assert.deepEqual(buffered.order.filter((l) => l.startsWith('deliver')), ['deliver:chat_1:to b1', 'deliver:chat_1']);

  // Alone, or another chat waiting: plain.
  const plain = rig();
  await plain.processInbound(event([text('hello')], { id: 'x1' }));
  assert.deepEqual(plain.order.filter((l) => l.startsWith('deliver')), ['deliver:chat_1']);
});

test('inbound: a follow-up job keeps the dots up after the note, stops them when nothing is sent, leaves them when the result is sent', async () => {
  const followUp = (job) => ({ followUp: { chatId: 'chat_1', job, cancel: () => {} } });

  // The job takes a while and then sends its result.
  let finish;
  const slow = rig({ handle: async () => reply('Making your list.', followUp(() => new Promise((resolve) => (finish = resolve)))) });
  const done = slow.processInbound(event([text('make the pdf')], { id: 'a' }));
  await tick();
  await tick();
  assert.deepEqual(slow.order, ['typing:chat_1', 'handle:a', 'deliver:chat_1', 'typing:chat_1'], 'dots again after the note');
  slow.time.advance(TYPING_REFRESH_MS);
  slow.time.advance(TYPING_REFRESH_MS);
  assert.equal(slow.order.filter((l) => l === 'typing:chat_1').length, 4, 'refreshed every minute');
  finish({ parts: [{ type: 'media', attachment_id: 'x' }], summary: '[pdf]' });
  await done;
  assert.equal(slow.order.at(-1), 'deliver:chat_1', 'the result is the last thing, no stop after it');
  const before = slow.order.length;
  slow.time.advance(TYPING_MAX_MS);
  assert.equal(slow.order.length, before, 'no refresh after the result');

  // The job gives nothing back, fails, or its result cannot be sent: the dots are taken away.
  for (const job of [async () => null, async () => { throw new Error('boom'); }]) {
    const r = rig({ handle: async () => reply('Making your list.', followUp(job)) });
    await r.processInbound(event([text('make the pdf')], { id: 'b' }));
    assert.deepEqual(r.order.slice(-2), ['typing:chat_1', 'typing-stop:chat_1']);
    r.time.advance(TYPING_MAX_MS);
    assert.equal(r.time.pending.size, 0);
  }
  let n = 0;
  const unsent = rig({
    handle: async () => reply('Making your list.', followUp(async () => ({ parts: [{ type: 'media', attachment_id: 'x' }], summary: '[pdf]' }))),
    deliver: async () => { if (++n > 1) throw linqError(500); return { mediaSent: 0 }; },
  });
  await unsent.processInbound(event([text('make the pdf')], { id: 'c' }));
  assert.equal(unsent.order.at(-1), 'typing-stop:chat_1');
});

test('inbound: a failure of any single native call changes nothing for the answer and is one log line with no text and no number', async () => {
  const w = await makeWorld();
  try {
    await w.send(A, 'hello');
    const chat = chatIdFor(A);
    for (const call of ['startTyping', 'react', 'sendPoll', 'shareContactCard', 'stopTyping']) {
      const r = rig({
        db: w.db,
        failApi: { [call]: linqError(500) },
        nativeOpts: { polls: true },
        handle: async () => (call === 'stopTyping' ? null : reply(`Saved ${SECRET}.`, { savedPhoto: true, pollOptions: ['phone charger', 'laptop charger'] })),
      });
      w.db.prepare('UPDATE members SET card_shared_at = NULL').run();
      await r.processInbound(event([text('drill'), photoPart('p')], { id: 'm', chat, sender: A }));
      await r.native.idle();
      if (call !== 'stopTyping') assert.equal(r.delivered.length, 1, `${call}: the answer is sent`);
      const natives = r.logs.filter((l) => l.startsWith('[native]'));
      assert.equal(natives.length, 1, `${call}: one line`);
      assert.match(natives[0], /^\[native\] [a-z ]+ failed: HTTP 500$/);
      for (const leak of ['passport', 'blue folder', '415', '555', A, 'Saved', 'charger']) assert.ok(!r.logs.join('\n').includes(leak), `${call}: the log must not contain "${leak}"`);
    }
  } finally {
    await w.cleanup();
  }
});

test('inbound: a vote on our poll is handled as the typed text of the option, once, and only for polls we sent', async () => {
  const seen = [];
  const r = rig({ nativeOpts: { polls: true }, handle: async (msg) => (seen.push(msg), seen.length === 1 ? reply('Which one?', { pollOptions: ['phone charger', 'laptop charger'] }) : reply('Moved.')) });
  await r.processInbound(event([text('move the charger')], { id: 'q' }));
  await r.native.idle();
  await r.processInbound(vote('poll_1', 'opt_1_1'));
  assert.equal(seen.length, 2);
  assert.equal(seen[1].text, 'laptop charger');
  assert.equal(seen[1].sender, '+14155550101');
  assert.equal(seen[1].chatId, 'chat_1');
  assert.equal(seen[1].isGroup, false);
  assert.equal(r.delivered.length, 2, 'it is answered like a typed message');
  await r.processInbound(vote('poll_1', 'opt_1_0')); // the second vote on the same poll
  await r.processInbound(vote('poll_9', 'opt_9_0')); // a poll we never sent
  assert.equal(seen.length, 2);

  const noNative = rig({ withNative: false });
  await noNative.processInbound(vote('poll_1', 'opt_1_1'));
  assert.equal(noNative.delivered.length, 0, 'without native a vote is ignored');
});

// ---- inside the real agent (fake model and media) ----

/** A processor over the real agent: events go through parseInbound, mergeParts, handleInbound. */
async function realRig(opts = {}) {
  const w = await makeWorld();
  const r = rig({ ...opts, db: w.db, handle: undefined });
  // The fake handle of rig() is replaced by the real one.
  const order = r.order;
  const processInbound = createInboundProcessor({
    agentDeps: w.deps,
    deliver: async (chatId, parts, o) => (order.push(`deliver:${chatId}${o?.replyTo ? `:to ${o.replyTo}` : ''}`), { mediaSent: 0 }),
    record: () => {},
    ping: () => {},
    isMirrorSender: () => false,
    native: r.native,
    log: (l) => r.logs.push(l),
    coalesceMs: opts.coalesceMs ?? 0,
    coalesceMaxMs: 500,
  });
  return { ...w, ...r, processInbound, real: (parts, extra = {}) => event(parts, { chat: chatIdFor(A), sender: A, ...extra }) };
}

test('agent: a saved photo sets savedPhoto; a photo that only asks "where?", a text-only save and the web do not', async () => {
  const w = await makeWorld();
  try {
    const photo = { media: [{ id: 'p', url: 'https://cdn.example/p.jpg', mime: 'image/jpeg', size: 16, filename: 'p.jpg' }] };
    w.brain.next = decision({ reply: 'Saved in the garage.', actions: [{ type: 'add_items', place: 'garage', use_photo: true, items: [{ name: 'drill' }] }] });
    assert.equal((await w.send(A, 'drill in the garage', photo)).savedPhoto, true);
    w.brain.next = decision({ reply: 'Where did you put it?', actions: [{ type: 'need_place', items: [{ name: 'saw' }] }] });
    assert.equal((await w.send(A, 'a saw', photo)).savedPhoto, undefined, 'only a question: nothing was saved yet');
    w.brain.next = decision({ reply: 'Saved in the garage.', actions: [{ type: 'add_items', place: 'garage', use_photo: false, items: [{ name: 'ladder' }] }] });
    assert.equal((await w.send(A, 'ladder in the garage')).savedPhoto, undefined, 'no photo in the message');
    assert.equal((await w.send(A, 'ladder in the garage', photo)).savedPhoto, true, 'a photo and items saved, linked or not');
  } finally {
    await w.cleanup();
  }
});

test('agent: a "which one?" that names saved things carries the choices; an open question, one name or the web do not', async () => {
  const w = await makeWorld();
  try {
    w.brain.next = decision({
      reply: 'Saved.',
      actions: [{ type: 'add_items', place: 'office', use_photo: false, items: [{ name: 'phone charger' }, { name: 'laptop charger' }] }],
    });
    await w.send(A, 'phone charger and laptop charger in the office');
    w.brain.next = decision({ reply: 'Which one, the phone charger or the laptop charger?', actions: [{ type: 'none' }] });
    assert.deepEqual((await w.send(A, 'move the charger to the kitchen')).pollOptions, ['phone charger', 'laptop charger']);
    assert.equal((await w.send(A, 'move the charger to the kitchen', { service: 'web' })).pollOptions, undefined);
    w.brain.next = decision({ reply: 'Where did you put it?', actions: [{ type: 'none' }] });
    assert.equal((await w.send(A, 'I got a new one')).pollOptions, undefined);
    w.brain.next = decision({ reply: 'Which one, the phone charger?', actions: [{ type: 'none' }] });
    assert.equal((await w.send(A, 'move it')).pollOptions, undefined, 'one thing is no choice');
    w.brain.next = decision({ reply: 'Which one, the phone charger or the laptop charger?', actions: [{ type: 'none' }] });
    assert.equal((await w.send(A, 'what about this')).pollOptions?.length, 2);
  } finally {
    await w.cleanup();
  }
});

test('real agent: thanks gets a heart only from a known member with no open question; a first message and an answer get their reply', async () => {
  const r = await realRig();
  try {
    await r.processInbound(r.real([text('thanks')], { id: 'first' })); // unknown sender: the welcome, no tapback
    assert.ok(r.order.some((l) => l.startsWith('deliver')));
    assert.ok(!r.order.some((l) => l.startsWith('react')));

    r.order.length = 0;
    await r.processInbound(r.real([text('thanks')], { id: 'second' }));
    await r.native.idle();
    assert.deepEqual(r.order, ['react:second:love'], 'known member: a heart, no message, no dots');

    r.brain.next = decision({ reply: 'Which one, the phone charger or the laptop charger?', actions: [{ type: 'none' }] });
    r.order.length = 0;
    await r.processInbound(r.real([text('move the charger')], { id: 'third' }));
    await r.processInbound(r.real([text('ok')], { id: 'fourth' })); // answers the open question: a normal message
    await r.native.idle();
    assert.ok(!r.order.some((l) => l.startsWith('react')), 'with a question open "ok" is an answer');
    assert.equal(r.order.filter((l) => l.startsWith('deliver')).length, 2);
  } finally {
    await r.cleanup();
  }
});

test('real agent: the poll answers the remembered question, so the vote reaches the model with its context', async () => {
  const r = await realRig({ nativeOpts: { polls: true } });
  try {
    r.brain.next = decision({ reply: 'Saved.', actions: [{ type: 'add_items', place: 'office', use_photo: false, items: [{ name: 'phone charger' }, { name: 'laptop charger' }] }] });
    await r.processInbound(r.real([text('both chargers in the office')]));
    r.brain.next = decision({ reply: 'Which one, the phone charger or the laptop charger?', actions: [{ type: 'none' }] });
    await r.processInbound(r.real([text('move the charger to the kitchen')]));
    await r.native.idle();
    assert.ok(r.order.some((l) => l.startsWith('poll:')));
    const inputs = [];
    r.deps.brain = { think: async (input) => (inputs.push(input), decision({ reply: 'Moved.', actions: [{ type: 'none' }] })) };
    await r.processInbound(vote('poll_1', 'opt_1_1', { chat: chatIdFor(A), handle: A }));
    assert.equal(inputs.length, 1);
    assert.equal(inputs[0].text, 'laptop charger');
    assert.deepEqual(inputs[0].pending, { kind: 'question', payload: { said: 'move the charger to the kitchen', asked: 'Which one, the phone charger or the laptop charger?' } });
  } finally {
    await r.cleanup();
  }
});

// ---- the database ----

test('an old database gets the card column on open, with its rows and values kept', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'native-db-'));
  try {
    const file = path.join(dir, 'old.db');
    const old = new DatabaseSync(file);
    old.exec(`CREATE TABLE members (id TEXT PRIMARY KEY, home_id TEXT NOT NULL, sender_hash TEXT NOT NULL UNIQUE, chat_id TEXT, display_name TEXT,
      role TEXT NOT NULL, lang TEXT, joined_at INTEGER NOT NULL);
      INSERT INTO members (id, home_id, sender_hash, chat_id, role, joined_at) VALUES ('m1', 'h1', 'hash1', 'chat_old', 'owner', 5);`);
    old.close();
    const db = openDb(file, { dataKey: null });
    const columns = db.prepare('PRAGMA table_info(members)').all().map((c) => c.name);
    assert.ok(columns.includes('card_shared_at'));
    assert.deepEqual({ ...db.prepare('SELECT id, chat_id, card_shared_at FROM members').get() }, { id: 'm1', chat_id: 'chat_old', card_shared_at: null });
    db.close();
    openDb(file, { dataKey: null }).close(); // opening again is safe
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

