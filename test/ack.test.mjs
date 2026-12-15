// Acknowledgements ("ok", "thanks", a thumbs up): no model call, no reply, unless the app is waiting for an answer.
// The word list (src/core/ack.js) and the agent path (src/agent.js). Fake brain and media, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ACK_PHRASE_ENTRIES, ACK_WORD_ENTRIES, isAcknowledgement } from '../src/core/ack.js';
import { setPending } from '../src/core/items.js';
import { createDemoSandbox, DEMO_ACK } from '../src/demo.js';
import { makeWorld, fakeBrain, decision, chatIdFor, homeCodeOfChat, memberRowByChat } from './helpers.mjs';

const A = '+10000000001';
const B = '+10000000002';

test('whole-message acknowledgements in five languages, with emoji and small spelling differences', () => {
  const yes = [
    'ok', 'OK', 'Okay!', 'okkkk', 'o.k.', 'k', 'kk', 'Thanks', 'thanks!!', 'thankssss', 'Thank you', 'thank you so much', 'Thanks a lot!',
    'thx', 'ty', 'ok thanks', 'ok, thanks!', 'Cool', 'great', 'got it', 'sounds good', 'no problem', 'perfect', 'nice',
    '👍', '👍🏽', '👍👍', '❤️', '🙏', '🙌', '😊', 'ok 👍', 'Thanks 🙏', 'Danke!!! 🙏',
    'danke', 'Danke schön!', 'Vielen Dank', 'Danke dir', 'dankeschön', 'alles klar', 'super', 'prima', 'okidoki',
    'gracias', 'Muchas gracias!', 'muchísimas gracias', 'vale', 'de acuerdo', 'perfecto', 'genial', 'listo',
    'merci', 'Merci beaucoup', "d'accord", 'd’accord', 'très bien', 'parfait', 'génial', 'nickel',
  ];
  for (const text of yes) assert.equal(isAcknowledgement(text), true, `"${text}" is an acknowledgement`);
});

test('every Arabic entry of the word lists is accepted, also with marks and a stretching line, and not with more words', () => {
  // The Arabic words are read from the lists themselves, so this test holds no Arabic text of its own.
  const arabic = [...ACK_WORD_ENTRIES, ...ACK_PHRASE_ENTRIES].filter((entry) => /\p{Script=Arabic}/u.test(entry));
  assert.ok(arabic.length >= 20, 'the Arabic lists are not empty');
  for (const entry of arabic) {
    assert.equal(isAcknowledgement(entry), true, `"${entry}"`);
    const [first, ...rest] = [...entry];
    assert.equal(isAcknowledgement(`${first}\u064E\u0640${rest.join('')}`), true, 'a vowel mark and a tatweel do not matter');
    assert.equal(isAcknowledgement(`${entry}\u061F`), false, 'an Arabic question mark');
    assert.equal(isAcknowledgement(`${entry} the keys are in the drawer`), false, 'more words');
  }
});

test('anything with content, a question, a command or a number is not an acknowledgement', () => {
  const no = [
    '', '   ', 'ok the keys are in the drawer', 'thanks, where is the drill?', 'ok?', 'thanks?', 'ok 7', 'okay but wait',
    'hello', 'hi', 'where are the keys', 'the box is in the garage', 'thanks the passport is in the safe',
    'danke, wo ist der Bohrer?', 'Schlüssel sind in der Schublade', 'gracias, las llaves están en el cajón',
    'merci les clés sont dans le tiroir', 'undo', 'dashboard', 'JOIN MAPLE-42', '1234',
    'yes', 'no', 'sure', 'nope', '📦', '🤔', '❓', '🔑', 'ok 🔑',
    'thank you for the photo of the box in the attic and all the other things I did not mention',
    null, undefined,
  ];
  for (const text of no) assert.equal(isAcknowledgement(text), false, `"${text}" is not an acknowledgement`);
});

// ---- the agent: no model call, no reply ----

