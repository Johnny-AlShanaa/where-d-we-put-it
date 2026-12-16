// Reminders for things that are lent out: set when a thing is lent, sent once after 14 days and once more after another
// 14, never for a thing that is back, never twice, never for the web sandbox. "Remind me in 2 hours" and its relatives too. The brain and the sender are fakes and the
// clock is a number: nothing here waits or touches the network. Every name is made up.
// `npm run test:encrypted` runs all of it against a database with a key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { handleInbound } from '../src/agent.js';
import { createHomeFor, deleteHome, joinHome, removeMember } from '../src/core/homes.js';
import { addItems, catalog, forgetAll, setHolder } from '../src/core/items.js';
import { claimReminder, DAY_MS, dueReminders, nextSlot, openReminderQuestion, remindersOff } from '../src/core/reminders.js';
import { REMINDERS_EVERY_MS, sendDueReminders, startReminders } from '../src/reminders.js';
import { openDb } from '../src/store.js';
import { chatIdFor, decision, makeWorld, memberRowByChat } from './helpers.mjs';

import { SYSTEM } from '../src/core/secret.js';
const A = '+10000000001';
const B = '+10000000002';
const MIN = 60_000;
const HOUR = 60 * MIN;
const LEND = "I'll ask you about it in 2 weeks.";

/** A world with the owner A, one home and the given things saved. `lend`, `act`, `run` and `rows` are the short ways to do things. */
async function setup(t, { items = ['Cordless drill'] } = {}) {
  const w = await makeWorld();
  t.after(w.cleanup);
  await w.send(A, 'START');
  const member = () => memberRowByChat(w.db, chatIdFor(A));
  const home = () => member().home_id;
  w.brain.next = decision({ actions: [{ type: 'add_items', place: 'basement shelf', use_photo: false, items: items.map((name) => ({ name })) }] });
  await w.send(A, 'the things are in the basement');
  w.brain.next = decision();
  const idOf = (name) => catalog(w.db, home(), SYSTEM).find((c) => c.name === name).id;
  /** Send one message the fake brain answers with these actions. */
  const act = async (actions, text = 'message', extra = {}, sender = A, msgExtra = {}) => {
    w.brain.next = decision({ actions, ...extra });
    try {
      return await w.send(sender, text, msgExtra);
    } finally {
      w.brain.next = decision();
    }
  };
  const lend = (name = items[0], holder = 'Sam', extra = {}, msgExtra = {}) =>
    act([{ type: 'set_holder', item_id: idOf(name), holder, by_me: false }], `${holder} has the ${name}`, { reply: `Noted, ${holder} has it.`, ...extra }, A, msgExtra);
  const back = (name = items[0]) => act([{ type: 'set_holder', item_id: idOf(name), holder: null, by_me: false }], 'it is back', { reply: 'Back.' });
  const sent = [];
  const sender = { fail: null };
  const logs = [];
  const send = async (chatId, parts) => {
    if (sender.fail) throw sender.fail();
    sent.push({ chatId, text: parts[0].value, parts });
  };
  const run = () => sendDueReminders({ db: w.db, send, now: w.clock.t, log: (line) => logs.push(line) });
  const rows = () => w.db.prepare('SELECT * FROM reminders ORDER BY id').all();
  const textOf = (r) => r.parts[0].value;
  return { w, member, home, idOf, act, lend, back, sent, sender, logs, run, rows, textOf };
}

const httpError = (status) => () => Object.assign(new Error(`Linq POST -> ${status}`), { status });
const networkError = () => Object.assign(new Error('socket hang up'), { networkError: true });

// ---- the whole story ----

test('lend: the reply says so, nothing on day 13, one message on day 14, one more on day 28, then never again', async (t) => {
  const s = await setup(t);
  const t0 = s.w.clock.t;
  const reply = await s.lend();
  assert.equal(s.textOf(reply), `Noted, Sam has it.\n\n${LEND}`);
  assert.equal(s.rows().length, 1);
  assert.equal(s.rows()[0].due_at, t0 + 14 * DAY_MS, 'exactly 14 x 24 hours after the message');
  assert.equal(s.rows()[0].member_id, s.member().id);

  s.w.clock.t = t0 + 13 * DAY_MS + 23 * HOUR;
  assert.equal((await s.run()).sent, 0);
  assert.equal(s.sent.length, 0, 'nothing on day 13');

  s.w.clock.t = t0 + 14 * DAY_MS + 3 * MIN; // the timer runs every minute
  assert.equal((await s.run()).sent, 1);
  assert.equal(s.sent.length, 1);
  assert.equal(s.sent[0].chatId, chatIdFor(A), 'to the private chat');
  assert.equal(s.sent[0].parts.length, 1);
  assert.equal(s.sent[0].text, 'Sam has had the cordless drill for 2 weeks. Back home yet? If so, just say yes. To stop these questions, reply "no reminder".');

  await s.run();
  assert.equal(s.sent.length, 1, 'the same reminder is never sent twice');

  s.w.clock.t = t0 + 27 * DAY_MS;
  await s.run();
  assert.equal(s.sent.length, 1);
  s.w.clock.t = t0 + 28 * DAY_MS + 4 * MIN;
  await s.run();
  assert.equal(s.sent.length, 2, 'one more after another 14 days');
  assert.match(s.sent[1].text, /for 4 weeks/);

  s.w.clock.t = t0 + 100 * DAY_MS;
  await s.run();
  assert.equal(s.sent.length, 2, 'then never again for this loan');
  assert.equal(s.rows().filter((r) => r.sent_at === null).length, 0, 'nothing is waiting');
});

test('the reminder goes to the language of the member', async (t) => {
  const s = await setup(t);
  await s.lend('Cordless drill', 'Sam');
  s.w.db.prepare('UPDATE members SET preferred_lang = ? WHERE id = ?').run('de', s.member().id);
  s.w.clock.t += 14 * DAY_MS;
  await s.run();
  assert.match(s.sent[0].text, /^Seit 2 Wochen bei Sam: "Cordless drill"\. Schon zurück\?/);
});

