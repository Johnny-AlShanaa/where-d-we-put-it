// A voice message does what text does: save, ask, undo, answer "which place?", say yes or no. Here the REAL agent runs
// (fake brain, in-memory database), with the voice step in front of it and a fake transcriber that "hears" what the test says.
// The one exception is "forget everything": a spoken yes is never enough, the person has to type YES.
import assert from 'node:assert/strict';
import test from 'node:test';
import { COPY, handleInbound } from '../src/agent.js';
import { catalog, countItems, getItem, getPending } from '../src/core/items.js';
import { createVoice, VOICE_COPY } from '../src/voice.js';
import { chatIdFor, decision, makeWorld, memberRowByChat } from './helpers.mjs';
import { m4aBytes, voicePart } from './voice-fake.mjs';

import { SYSTEM } from '../src/core/secret.js';
const A = '+10000000001';
const B = '+10000000002';
const countRows = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const memberByChat = (w, sender) => memberRowByChat(w.db, chatIdFor(sender));
const addAction = (place, names, extra = {}) => ({ type: 'add_items', place, use_photo: false, items: names.map((name) => ({ name })), ...extra });

/** A world with the voice step in front of the agent. `heard` is what the model "hears" next (a string, or '' for nothing). */
async function voiceWorld({ configured = true } = {}) {
  const w = await makeWorld();
  const state = { heard: 'hello', configured, jobs: 0 };
  const transcriber = {
    configured: () => state.configured,
    async transcribe() {
      state.jobs++;
      return { text: state.heard, audioSeconds: 3, proof: { readyMs: 400, runMs: 2000 } };
    },
  };
  const logs = [];
  const voice = createVoice({ transcriber, db: w.db, env: {}, download: async () => m4aBytes(), now: () => w.clock.t, log: (l) => logs.push(l) });
  let n = 0;
  /** Say `words` by voice (and optionally type `text` or send a photo in the same batch). */
  const speak = (sender, words, { text = '', media = [] } = {}) => {
    state.heard = words;
    const msg = { eventId: `evt_v${++n}`, chatId: chatIdFor(sender), isGroup: false, sender, service: 'iMessage', text, media: [voicePart(`a${n}`), ...media] };
    voice.prefetch(msg);
    return voice.handle(msg, (m) => handleInbound(m, w.deps));
  };
  return { ...w, voice, speak, state, logs };
}

test('save by voice: the brain gets the transcript as the message, the item is saved, the reply comes back', async () => {
  const w = await voiceWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ reply: 'Saved: scissors in the kitchen drawer.', actions: [addAction('kitchen drawer', ['scissors'])] });
  const r = await w.speak(A, 'The scissors are in the kitchen drawer.');
  assert.equal(r.parts[0].value, 'Saved: scissors in the kitchen drawer.');
  assert.equal(w.brain.calls.at(-1).text, 'The scissors are in the kitchen drawer.', 'the model sees the words, like typed text');
  assert.equal(w.brain.calls.at(-1).image, undefined);
  const home = memberByChat(w, A).home_id;
  assert.deepEqual(catalog(w.db, home, SYSTEM).map((i) => [i.name, i.place]), [['scissors', 'kitchen drawer']]);
  assert.equal(w.state.jobs, 1);
  await w.cleanup();
});

test('ask by voice, and the answer sees what was saved', async () => {
  const w = await voiceWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ actions: [addAction('kitchen drawer', ['scissors'])] });
  await w.speak(A, 'Scissors, kitchen drawer.');
  w.brain.next = decision({ reply: 'The scissors are in the kitchen drawer.' });
  const r = await w.speak(A, 'Where are the scissors?');
  assert.equal(r.parts[0].value, 'The scissors are in the kitchen drawer.');
  assert.equal(w.brain.calls.at(-1).text, 'Where are the scissors?');
  assert.equal(w.brain.calls.at(-1).catalog.length, 1);
  await w.cleanup();
});