test('a member who says ok, thanks or sends a thumbs up gets no reply and no model call', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ reply: 'You are welcome', actions: [{ type: 'none' }] });
  const before = w.brain.calls.length;
  for (const text of ['ok', 'Thanks!', '👍', 'danke', 'gracias', 'merci']) {
    assert.equal(await w.send(A, text), null, `"${text}" gets no reply`);
  }
  assert.equal(w.brain.calls.length, before, 'the model was never called');
  await w.cleanup();
});

test('"ok the keys are in the drawer" is a normal message: the brain is called and answers', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ reply: 'Saved: the keys are in the drawer.', actions: [{ type: 'add_items', place: 'drawer', use_photo: false, items: [{ name: 'keys' }] }] });
  const r = await w.send(A, 'ok the keys are in the drawer');
  assert.match(r.summary, /Saved/);
  assert.equal(w.brain.calls.length, 1);
  await w.cleanup();
});

test('an open question for this member makes "ok" a normal message', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  const member = memberRowByChat(w.db, chatIdFor(A));
  setPending(w.db, member.id, 'need_place', { items: [{ name: 'umbrella' }], photoId: null }, w.clock.t);
  w.brain.next = decision({ reply: 'Where did you put the umbrella?', actions: [{ type: 'none' }] });
  const r = await w.send(A, 'ok');
  assert.ok(r, 'a reply came');
  assert.equal(w.brain.calls.length, 1, 'the brain saw the message');
  await w.cleanup();
});

test('"ok" after "forget everything" is not an acknowledgement: it cancels the question and is answered', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ reply: 'Sure.', actions: [{ type: 'forget_all_request' }] });
  const asked = await w.send(A, 'forget everything');
  assert.match(asked.summary, /YES/);
  w.brain.next = decision({ reply: 'Okay.', actions: [{ type: 'none' }] });
  const r = await w.send(A, 'ok');
  assert.ok(r, 'the member gets an answer, the question is not left hanging');
  const stillThere = w.db.prepare('SELECT COUNT(*) AS n FROM pending').get().n;
  assert.equal(stillThere, 0, 'the question was cancelled by the message');
  await w.cleanup();
});

test('a member waiting for the owner\'s code who says ok is answered normally', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  await w.send(B, 'START');
  const code = homeCodeOfChat(w.db, chatIdFor(A));
  await w.send(B, `JOIN ${code}`); // B is now waiting for the 4 digits
  w.brain.next = decision({ reply: 'Waiting for the code.', actions: [{ type: 'none' }] });
  const before = w.brain.calls.length;
  const r = await w.send(B, 'ok');
  assert.ok(r, 'a reply came');
  assert.equal(w.brain.calls.length, before + 1);
  // and a member with no open question stays silent
  assert.equal(await w.send(A, 'ok'), null);
  await w.cleanup();
});

test('a photo with "ok" as its caption is a photo message, not an acknowledgement', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ reply: 'Where did you put it?', actions: [{ type: 'need_place', items: [{ name: 'box' }] }] });
  const r = await w.send(A, 'ok', w.photo());
  assert.ok(r);
  assert.equal(w.brain.calls.length, 1);
  await w.cleanup();
});

test('the first message from an unknown sender is never silenced: "ok" still starts a home', async () => {
  const w = await makeWorld();
  w.brain.next = decision({ reply: 'Hi there', actions: [{ type: 'none' }] });
  const r = await w.send(A, 'ok');
  assert.ok(r, 'a first message always gets an answer');
  assert.match(r.summary, /JOIN /, 'with the welcome line');
  await w.cleanup();
});

test('the web demo has no silence: an acknowledgement gets a thumbs up', async () => {
  const brain = fakeBrain();
  const sandbox = createDemoSandbox({ brain });
  brain.next = decision({ reply: 'unused', actions: [{ type: 'none' }] });
  const out = await sandbox.reply({ text: 'thanks', session: 'session-abcdef12' });
  assert.equal(out.reply, DEMO_ACK);
  assert.equal(brain.calls.length, 0, 'no model call');
  const asked = await sandbox.reply({ text: 'where are the keys?', session: 'session-abcdef12' });
  assert.notEqual(asked.reply, DEMO_ACK, 'a real message is answered as before');
});