test('the sentence follows the language of the reply, and "I have it" and a holder named like the member get no reminder', async (t) => {
  const s = await setup(t, { items: ['Cordless drill', 'Passports', 'Ladder'] });
  const de = await s.lend('Cordless drill', 'Maria', { lang: 'de', reply: 'Notiert.' });
  assert.equal(s.textOf(de), 'Notiert.\n\nIn 2 Wochen frage ich dich danach.');
  const mine = await s.act([{ type: 'set_holder', item_id: s.idOf('Passports'), holder: null, by_me: true }], 'I took the passports', { reply: 'Noted.' });
  assert.equal(s.textOf(mine), 'Noted.', 'my own "I have it": no sentence');
  assert.equal(s.rows().length, 1);
  await s.act([{ type: 'set_my_name', name: 'Sara' }], 'call me Sara', { reply: 'Hi Sara.' });
  const same = await s.lend('Ladder', 'sara', { reply: 'Noted.' });
  assert.equal(s.textOf(same), 'Noted.', 'the holder is the member himself');
  assert.equal(s.rows().length, 1);
});

test('two things lent in one message: one sentence, a reminder each', async (t) => {
  const s = await setup(t, { items: ['Cordless drill', 'Ladder'] });
  const r = await s.act(
    [
      { type: 'set_holder', item_id: s.idOf('Cordless drill'), holder: 'Sam', by_me: false },
      { type: 'set_holder', item_id: s.idOf('Ladder'), holder: 'Sam', by_me: false },
    ],
    'Sam has the drill and the ladder',
    { reply: 'Noted.' },
  );
  assert.equal(s.textOf(r), "Noted.\n\nI'll ask you about them in 2 weeks.");
  assert.equal(s.rows().length, 2);
});

test('things lent before this feature, and "Sam has it" said twice, get no reminder', async (t) => {
  const s = await setup(t);
  const id = s.idOf('Cordless drill');
  setHolder(s.w.db, { home: s.home(), member: s.member().id, itemId: id, holder: 'Sam', now: s.w.clock.t - 30 * DAY_MS }); // an old loan
  const r = await s.lend('Cordless drill', 'sam');
  assert.equal(s.textOf(r), 'Noted, sam has it.', 'no sentence: it was lent long ago');
  assert.equal(s.rows().length, 0);
  s.w.clock.t += 14 * DAY_MS;
  await s.run();
  assert.equal(s.sent.length, 0);

  await s.back();
  await s.lend('Cordless drill', 'Sam');
  s.w.clock.t += MIN; // a minute later
  const again = await s.lend('Cordless drill', 'Sam');
  assert.equal(s.textOf(again), 'Noted, Sam has it.');
  assert.equal(s.rows().length, 1, 'said twice: still one');
});

// ---- the checks at the moment of sending ----

test('returned, deleted, undone, moved or lent to somebody else in between: silence, and the row is gone', async (t) => {
  const cases = {
    returned: (s) => s.back(),
    deleted: (s) => s.act([{ type: 'delete_item', item_id: s.idOf('Cordless drill') }], 'we sold it'),
    undone: (s) => s.w.send(A, 'undo'),
    moved: (s) => s.act([{ type: 'move_item', item_id: s.idOf('Cordless drill'), new_place: 'garage' }], 'moved to the garage'),
  };
  for (const [name, change] of Object.entries(cases)) {
    const s = await setup(t);
    await s.lend();
    await change(s);
    s.w.clock.t += 14 * DAY_MS;
    await s.run();
    assert.equal(s.sent.length, 0, name);
    assert.equal(s.rows().length, 0, `${name}: nothing is left`);
  }

  const s = await setup(t);
  const t0 = s.w.clock.t;
  await s.lend('Cordless drill', 'Sam');
  s.w.clock.t = t0 + DAY_MS;
  await s.lend('Cordless drill', 'Tom'); // somebody else has it now: a new loan with a new date
  s.w.clock.t = t0 + 14 * DAY_MS + 5 * MIN;
  await s.run();
  assert.equal(s.sent.length, 0, 'the first loan is over');
  s.w.clock.t = t0 + 15 * DAY_MS + 5 * MIN;
  await s.run();
  assert.equal(s.sent.length, 1);
  assert.match(s.sent[0].text, /^Tom has had/);
});

test('a member who left, moved to another home, switched reminders off or has no chat gets nothing', async (t) => {
  // left the home
  let s = await setup(t);
  await s.lend();
  const joined = await s.w.send(B, 'hello');
  assert.ok(joined);
  s.w.db.prepare('DELETE FROM members WHERE id = ?').run(s.member().id);
  s.w.clock.t += 14 * DAY_MS;
  await s.run();
  assert.equal(s.sent.length, 0);

  // another home
  s = await setup(t);
  await s.lend();
  const other = createHomeFor(s.w.db, { senderHash: 'hash-other', chatId: 'chat-other', now: s.w.clock.t });
  joinHome(s.w.db, s.member().id, other.home.invite_code, { now: s.w.clock.t });
  assert.equal(s.rows().length, 0, 'moving to another home takes the reminders along');

  // reminders off
  s = await setup(t);
  await s.lend();
  s.w.db.prepare('INSERT INTO reminders_off (member_id, at) VALUES (?, ?)').run(s.member().id, s.w.clock.t);
  s.w.clock.t += 14 * DAY_MS;
  await s.run();
  assert.equal(s.sent.length, 0);

  // no private chat
  s = await setup(t);
  await s.lend();
  s.w.db.prepare('UPDATE members SET chat_id = NULL WHERE id = ?').run(s.member().id);
  s.w.clock.t += 14 * DAY_MS;
  await s.run();
  assert.equal(s.sent.length, 0);
  assert.equal(s.rows().length, 0);
});

// ---- never twice, one message for several things ----