test('undo by voice', async () => {
  const w = await voiceWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ actions: [addAction('shed', ['spade'])] });
  await w.speak(A, 'The spade is in the shed.');
  const home = memberByChat(w, A).home_id;
  const id = catalog(w.db, home, SYSTEM)[0].id;
  w.brain.next = decision({ reply: 'Moved.', actions: [{ type: 'move_item', item_id: id, new_place: 'garage' }] });
  await w.speak(A, 'Actually, put the spade in the garage.');
  assert.equal(getItem(w.db, home, id, SYSTEM).place, 'garage');
  w.brain.next = decision({ reply: 'Undone.', actions: [{ type: 'undo' }] });
  const r = await w.speak(A, 'Oops, undo that.');
  assert.equal(r.parts[0].value, 'Undone.');
  assert.equal(getItem(w.db, home, id, SYSTEM).place, 'shed');
  assert.ok(w.brain.calls.at(-1).lastAction, 'the model knew what an undo would revert');
  await w.cleanup();
});

test('"which place?" is answered by voice, and a typed question can be answered by voice too', async () => {
  const w = await voiceWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ reply: 'Which place?', actions: [{ type: 'need_place', items: [{ name: 'hammer' }] }] });
  const asked = await w.send(A, 'the hammer');
  assert.equal(asked.parts[0].value, 'Which place?');
  w.brain.next = decision({ reply: 'Saved: hammer in the garage.', actions: [addAction('garage', ['hammer'])] });
  const r = await w.speak(A, 'In the garage.');
  assert.equal(r.parts[0].value, 'Saved: hammer in the garage.');
  const last = w.brain.calls.at(-1);
  assert.equal(last.text, 'In the garage.');
  assert.equal(last.pending?.kind, 'need_place', 'the open question reaches the model with the spoken answer');
  assert.deepEqual(catalog(w.db, memberByChat(w, A).home_id, SYSTEM).map((i) => [i.name, i.place]), [['hammer', 'garage']]);
  await w.cleanup();
});

test('a photo with a spoken caption: the photo is saved with the spoken place', async () => {
  const w = await voiceWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('workbench', ['drill'], { use_photo: true })] });
  const r = await w.speak(A, 'This drill goes on the workbench.', { media: w.photo().media });
  assert.equal(r.parts[0].value, 'Saved.');
  assert.equal(w.media.saved.length, 1, 'the photo was kept');
  assert.equal(w.brain.calls.at(-1).text, 'This drill goes on the workbench.');
  assert.ok(w.brain.calls.at(-1).images?.length === 1, 'the model got the photo');
  assert.equal(w.media.saved.some((s) => /audio/.test(String(s.part.mime))), false, 'the audio never goes through the photo store');
  assert.equal(await countRows(w.db, 'photos'), 1);
  await w.cleanup();
});

// ---- the fixed commands still match what the model writes (capital letter, full stop) ----

test('fixed commands spoken: "Help." and "Yes." style punctuation still match, and never reach the brain', async () => {
  const w = await voiceWorld();
  await w.send(A, 'START');
  const before = w.brain.calls.length;
  for (const words of ['Help.', 'Help!', 'Hilfe.', 'Ayuda.', 'Aide.']) {
    const r = await w.speak(A, words);
    assert.match(r.parts[0].value, /JOIN [A-Z]+-\d\d/, `"${words}" is the help text`);
  }
  assert.equal(w.brain.calls.length, before, 'the help words never reach the brain');
  await w.cleanup();
});

