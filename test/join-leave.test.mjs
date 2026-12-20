// Joining another home must not orphan the old one without a word (review item B1): a person who is the only member of a
// home with saved things is asked YES or NO before the join request goes to the other owner. Agent level: fake brain,
// no network. `npm run test:encrypted` runs all of it against a database with a key.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COPY } from '../src/agent.js';
import { getPending } from '../src/core/items.js';
import { approveJoinRequest, requestJoin } from '../src/core/joins.js';
import { moveMemberToHome } from '../src/core/homes.js';
import { createVoice, VOICE_COPY } from '../src/voice.js';
import { chatIdFor, decision, homeCodeOfChat, makeWorld, memberRowByChat } from './helpers.mjs';
import { m4aBytes, voicePart } from './voice-fake.mjs';
import { handleInbound } from '../src/agent.js';

const A = '+10000000001'; // owner of the home that is joined
const B = '+10000000002'; // the one who wants to leave their own home
const C = '+10000000003';
const MIN = 60 * 1000;

const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const memberOf = (w, sender) => memberRowByChat(w.db, chatIdFor(sender));
const requests = (w) => w.db.prepare('SELECT * FROM join_requests ORDER BY created_at, rowid').all();
const textOf = (reply) => reply.parts[0].value;
const pinOf = (reply) => /\b(\d{4})\b/.exec(reply.notify[0].parts[0].value)[1];
const add = (place, ...names) => ({ type: 'add_items', place, use_photo: false, items: names.map((name) => ({ name })) });

/** A is the owner of a home, B starts a home of their own and saves `saved` things in it. */
async function twoHomes(t, saved = ['drill', 'tent']) {
  const w = await makeWorld();
  t.after(w.cleanup);
  await w.send(A, 'START');
  await w.send(B, 'START');
  if (saved.length) {
    w.brain.next = decision({ reply: 'Saved.', actions: [add('garage', ...saved)] });
    await w.send(B, `${saved.join(' and ')} in the garage`);
  }
  return { w, code: homeCodeOfChat(w.db, chatIdFor(A)), oldHome: memberOf(w, B).home_id };
}

test('B1: the only member of a home with saved things is asked to confirm before the request is sent', async (t) => {
  const { w, code, oldHome } = await twoHomes(t);
  const calls = w.brain.calls.length;
  const r = await w.send(B, `JOIN ${code}`);
  assert.equal(textOf(r), COPY.joinLeaveAsk.en(2));
  assert.match(textOf(r), /2 things/);
  assert.match(textOf(r), /nobody else can reach them/);
  assert.match(textOf(r), /Reply YES to continue/);
  assert.equal(r.notify, undefined, 'the owner of the other home is not asked yet');
  assert.equal(requests(w).length, 0, 'no join request exists yet');
  assert.equal(memberOf(w, B).home_id, oldHome, 'B has not moved');
  assert.equal(getPending(w.db, memberOf(w, B).id, w.clock.t)?.kind, 'confirm_forget', 'the same question state as "forget everything"');
  assert.equal(w.brain.calls.length, calls, 'no model call');
});

test('B1: one saved thing is said in the singular', async (t) => {
  const { w, code } = await twoHomes(t, ['drill']);
  const r = await w.send(B, `JOIN ${code}`);
  assert.equal(textOf(r), COPY.joinLeaveAsk.en(1));
  assert.match(textOf(r), /1 thing saved/);
  assert.doesNotMatch(textOf(r), /1 things/);
});