test('two servers at the same time send it once', async (t) => {
  const s = await setup(t);
  await s.lend();
  s.w.clock.t += 14 * DAY_MS + MIN;

  // The second server read the list before the first one took the reminder, then tried to take it too.
  const stale = dueReminders(s.w.db, s.w.clock.t);
  assert.equal(stale.length, 1);
  assert.equal(claimReminder(s.w.db, stale[0].id, s.w.clock.t), true, 'the first one gets it');
  assert.equal(claimReminder(s.w.db, stale[0].id, s.w.clock.t), false, 'the second one does not');

  // and two runs that overlap while the send is slow
  const s2 = await setup(t);
  await s2.lend();
  s2.w.clock.t += 14 * DAY_MS + MIN;
  const calls = [];
  const slow = async (chatId, parts) => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    calls.push(parts[0].value);
  };
  const go = () => sendDueReminders({ db: s2.w.db, send: slow, now: s2.w.clock.t, log: () => {} });
  await Promise.all([go(), go()]);
  assert.equal(calls.length, 1);
});

test('two connections to the same file: one message', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'remind-test-'));
  const file = path.join(dir, 'app.db');
  const one = openDb(file);
  const two = openDb(file);
  t.after(async () => {
    one.close();
    two.close();
    await rm(dir, { recursive: true, force: true });
  });
  const { home, member } = createHomeFor(one, { senderHash: 'h1', chatId: 'chat-1', now: 1_000 });
  const item = addItems(one, { home: home.id, member: member.id, place: 'shelf', items: [{ name: 'Drill' }], now: 1_000 }).items[0];
  setHolder(one, { home: home.id, member: member.id, itemId: item.id, holder: 'Sam', now: 2_000 });
  one.prepare('INSERT INTO reminders (home_id, item_id, member_id, held_since, due_at, set_at) VALUES (?, ?, ?, ?, ?, ?)').run(home.id, item.id, member.id, 2_000, 5_000, 2_000);
  const calls = [];
  const send = async (chatId, parts) => {
    await new Promise((resolve) => setTimeout(resolve, 10));
    calls.push(chatId);
  };
  await Promise.all([sendDueReminders({ db: one, send, now: 6_000, log: () => {} }), sendDueReminders({ db: two, send, now: 6_000, log: () => {} })]);
  assert.deepEqual(calls, ['chat-1']);
});

test('several things due for one member: one message that lists them, five at most', async (t) => {
  const names = ['Cordless drill', 'Ladder', 'Tent', 'Saw', 'Hammer', 'Rake'];
  const s = await setup(t, { items: names });
  for (const [i, name] of names.entries()) {
    s.w.clock.t += i === 0 ? 0 : MIN;
    await s.lend(name, i % 2 ? 'Ana' : 'Sam');
  }
  s.w.clock.t += 14 * DAY_MS;
  await s.run();
  assert.equal(s.sent.length, 1, 'one message, not five');
  assert.equal(s.sent[0].text.split('\n').filter((l) => l.startsWith('- ')).length, 5);
  assert.match(s.sent[0].text, /^A few things are still out:\n- Cordless drill, with Sam \(2 weeks\)\n- Ladder, with Ana/);
  assert.match(s.sent[0].text, /To stop these questions, reply "no reminder"\.$/);
  assert.equal(s.rows().filter((r) => r.sent_at === null && r.kind === 1).length, 1, 'the sixth waits for the next run');
  await s.run();
  assert.equal(s.sent.length, 2);
  assert.match(s.sent[1].text, /^Ana has had the rake for 2 weeks\. Back home yet\?/, 'the one that did not fit goes out at the next run, alone');
});

// ---- what goes wrong while sending ----

test('a failure that can pass is tried once more at the next run, then given up', async (t) => {
  for (const fail of [httpError(503), httpError(500), networkError, httpError(429)]) {
    const s = await setup(t);
    await s.lend();
    s.w.clock.t += 14 * DAY_MS + MIN;
    s.sender.fail = fail;
    const first = await s.run();
    assert.deepEqual([first.sent, first.retry, first.failed], [0, 1, 0]);
    assert.equal(s.rows()[0].sent_at, null, 'it is waiting for the next run');

    s.w.clock.t += 5 * MIN;
    s.sender.fail = null;
    await s.run();
    assert.equal(s.sent.length, 1, 'the second try sent it');
    assert.equal(s.rows().filter((r) => r.kind === 2).length, 1, 'and the second reminder is scheduled');
  }

  const s = await setup(t);
  await s.lend();
  s.w.clock.t += 14 * DAY_MS + MIN;
  s.sender.fail = httpError(503);
  await s.run();
  s.w.clock.t += 5 * MIN;
  const second = await s.run();
  assert.deepEqual([second.sent, second.retry, second.failed], [0, 0, 1]);
  s.w.clock.t += 5 * MIN;
  s.sender.fail = null;
  await s.run();
  assert.equal(s.sent.length, 0, 'given up: nothing goes out later');
  assert.equal(s.rows().length, 0);
});

test('403 (the person opted out at Linq): dropped, and reminders are off for that member', async (t) => {
  const s = await setup(t);
  await s.lend();
  s.w.clock.t += 14 * DAY_MS + MIN;
  s.sender.fail = httpError(403);
  await s.run();
  assert.equal(s.rows().length, 0);
  assert.equal(remindersOff(s.w.db, s.member().id), true);
  s.sender.fail = null;
  await s.run();
  assert.equal(s.sent.length, 0);
  const next = await s.lend('Cordless drill', 'Tom');
  assert.equal(s.textOf(next), 'Noted, Tom has it.', 'no sentence and no reminder while they are off');
  assert.equal(s.rows().length, 0);
});

test('another failure (a 400) is dropped without a second try', async (t) => {
  const s = await setup(t);
  await s.lend();
  s.w.clock.t += 14 * DAY_MS + MIN;
  s.sender.fail = httpError(400);
  const r = await s.run();
  assert.equal(r.failed, 1);
  assert.equal(s.rows().length, 0);
});