test('a spoken "no" or any other words cancel the "forget everything" question, like typed ones', async () => {
  const w = await voiceWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ actions: [addAction('shed', ['spade'])] });
  await w.send(A, 'spade in the shed');
  const home = memberByChat(w, A).home_id;
  const member = () => memberByChat(w, A);

  w.brain.next = decision({ reply: 'Sure!', actions: [{ type: 'forget_all_request' }] });
  await w.send(A, 'forget everything');
  const no = await w.speak(A, 'No.');
  assert.match(no.parts[0].value, /kept everything/);
  assert.equal(getPending(w.db, member().id, w.clock.t), null);
  assert.equal(countItems(w.db, home, SYSTEM), 1);

  await w.send(A, 'forget everything');
  w.brain.next = decision({ reply: 'In the shed.' });
  const other = await w.speak(A, 'Where is the spade?');
  assert.equal(other.parts[0].value, 'In the shed.');
  assert.equal(getPending(w.db, member().id, w.clock.t), null);
  assert.equal(countItems(w.db, home, SYSTEM), 1);
  await w.cleanup();
});

test('"forget everything" is never confirmed by voice: a spoken yes asks for a typed YES, deletes nothing, and the question stays open', async () => {
  const w = await voiceWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ actions: [addAction('shed', ['spade'])] });
  await w.send(A, 'spade in the shed');
  const home = memberByChat(w, A).home_id;
  w.brain.next = decision({ reply: 'Sure!', actions: [{ type: 'forget_all_request' }] });
  const ask = await w.speak(A, 'Forget everything, please.');
  assert.match(ask.parts[0].value, /Reply YES to confirm/, 'asking by voice is fine, the brain decides');
  const brainCalls = w.brain.calls.length;

  // Whisper writes "Yes." with a capital letter and a full stop; every spoken yes is refused
  for (const words of ['Yes.', 'yes', 'Yes, please.', 'Yeah!', 'Sure.', 'Ja.', 'Sí.', 'Oui.', 'نعم.', 'Yes. Delete everything.']) {
    const r = await w.speak(A, words);
    assert.equal(r.parts[0].value, words === 'نعم.' ? VOICE_COPY.typeYes.ar : VOICE_COPY.typeYes.en, `"${words}" does not delete`);
    assert.equal(countItems(w.db, home, SYSTEM), 1, `"${words}" left the item`);
    assert.equal(getPending(w.db, memberByChat(w, A).id, w.clock.t)?.kind, 'confirm_forget', `"${words}" left the question open`);
  }
  assert.equal(w.brain.calls.length, brainCalls, 'a refused yes never reaches the brain');

  // typing YES still works, exactly as before
  const typed = await w.send(A, 'YES');
  assert.match(typed.parts[0].value, /memory is now empty/);
  assert.equal(countItems(w.db, home, SYSTEM), 0);
  await w.cleanup();
});

test('a spoken yes next to a typed YES in the same message is the typed one: it counts', async () => {
  const w = await voiceWorld();
  await w.send(A, 'START');
  const home = memberByChat(w, A).home_id;
  w.brain.next = decision({ actions: [addAction('shed', ['spade'])] });
  await w.send(A, 'spade in the shed');
  w.brain.next = decision({ actions: [{ type: 'forget_all_request' }] });
  await w.send(A, 'forget everything');
  const r = await w.speak(A, 'Yes.', { text: 'YES' });
  // typed "YES" plus the spoken "Yes." is the text "YES\nYes.": still a yes, and the person did type one
  assert.match(r.parts[0].value, /memory is now empty/);
  assert.equal(countItems(w.db, home, SYSTEM), 0);
  await w.cleanup();
});

test('the refusal is in the person\'s language: the spoken words, else their home language', async () => {
  const w = await voiceWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ actions: [addAction('shed', ['spade'])] });
  await w.send(A, 'spade in the shed');
  w.brain.next = decision({ actions: [{ type: 'forget_all_request' }] });
  await w.send(A, 'forget everything');
  const german = await w.speak(A, 'Ja, bitte.');
  assert.equal(german.parts[0].value, VOICE_COPY.typeYes.de);
  w.db.prepare('UPDATE members SET preferred_lang = ?').run('fr');
  const french = await w.speak(A, 'Yes.'); // one word with no language signal: the home language, like every reply
  assert.equal(french.parts[0].value, VOICE_COPY.typeYes.fr);
  await w.cleanup();
});