test('B1: YES sends the request to the owner, the PIN joins, and the old things stay in the old home as the question said', async (t) => {
  const { w, code, oldHome } = await twoHomes(t);
  await w.send(B, `JOIN ${code}`);
  const asked = await w.send(B, 'yes');
  assert.match(textOf(asked), /asked the owner of that home/);
  assert.equal(asked.notify.length, 1);
  assert.equal(asked.notify[0].chatId, chatIdFor(A));
  assert.equal(requests(w).length, 1);
  assert.equal(getPending(w.db, memberOf(w, B).id, w.clock.t), null, 'the question is closed');
  assert.equal(memberOf(w, B).home_id, oldHome, 'still not moved: the owner has to approve');

  const done = await w.send(B, pinOf(asked));
  assert.match(textOf(done), /You're in!/);
  assert.equal(memberOf(w, B).home_id, memberOf(w, A).home_id);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM items WHERE home_id = ?').get(oldHome).n, 2, 'the things were not touched');
});

test('B1: NO cancels with a short line and leaves everything as it was', async (t) => {
  const { w, code, oldHome } = await twoHomes(t);
  await w.send(B, `JOIN ${code}`);
  const r = await w.send(B, 'no');
  assert.equal(textOf(r), COPY.joinLeaveCancelled.en);
  assert.equal(requests(w).length, 0);
  assert.equal(memberOf(w, B).home_id, oldHome);
  assert.equal(getPending(w.db, memberOf(w, B).id, w.clock.t), null);
  // a later YES is not a join: nothing waits for it
  w.brain.next = decision({ reply: 'OK, nothing to confirm.' });
  const later = await w.send(B, 'yes');
  assert.equal(textOf(later), 'OK, nothing to confirm.');
  assert.equal(requests(w).length, 0);
});

test('B1: any other reply cancels the question and is answered as a normal message', async (t) => {
  const { w, code, oldHome } = await twoHomes(t);
  await w.send(B, `JOIN ${code}`);
  w.brain.next = decision({ reply: 'The drill is in the garage.' });
  const r = await w.send(B, 'where is the drill?');
  assert.equal(textOf(r), 'The drill is in the garage.');
  assert.equal(requests(w).length, 0);
  assert.equal(memberOf(w, B).home_id, oldHome);
  assert.equal(getPending(w.db, memberOf(w, B).id, w.clock.t), null);
  // a typed code is not taken as the answer either
  await w.send(B, `JOIN ${code}`);
  const again = await w.send(B, `JOIN ${code}`);
  assert.equal(textOf(again), COPY.joinLeaveAsk.en(2), 'the same JOIN asks again instead of going through');
  assert.equal(requests(w).length, 0);
});

test('B1: the question runs out with the other open questions: a late YES is an ordinary message', async (t) => {
  const { w, code } = await twoHomes(t);
  await w.send(B, `JOIN ${code}`);
  w.clock.t += 31 * MIN;
  w.brain.next = decision({ reply: 'Nothing to confirm.' });
  const r = await w.send(B, 'yes');
  assert.equal(textOf(r), 'Nothing to confirm.');
  assert.equal(requests(w).length, 0);
});

test('B1: the question is asked in the language of the message', async (t) => {
  const { w, code } = await twoHomes(t);
  const en = await w.send(B, `JOIN ${code}`);
  assert.equal(textOf(en), COPY.joinLeaveAsk.en(2), 'English by default');
  w.db.prepare('UPDATE members SET preferred_lang = ?').run('de');
  const r = await w.send(B, `JOIN ${code}`);
  assert.equal(textOf(r), COPY.joinLeaveAsk.de(2));
  const no = await w.send(B, 'Nein');
  assert.equal(textOf(no), COPY.joinLeaveCancelled.de);
});

test('B1: a member of a home with other people joins exactly as before', async (t) => {
  const w = await makeWorld();
  t.after(w.cleanup);
  await w.send(A, 'START');
  await w.send(B, 'START');
  w.brain.next = decision({ reply: 'Saved.', actions: [add('garage', 'drill')] });
  await w.send(B, 'drill in the garage');
  // C is let into B's home: B's home now has two people
  const codeB = homeCodeOfChat(w.db, chatIdFor(B));
  const askedC = await w.send(C, `JOIN ${codeB}`);
  await w.send(C, pinOf(askedC));
  assert.equal(memberOf(w, C).home_id, memberOf(w, B).home_id);

  const r = await w.send(C, `JOIN ${homeCodeOfChat(w.db, chatIdFor(A))}`);
  assert.match(textOf(r), /asked the owner of that home/, 'no question for C: B and the things stay reachable');
  assert.equal(r.notify.length, 1);
  // and the owner B of that home who leaves is the same case
  const owner = await w.send(B, `JOIN ${homeCodeOfChat(w.db, chatIdFor(A))}`);
  assert.match(textOf(owner), /asked the owner of that home/);
});

test('B1: a person with an empty home joins exactly as before, and the empty home goes', async (t) => {
  const { w, code } = await twoHomes(t, []);
  const r = await w.send(B, `JOIN ${code}`);
  assert.match(textOf(r), /asked the owner of that home/);
  const done = await w.send(B, pinOf(r));
  assert.match(textOf(done), /You're in!/);
  assert.equal(count(w.db, 'homes'), 1);
});

test('B1: things that were deleted do not count as saved', async (t) => {
  const { w, code } = await twoHomes(t, ['drill']);
  w.db.prepare('UPDATE items SET deleted_at = ?').run(w.clock.t);
  const r = await w.send(B, `JOIN ${code}`);
  assert.match(textOf(r), /asked the owner of that home/);
});

test('B1: a wrong code, a refused request and an old request do not start the question', async (t) => {
  const { w, code } = await twoHomes(t);
  const wrong = await w.send(B, 'JOIN NOPE-99');
  assert.equal(textOf(wrong), COPY.badCode.en);
  assert.equal(getPending(w.db, memberOf(w, B).id, w.clock.t), null);
  const own = await w.send(B, `JOIN ${homeCodeOfChat(w.db, chatIdFor(B))}`);
  assert.equal(textOf(own), COPY.alreadyIn.en, 'their own home: nothing to leave');
  assert.equal(getPending(w.db, memberOf(w, B).id, w.clock.t), null);
  assert.ok(code);
});

test('B1: the core function asks too, and only a caller that says so skips the question', async (t) => {
  const { w, code } = await twoHomes(t);
  const member = memberOf(w, B);
  const first = requestJoin(w.db, { member, code, now: w.clock.t });
  assert.equal(first.status, 'confirm_leave');
  assert.equal(first.left, 2);
  assert.equal(requests(w).length, 0);
  const second = requestJoin(w.db, { member, code, now: w.clock.t, leaveBehindOk: true });
  assert.equal(second.status, 'created');
  assert.equal(requests(w).length, 1);
});

test('B1: a trusted caller can still move a member directly (tests and tools)', async (t) => {
  const { w, code, oldHome } = await twoHomes(t);
  const target = w.db.prepare('SELECT * FROM homes WHERE invite_code = ?').get(code);
  const moved = moveMemberToHome(w.db, memberOf(w, B), target, { now: w.clock.t });
  assert.equal(moved.ok, true);
  assert.equal(memberOf(w, B).home_id, target.id);
  assert.equal(count(w.db, 'items'), 2);
  assert.ok(oldHome);
});

test('B1: things saved after the request was sent block the approval (PIN) and the person has to ask again', async (t) => {
  const { w, code, oldHome } = await twoHomes(t, []);
  const asked = await w.send(B, `JOIN ${code}`);
  assert.match(textOf(asked), /asked the owner/);
  w.clock.t += MIN;
  w.brain.next = decision({ reply: 'Saved.', actions: [add('shed', 'spade')] });
  await w.send(B, 'spade in the shed');
  w.clock.t += MIN;
  const late = await w.send(B, pinOf(asked));
  assert.equal(textOf(late), COPY.joinExpired.en, 'not moved: the spade would have been left behind');
  assert.equal(memberOf(w, B).home_id, oldHome);
  assert.equal(requests(w)[0].status, 'expired');
  const again = await w.send(B, `JOIN ${code}`);
  assert.equal(textOf(again), COPY.joinLeaveAsk.en(1), 'asking again shows the question with the new count');
});

test('B1: the owner approving from the dashboard cannot orphan things saved after the request', async (t) => {
  const { w, code, oldHome } = await twoHomes(t, []);
  await w.send(B, `JOIN ${code}`);
  const request = requests(w)[0];
  w.clock.t += MIN;
  w.brain.next = decision({ reply: 'Saved.', actions: [add('shed', 'spade')] });
  await w.send(B, 'spade in the shed');
  w.clock.t += MIN;
  const home = memberOf(w, A).home_id;
  const done = approveJoinRequest(w.db, { homeId: home, requestId: request.id, now: w.clock.t });
  assert.equal(done.ok, false);
  assert.equal(memberOf(w, B).home_id, oldHome);
  assert.equal(requests(w)[0].status, 'expired');
});

test('B1: things saved before the person said YES do not block the approval', async (t) => {
  const { w, code } = await twoHomes(t);
  await w.send(B, `JOIN ${code}`);
  w.clock.t += MIN;
  const asked = await w.send(B, 'yes');
  w.clock.t += MIN;
  const done = await w.send(B, pinOf(asked));
  assert.match(textOf(done), /You're in!/);
});

test('B1: a spoken yes to the join question is not taken, and the person is told to type it', async (t) => {
  const { w, code, oldHome } = await twoHomes(t);
  const state = { heard: 'Yes.' };
  const transcriber = { configured: () => true, transcribe: async () => ({ text: state.heard, audioSeconds: 2, proof: { readyMs: 400, runMs: 1000 } }) };
  const voice = createVoice({ transcriber, db: w.db, env: {}, download: async () => m4aBytes(), now: () => w.clock.t, log: () => {} });
  await w.send(B, `JOIN ${code}`);
  const msg = { eventId: 'evt_voice', chatId: chatIdFor(B), isGroup: false, sender: B, service: 'iMessage', text: '', media: [voicePart('a1')] };
  voice.prefetch(msg);
  const r = await voice.handle(msg, (m) => handleInbound(m, w.deps));
  assert.equal(r.parts[0].value, VOICE_COPY.typeYesJoin.en);
  assert.doesNotMatch(r.parts[0].value, /delete/i, 'it must not talk about deleting everything');
  assert.equal(requests(w).length, 0);
  assert.equal(memberOf(w, B).home_id, oldHome);
  assert.equal(getPending(w.db, memberOf(w, B).id, w.clock.t)?.kind, 'confirm_forget', 'the question stays open for a typed YES');
});