test('the log has counts and a status, never a name, a thing or a chat', async (t) => {
  const s = await setup(t);
  await s.lend('Cordless drill', 'Zorbaluna');
  s.w.clock.t += 14 * DAY_MS + MIN;
  s.sender.fail = httpError(503);
  await s.run();
  s.sender.fail = null;
  s.w.clock.t += 5 * MIN;
  await s.run();
  assert.ok(s.logs.length >= 2);
  for (const line of s.logs) {
    assert.match(line, /^\[reminders\] /);
    assert.ok(!/Zorbaluna|drill|chat_/i.test(line), line);
  }
  assert.ok(s.logs.includes('[reminders] send failed: HTTP 503'));
});

test('a reminder that is late by more than 2 hours waits for the same time of day on the next day', async (t) => {
  assert.equal(nextSlot(1000, 1000 + 2 * HOUR + 1), 1000 + DAY_MS);
  assert.equal(nextSlot(1000, 1000 + 3 * DAY_MS + 5), 1000 + 4 * DAY_MS);

  const s = await setup(t);
  const t0 = s.w.clock.t;
  await s.lend();
  s.w.clock.t = t0 + 14 * DAY_MS + 2 * HOUR; // exactly 2 hours late is still on time
  await s.run();
  assert.equal(s.sent.length, 1);

  const late = await setup(t);
  const l0 = late.w.clock.t;
  await late.lend();
  late.w.clock.t = l0 + 14 * DAY_MS + 5 * HOUR; // the server was down
  const moved = await late.run();
  assert.equal(moved.moved, 1);
  assert.equal(late.sent.length, 0);
  assert.equal(late.rows()[0].due_at, l0 + 15 * DAY_MS, 'the same time of day, one day later');
  late.w.clock.t = l0 + 15 * DAY_MS + 4 * MIN;
  await late.run();
  assert.equal(late.sent.length, 1);
});

// ---- "remind me in 3 days" and "no reminder" ----

test('"remind me in 3 days" in five languages: answered in code, the reminder is moved', async (t) => {
  const s = await setup(t);
  await s.lend();
  const calls = s.w.brain.calls.length;
  const cases = [
    ['remind me in 3 days', "Okay, I'll ask you about the cordless drill in 3 days.", 3],
    ['remind me tomorrow', "Okay, I'll ask you about the cordless drill tomorrow.", 1],
    ['in a week', "Okay, I'll ask you about the cordless drill in 1 week.", 7],
    ['ask me in 2 weeks', "Okay, I'll ask you about the cordless drill in 2 weeks.", 14],
    ['Erinnere mich in 3 Tagen', 'Okay, in 3 Tagen frage ich dich nach "Cordless drill".', 3],
    ['recuérdame mañana', 'Vale, te preguntaré por "Cordless drill" mañana.', 1],
    ['rappelle-moi dans une semaine', 'D\'accord, je te redemanderai pour "Cordless drill" dans 1 semaine.', 7],
    ['ذكرني بعد أسبوعين', 'حسناً، سأسألك عن "Cordless drill" بعد أسبوعين.', 14],
  ];
  for (const [text, expected, d] of cases) {
    s.w.clock.t += MIN;
    const r = await s.w.send(A, text);
    assert.equal(s.textOf(r), expected, text);
    const waiting = s.rows().filter((x) => x.sent_at === null);
    assert.equal(waiting.length, 1, 'the new time replaces the old one');
    assert.equal(waiting[0].due_at, s.w.clock.t + d * DAY_MS, text);
  }
  assert.equal(s.w.brain.calls.length, calls, 'the model was never asked');
  s.w.clock.t += 14 * DAY_MS + MIN;
  await s.run();
  assert.equal(s.sent.length, 1, 'and it is sent at the time that was asked for');
});

test('a thing named in the message: the one lent thing it fits, else the message goes to the model', async (t) => {
  const s = await setup(t, { items: ['Cordless drill', 'Drill bits', 'Ladder', 'Bohrmaschine', 'taladro', 'perceuse', 'مثقاب'] });
  for (const name of ['Cordless drill', 'Drill bits', 'Ladder', 'Bohrmaschine', 'taladro', 'perceuse', 'مثقاب']) {
    s.w.clock.t += 2 * HOUR; // none of them was lent "in the last hour" when the question comes
    await s.lend(name, 'Sam');
  }
  s.w.clock.t += 2 * HOUR;
  const asked = async (text) => {
    const calls = s.w.brain.calls.length;
    const r = await s.w.send(A, text);
    return { answer: s.textOf(r), toModel: s.w.brain.calls.length > calls };
  };
  assert.deepEqual(await asked('remind me about the ladder in 5 days'), { answer: 'Okay, I\'ll ask you about the ladder in 5 days.', toModel: false });
  assert.deepEqual(await asked('Erinnere mich an die Bohrmaschine in 5 Tagen'), { answer: 'Okay, in 5 Tagen frage ich dich nach "Bohrmaschine".', toModel: false });
  assert.deepEqual(await asked('recuérdame lo del taladro en 5 días'), { answer: 'Vale, te preguntaré por "taladro" dentro de 5 días.', toModel: false });
  assert.deepEqual(await asked('rappelle-moi pour la perceuse dans 5 jours'), { answer: 'D\'accord, je te redemanderai pour "perceuse" dans 5 jours.', toModel: false });
  assert.deepEqual(await asked('ذكرني بالمثقاب بعد 5 أيام'), { answer: 'حسناً، سأسألك عن "مثقاب" بعد 5 أيام.', toModel: false });
  assert.equal((await asked('remind me about the cordless drill in 2 weeks')).toModel, false);
  assert.equal((await asked('remind me about the drill in 5 days')).toModel, true, 'two things fit "drill": not clear');
  assert.equal((await asked('remind me about the saw in 5 days')).toModel, true, 'nothing fits');
  s.w.clock.t += 2 * HOUR;
  assert.equal((await asked('remind me in 5 days')).toModel, true, 'nothing was lent or set in the last hour');
});