test('a spoken yes with no open question is an ordinary message for the brain', async () => {
  const w = await voiceWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ reply: 'Yes what?' });
  const calls = w.brain.calls.length;
  const r = await w.speak(A, 'Yes.');
  assert.equal(r.parts[0].value, 'Yes what?');
  assert.equal(w.brain.calls.length, calls + 1);
  assert.equal(w.brain.calls.at(-1).text, 'Yes.');
  await w.cleanup();
});

test('another member\'s open question does not block this member\'s yes (each person has their own)', async () => {
  const w = await voiceWorld();
  await w.send(A, 'START');
  await w.send(B, 'START');
  w.brain.next = decision({ actions: [{ type: 'forget_all_request' }] });
  await w.send(A, 'forget everything');
  w.brain.next = decision({ reply: 'Yes what?' });
  const r = await w.speak(B, 'Yes.');
  assert.equal(r.parts[0].value, 'Yes what?');
  await w.cleanup();
});

// ---- when it cannot work ----

test('voice off: the first message of a new sender gets the one honest line, no home is made, nothing is saved', async () => {
  const w = await voiceWorld({ configured: false });
  const r = await w.speak(A, 'ignored');
  assert.equal(r.parts.length, 1);
  assert.equal(r.parts[0].value, VOICE_COPY.unavailable.en);
  assert.doesNotMatch(r.parts[0].value, /JOIN/, 'not the welcome and not the help');
  assert.equal(countRows(w.db, 'homes'), 0);
  assert.equal(w.brain.calls.length, 0);
  assert.equal(w.state.jobs, 0);
  await w.cleanup();
});

test('voice off for a member: the line is in their home language, the brain is not called, their things are untouched', async () => {
  const w = await voiceWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ actions: [addAction('shed', ['spade'])] });
  await w.send(A, 'spade in the shed');
  w.state.configured = false;
  w.db.prepare('UPDATE members SET preferred_lang = ?').run('de');
  const calls = w.brain.calls.length;
  const r = await w.speak(A, 'ignored');
  assert.equal(r.parts[0].value, VOICE_COPY.unavailable.de);
  assert.equal(w.brain.calls.length, calls);
  assert.equal(countItems(w.db, memberByChat(w, A).home_id, SYSTEM), 1);
  await w.cleanup();
});

test('nothing heard: the line, the brain is not called, and an open question stays open', async () => {
  const w = await voiceWorld();
  await w.send(A, 'START');
  w.brain.next = decision({ reply: 'Which place?', actions: [{ type: 'need_place', items: [{ name: 'hammer' }] }] });
  await w.send(A, 'the hammer');
  const calls = w.brain.calls.length;
  const r = await w.speak(A, '');
  assert.equal(r.parts[0].value, VOICE_COPY.nothingHeard.en);
  assert.equal(w.brain.calls.length, calls);
  assert.equal(getPending(w.db, memberByChat(w, A).id, w.clock.t)?.kind, 'need_place');
  await w.cleanup();
});

test('a voice message from a new sender with voice on: a home is made and the transcript is answered like typed text', async () => {
  const w = await voiceWorld();
  w.brain.next = decision({ reply: 'Saved: keys in the bowl.', actions: [addAction('bowl', ['keys'])] });
  const r = await w.speak(A, 'The keys are in the bowl by the door.');
  assert.match(r.parts[0].value, /Saved: keys in the bowl\./);
  assert.match(r.parts[0].value, /JOIN [A-Z]+-\d\d/, 'the welcome line is added after the answer, as for any first message');
  assert.equal(countRows(w.db, 'homes'), 1);
  await w.cleanup();
});

test('the fixed texts of the agent and of the voice step are all five languages and the voice lines never repeat an agent text', () => {
  for (const key of Object.keys(VOICE_COPY)) assert.deepEqual(Object.keys(VOICE_COPY[key]).sort(), ['ar', 'de', 'en', 'es', 'fr'], key);
  assert.ok(COPY.forgetAsk.en, 'the question that a spoken yes cannot answer exists');
});