test('"remind me in 3 days" with nothing lent, a thing that is not lent, or a different kind of sentence goes to the model', async (t) => {
  const s = await setup(t);
  for (const text of ['remind me in 3 days', 'remind me about the drill in 3 days', 'in a week']) {
    const calls = s.w.brain.calls.length;
    await s.w.send(A, text);
    assert.equal(s.w.brain.calls.length, calls + 1, `nothing is lent: ${text}`);
  }
  await s.lend();
  for (const text of ['remind me where the drill is', 'I put the reminder notes in the desk', 'in 3 days I travel', 'remind me on Friday']) {
    const calls = s.w.brain.calls.length;
    await s.w.send(A, text);
    assert.equal(s.w.brain.calls.length, calls + 1, text);
  }
  assert.equal(s.rows().length, 1);
  assert.equal(s.rows()[0].due_at, s.rows()[0].set_at + 14 * DAY_MS, 'the reminder was not touched');
});

test('"remind me in 3 days" for the thing lent an hour ago or longer: not clear, so the model', async (t) => {
  const s = await setup(t);
  await s.lend();
  s.w.clock.t += 61 * MIN;
  const calls = s.w.brain.calls.length;
  await s.w.send(A, 'remind me in 3 days');
  assert.equal(s.w.brain.calls.length, calls + 1);
});

test('"no reminder" within 10 minutes of a lend cancels that reminder, later it switches them off, "remind me again" turns them on', async (t) => {
  const s = await setup(t, { items: ['Cordless drill', 'Ladder'] });
  await s.lend('Cordless drill');
  s.w.clock.t += 5 * MIN;
  const calls = s.w.brain.calls.length;
  const cancelled = await s.w.send(A, 'no reminder');
  assert.equal(s.textOf(cancelled), "Okay, I won't ask about the cordless drill.");
  assert.equal(s.rows().length, 0);
  assert.equal(remindersOff(s.w.db, s.member().id), false, 'only that one');
  s.w.clock.t += 14 * DAY_MS;
  await s.run();
  assert.equal(s.sent.length, 0);

  await s.lend('Ladder'); // lent again, and ignored for a quarter of an hour
  s.w.clock.t += 11 * MIN;
  const off = await s.w.send(A, 'stop reminding me');
  assert.match(s.textOf(off), /^Okay, I won't send you reminders\./);
  assert.equal(remindersOff(s.w.db, s.member().id), true);
  assert.equal(s.rows().length, 1, 'the row is still there, and is dropped when it comes due');
  s.w.clock.t += 14 * DAY_MS;
  await s.run();
  assert.equal(s.sent.length, 0);

  const quiet = await s.lend('Cordless drill', 'Tom');
  assert.equal(s.textOf(quiet), 'Noted, Tom has it.');
  const on = await s.w.send(A, 'remind me again');
  assert.equal(s.textOf(on), 'Okay, reminders are on again.');
  const loud = await s.lend('Ladder', 'Ana');
  assert.ok(s.textOf(loud).endsWith(LEND));
  assert.equal(s.w.brain.calls.length, calls + 3, 'only the three lends reached the model, not the commands');
});

test('"no reminder" within 48 hours of a reminder ends that loan: no second reminder', async (t) => {
  const s = await setup(t);
  const t0 = s.w.clock.t;
  await s.lend();
  s.w.clock.t = t0 + 14 * DAY_MS + 3 * MIN;
  await s.run();
  assert.equal(s.sent.length, 1);
  s.w.clock.t += 20 * HOUR;
  const r = await s.w.send(A, 'no reminder');
  assert.equal(s.textOf(r), "Okay, I won't ask about the cordless drill.");
  assert.equal(remindersOff(s.w.db, s.member().id), false);
  s.w.clock.t = t0 + 28 * DAY_MS + MIN;
  await s.run();
  assert.equal(s.sent.length, 1, 'no second reminder');

  // three days after a reminder it is "off" for the member
  const late = await setup(t);
  const l0 = late.w.clock.t;
  await late.lend();
  late.w.clock.t = l0 + 14 * DAY_MS + 3 * MIN;
  await late.run();
  late.w.clock.t += 3 * DAY_MS;
  const off = await late.w.send(A, 'keine Erinnerung');
  assert.match(late.textOf(off), /^Okay, ich schicke dir keine Erinnerungen mehr\./);
  assert.equal(remindersOff(late.w.db, late.member().id), true);
});

test('"remind me in 3 days" right after a reminder moves that loan (no lend in the last hour needed)', async (t) => {
  const s = await setup(t, { items: ['Cordless drill', 'Ladder'] });
  const t0 = s.w.clock.t;
  await s.lend('Cordless drill');
  s.w.clock.t = t0 + 14 * DAY_MS + 3 * MIN;
  await s.run();
  s.w.clock.t += 5 * HOUR;
  const r = await s.w.send(A, 'remind me in 3 days');
  assert.equal(s.textOf(r), "Okay, I'll ask you about the cordless drill in 3 days.");
  s.w.clock.t += 3 * DAY_MS + MIN;
  await s.run();
  assert.equal(s.sent.length, 2);
});

// ---- "yes" after a reminder ----

test('a "yes" hours after the reminder reaches the model with the question; so does "ok"; it ends when the thing is back', async (t) => {
  const s = await setup(t, { items: ['Cordless drill', 'Ladder'] });
  const t0 = s.w.clock.t;
  await s.lend('Cordless drill', 'Sam');
  await s.lend('Ladder', 'Ana');
  s.w.clock.t = t0 + 14 * DAY_MS + 3 * MIN;
  await s.run();
  assert.equal(s.sent.length, 1);

  s.w.clock.t += 5 * HOUR;
  const before = s.w.brain.calls.length;
  await s.w.send(A, 'yes');
  assert.equal(s.w.brain.calls.length, before + 1, 'a bare yes is an answer, not an acknowledgement');
  const input = s.w.brain.calls.at(-1);
  assert.equal(input.pending.kind, 'question');
  assert.deepEqual(Object.keys(input.pending.payload).sort(), ['asked', 'said']);
  assert.match(input.pending.payload.asked, /Cordless drill \(with Sam\)/);
  assert.match(input.pending.payload.asked, /Ladder \(with Ana\)/);

  s.w.clock.t += 15 * HOUR;
  await s.w.send(A, 'ok');
  assert.equal(s.w.brain.calls.length, before + 2, 'still open after 20 hours: "ok" is an answer too');

  await s.back('Cordless drill');
  await s.w.send(A, 'and the ladder?');
  assert.match(s.w.brain.calls.at(-1).pending.payload.asked, /^[^;]*Ladder \(with Ana\)[^;]*$/, 'the returned thing is not asked about any more');
  await s.back('Ladder');
  await s.w.send(A, 'hello again');
  assert.equal(s.w.brain.calls.at(-1).pending, undefined, 'nothing is open any more');
});

test('48 hours after the reminder the question is closed, and "ok" is an acknowledgement again', async (t) => {
  const s = await setup(t);
  const t0 = s.w.clock.t;
  await s.lend();
  s.w.clock.t = t0 + 14 * DAY_MS + 3 * MIN;
  await s.run();
  assert.ok(openReminderQuestion(s.w.db, s.member().id, s.w.clock.t + 47 * HOUR));
  assert.equal(openReminderQuestion(s.w.db, s.member().id, s.w.clock.t + 49 * HOUR), null);
  s.w.clock.t += 49 * HOUR;
  const calls = s.w.brain.calls.length;
  const r = await s.w.send(A, 'ok');
  assert.equal(r, null);
  assert.equal(s.w.brain.calls.length, calls);
});

// ---- who it is not for ----

test('the web sandbox: no reminder, no sentence, and the sentences are not read as commands', async (t) => {
  const s = await setup(t);
  const r = await s.lend('Cordless drill', 'Sam', {}, { service: 'web' });
  assert.equal(s.textOf(r), 'Noted, Sam has it.');
  assert.equal(s.rows().length, 0);
  const calls = s.w.brain.calls.length;
  await s.w.send(A, 'remind me in 3 days', { service: 'web' });
  await s.w.send(A, 'no reminder', { service: 'web' });
  assert.equal(s.w.brain.calls.length, calls + 2);
  assert.equal(remindersOff(s.w.db, s.member().id), false);
});

test('a message from a group chat is ignored by the agent as before, and makes no reminder', async (t) => {
  const s = await setup(t);
  const r = await handleInbound({ eventId: 'g1', chatId: 'chat_group', isGroup: true, sender: A, service: 'iMessage', text: 'Sam has the drill', media: [] }, s.w.deps);
  assert.equal(r, null);
  assert.equal(s.rows().length, 0);
});

// ---- what is stored, and what happens to it ----

test('forgetting everything, deleting a home and removing a member delete the reminders', async (t) => {
  const s = await setup(t);
  await s.lend();
  assert.equal(s.rows().length, 1);
  forgetAll(s.w.db, s.home());
  assert.equal(s.rows().length, 0);

  const d = await setup(t);
  await d.lend();
  d.w.db.prepare('INSERT INTO reminders_off (member_id, at) VALUES (?, 1)').run(d.member().id);
  deleteHome(d.w.db, d.home());
  assert.equal(d.rows().length, 0);
  assert.equal(d.w.db.prepare('SELECT COUNT(*) AS n FROM reminders_off').get().n, 0);

  const m = await setup(t);
  const code = (await import('../src/core/homes.js')).getHome(m.w.db, m.home()).invite_code;
  const joiner = createHomeFor(m.w.db, { senderHash: 'hash-joiner', chatId: 'chat-j', now: m.w.clock.t });
  const moved = joinHome(m.w.db, joiner.member.id, code, { now: m.w.clock.t });
  assert.ok(moved.ok);
  m.w.db
    .prepare('INSERT INTO reminders (home_id, item_id, member_id, held_since, due_at, set_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(m.home(), 'item-x', joiner.member.id, 1, 2, 1);
  assert.equal(m.rows().length, 1);
  assert.ok(removeMember(m.w.db, m.home(), joiner.member.id).ok);
  assert.equal(m.rows().length, 0);
});

test('the table holds ids and times only: no name, no thing, no chat id', async (t) => {
  const s = await setup(t);
  await s.lend('Cordless drill', 'Zorbaluna Quimby');
  const columns = s.w.db.prepare('PRAGMA table_info(reminders)').all().map((c) => c.name);
  assert.deepEqual(columns, ['id', 'home_id', 'item_id', 'member_id', 'held_since', 'due_at', 'set_at', 'kind', 'tries', 'sent_at']);
  const raw = JSON.stringify(s.rows()) + JSON.stringify(s.w.db.prepare('SELECT * FROM reminders_off').all());
  assert.ok(!/Zorbaluna|drill|chat_/i.test(raw), raw);
});

test('an older database gets the tables when it is opened', async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'remind-old-'));
  const file = path.join(dir, 'app.db');
  const old = openDb(file);
  old.exec('DROP TABLE reminders; DROP TABLE reminders_off;');
  old.close();
  const fresh = openDb(file);
  t.after(async () => {
    fresh.close();
    await rm(dir, { recursive: true, force: true });
  });
  const names = fresh.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
  assert.ok(names.includes('reminders') && names.includes('reminders_off'));
  assert.deepEqual(dueReminders(fresh, Date.now()), []);
});

// ---- minutes and hours ----

test('"remind me in 2 hours", "in 10 minutes" and friends: answered in code, in five languages, and sent at that time', async (t) => {
  const s = await setup(t);
  await s.lend();
  const calls = s.w.brain.calls.length;
  const cases = [
    ['remind me in 2 hours', "Okay, I'll ask you about the cordless drill in 2 hours.", 2 * HOUR],
    ['remind me in 10 minutes', "Okay, I'll ask you about the cordless drill in 10 minutes.", 10 * MIN],
    ['remind me about the drill in an hour', "Okay, I'll ask you about the cordless drill in 1 hour.", HOUR],
    ['ask me in 30 min', "Okay, I'll ask you about the cordless drill in 30 minutes.", 30 * MIN],
    ['remind me in 3h', "Okay, I'll ask you about the cordless drill in 3 hours.", 3 * HOUR],
    ['Erinnere mich in 2 Stunden', 'Okay, in 2 Stunden frage ich dich nach "Cordless drill".', 2 * HOUR],
    ['recuérdame en 10 minutos', 'Vale, te preguntaré por "Cordless drill" dentro de 10 minutos.', 10 * MIN],
    ['rappelle-moi dans une heure', "D'accord, je te redemanderai pour \"Cordless drill\" dans 1 heure.", HOUR],
    ['ذكرني بعد ساعتين', 'حسناً، سأسألك عن "Cordless drill" بعد ساعتين.', 2 * HOUR],
    ['ذكرني بعد 15 دقيقة', 'حسناً، سأسألك عن "Cordless drill" بعد 15 دقيقة.', 15 * MIN],
    ['remind me in 1 minute', "Okay, I'll ask you about the cordless drill in 1 minute.", MIN],
  ];
  for (const [text, expected, ms] of cases) {
    s.w.clock.t += MIN;
    const r = await s.w.send(A, text);
    assert.equal(s.textOf(r), expected, text);
    const waiting = s.rows().filter((x) => x.sent_at === null);
    assert.equal(waiting.length, 1, 'the new time replaces the old one');
    assert.equal(waiting[0].due_at, s.w.clock.t + ms, text);
  }
  assert.equal(s.w.brain.calls.length, calls, 'the model was never asked');
  s.w.clock.t += MIN - 1;
  assert.equal((await s.run()).sent, 0, 'not a second too early');
  s.w.clock.t += 1;
  assert.equal((await s.run()).sent, 1);
  assert.equal(s.sent.length, 1);
  assert.equal(
    s.sent[0].text,
    'Sam has the cordless drill. Back home yet? If so, just say yes. To stop these questions, reply "no reminder".',
    'lent a few minutes ago: no "for 1 day"',
  );
});

test('a reminder set in hours: the second one is still 14 days after the first, then never again', async (t) => {
  const s = await setup(t);
  await s.lend();
  s.w.clock.t += MIN;
  await s.w.send(A, 'remind me in 2 hours');
  const first = s.rows().find((r) => r.sent_at === null);
  s.w.clock.t = first.due_at + MIN;
  await s.run();
  assert.equal(s.sent.length, 1);
  const second = s.rows().find((r) => r.sent_at === null);
  assert.equal(second.kind, 2);
  assert.equal(second.due_at, first.due_at + 14 * DAY_MS, 'the same time of day, 14 days later');
  s.w.clock.t = second.due_at - MIN;
  await s.run();
  assert.equal(s.sent.length, 1, 'not before');
  s.w.clock.t = second.due_at + MIN;
  await s.run();
  assert.equal(s.sent.length, 2);
  assert.match(s.sent[1].text, /^Sam has had the cordless drill for 2 weeks\. Back home yet\?/, 'now it is a loan of 2 weeks');
  s.w.clock.t += 100 * DAY_MS;
  await s.run();
  assert.equal(s.sent.length, 2, 'never again');
  assert.equal(s.rows().filter((r) => r.sent_at === null).length, 0);
});

test('the length of the loan in the text: whole days from the day the thing was lent, not from the day the reminder was asked for', async (t) => {
  const s = await setup(t, { items: ['Cordless drill', 'Ladder'] });
  const t0 = s.w.clock.t;
  await s.lend('Cordless drill', 'Sam');
  s.w.clock.t = t0 + 3 * DAY_MS;
  await s.w.send(A, 'remind me about the drill in 5 hours');
  s.w.clock.t += 5 * HOUR + MIN;
  await s.run();
  assert.match(s.sent[0].text, /^Sam has had the cordless drill for 3 days\. Back home yet\?/);
  // 1 day 22 hours is "1 day": rounded down, and a day or more has the long form
  await s.lend('Ladder', 'Ana');
  s.w.clock.t += DAY_MS + 20 * HOUR;
  await s.w.send(A, 'remind me about the ladder in 2 hours');
  s.w.clock.t += 2 * HOUR + MIN;
  await s.run();
  assert.match(s.sent[1].text, /^Ana has had the ladder for 1 day\. Back home yet\?/);
});

test('several things due in the same run, one lent an hour ago: one list, and the short one has no length', async (t) => {
  const s = await setup(t, { items: ['Cordless drill', 'Ladder'] });
  const t0 = s.w.clock.t;
  await s.lend('Cordless drill', 'Sam'); // its first reminder is due at t0 + 14 days
  s.w.clock.t = t0 + 14 * DAY_MS - HOUR;
  await s.lend('Ladder', 'Ana');
  await s.w.send(A, 'remind me in 60 minutes'); // the ladder, at the very time the drill is due
  assert.deepEqual(
    s.rows().map((r) => r.due_at),
    [t0 + 14 * DAY_MS, t0 + 14 * DAY_MS],
  );
  s.w.clock.t = t0 + 14 * DAY_MS + MIN;
  await s.run();
  assert.equal(s.sent.length, 1, 'one message');
  assert.equal(
    s.sent[0].text,
    'A few things are still out:\n- Cordless drill, with Sam (2 weeks)\n- Ladder, with Ana\nIs any of them back? Just tell me which. To stop these questions, reply "no reminder".',
  );
});

test('a reminder set in minutes or hours that was missed by more than 2 hours waits for the same time of day on the next day', async (t) => {
  const s = await setup(t);
  await s.lend();
  s.w.clock.t += MIN;
  await s.w.send(A, 'remind me in 10 minutes');
  const due = s.rows().find((r) => r.sent_at === null).due_at;
  s.w.clock.t = due + 3 * HOUR; // the server was down
  const late = await s.run();
  assert.deepEqual([late.sent, late.moved], [0, 1]);
  assert.equal(s.sent.length, 0);
  assert.equal(s.rows().find((r) => r.sent_at === null).due_at, due + DAY_MS, 'the same time of day, a day later');
  s.w.clock.t = due + DAY_MS + MIN;
  await s.run();
  assert.equal(s.sent.length, 1);
  // and one that is missed by less than 2 hours goes at once
  await s.lend('Cordless drill', 'Ana');
  s.w.clock.t += MIN;
  await s.w.send(A, 'remind me in 10 minutes');
  s.w.clock.t += 10 * MIN + 119 * MIN;
  await s.run();
  assert.equal(s.sent.length, 2, 'missed by 119 minutes: still sent');
});

test('seconds, half an hour and a sentence with more in it are not read: the model gets them as before', async (t) => {
  const s = await setup(t);
  await s.lend();
  for (const text of ['remind me in 10 seconds', 'remind me in half an hour', 'remind me in 2 hours to call Sam', 'remind me in 0 minutes', 'remind me in 184 days']) {
    const calls = s.w.brain.calls.length;
    s.w.clock.t += MIN;
    await s.w.send(A, text);
    assert.equal(s.w.brain.calls.length, calls + 1, text);
  }
  assert.equal(s.rows().filter((r) => r.sent_at === null).length, 1, 'the first reminder of the lend is untouched');
  assert.equal(s.rows().find((r) => r.sent_at === null).due_at - s.rows()[0].set_at, 14 * DAY_MS);
});

test('"no reminder" right after "remind me in 10 minutes" cancels that reminder', async (t) => {
  const s = await setup(t);
  await s.lend();
  s.w.clock.t += MIN;
  await s.w.send(A, 'remind me in 10 minutes');
  s.w.clock.t += MIN;
  const r = await s.w.send(A, 'no reminder');
  assert.equal(s.textOf(r), "Okay, I won't ask about the cordless drill.");
  assert.equal(s.rows().length, 0);
  s.w.clock.t += 20 * MIN;
  await s.run();
  assert.equal(s.sent.length, 0);
});

// ---- the timer ----

test('startReminders runs once now and then on a timer that does not keep the process alive, and never twice at once', async () => {
  const db = openDb(':memory:');
  const timers = [];
  let unref = 0;
  let runs = 0;
  let gate;
  const slow = new Promise((resolve) => (gate = resolve));
  const { home, member } = createHomeFor(db, { senderHash: 'h1', chatId: 'chat-1', now: 1_000 });
  const item = addItems(db, { home: home.id, member: member.id, place: 'shelf', items: [{ name: 'Drill' }], now: 1_000 }).items[0];
  setHolder(db, { home: home.id, member: member.id, itemId: item.id, holder: 'Sam', now: 2_000 });
  db.prepare('INSERT INTO reminders (home_id, item_id, member_id, held_since, due_at, set_at) VALUES (?, ?, ?, ?, ?, ?)').run(home.id, item.id, member.id, 2_000, 5_000, 2_000);
  const started = startReminders({
    db,
    send: () => slow,
    everyMs: 123,
    now: () => (runs++, 6_000),
    log: () => {},
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return { unref: () => unref++ };
    },
    clearTimer: () => timers.push('cleared'),
  });
  assert.equal(timers[0].ms, 123);
  assert.equal(unref, 1);
  assert.equal(runs, 1, 'it ran once at the start');
  timers[0].fn(); // the next round comes while the first one is still sending
  assert.equal(runs, 1, 'and does not start a second one');
  gate();
  await started.done;
  timers[0].fn();
  assert.equal(runs, 2, 'when the first is over the next round runs');
  started.stop();
  assert.equal(timers.at(-1), 'cleared');
});

test('the timer runs every minute by default', () => {
  assert.equal(REMINDERS_EVERY_MS, 60_000);
  const timers = [];
  const db = openDb(':memory:');
  const started = startReminders({
    db,
    send: async () => {},
    log: () => {},
    setTimer: (fn, ms) => {
      timers.push(ms);
      return { unref() {} };
    },
    clearTimer: () => {},
  });
  assert.deepEqual(timers, [60_000]);
  started.stop();
});

test('a run with nothing due is one indexed query and no log line', async () => {
  const db = openDb(':memory:');
  const { home, member } = createHomeFor(db, { senderHash: 'h1', chatId: 'chat-1', now: 1_000 });
  const item = addItems(db, { home: home.id, member: member.id, place: 'shelf', items: [{ name: 'Drill' }], now: 1_000 }).items[0];
  setHolder(db, { home: home.id, member: member.id, itemId: item.id, holder: 'Sam', now: 2_000 });
  const insert = db.prepare('INSERT INTO reminders (home_id, item_id, member_id, held_since, due_at, set_at, sent_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
  for (let i = 0; i < 50; i++) insert.run(home.id, item.id, member.id, 2_000, 3_000 + i, 2_000, 3_000 + i); // old, sent: not in the way
  insert.run(home.id, item.id, member.id, 2_000, 900_000, 2_000, null); // waiting, but not due
  const seen = [];
  const counted = { prepare: (sql) => (seen.push(sql), db.prepare(sql)) };
  const logs = [];
  const out = await sendDueReminders({
    db: counted,
    send: async () => assert.fail('nothing is due'),
    now: 100_000,
    log: (line) => logs.push(line),
  });
  assert.deepEqual(out, { sent: 0, dropped: 0, moved: 0, retry: 0, failed: 0 });
  assert.equal(seen.length, 1, 'one statement');
  assert.deepEqual(logs, [], 'no log line');
  const plan = db.prepare(`EXPLAIN QUERY PLAN ${seen[0]}`).all(100_000).map((r) => r.detail).join(' | ');
  assert.match(plan, /USING (?:COVERING )?INDEX reminders_due/, plan);
  assert.doesNotMatch(plan, /SCAN|TEMP B-TREE/, plan);
  const index = db.prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'reminders_due'").get().sql;
  assert.match(index, /WHERE\s+sent_at\s+IS\s+NULL/i, 'only what waits is in the index, so the sent rows (kept for 48 hours and more) never slow the timer down');
});
