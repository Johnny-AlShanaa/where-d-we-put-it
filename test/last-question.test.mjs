// "Which one?" "The laptop one." A short answer only makes sense with the question before it: the bot keeps its last
// question for one message, in memory only (src/core/last-question.js). The brain is a fake: what is checked here is
// what it is told. Whether it acts on it is checked against the real model (scripts/brain-eval.mjs, "ASKED n").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { asksSomething, QUESTION_TTL_MS, rememberQuestion, takeQuestion } from '../src/core/last-question.js';
import { decision, makeWorld } from './helpers.mjs';

const A = '+10000000001';
const B = '+10000000002';

test('a question is taken once, for ten minutes, by the person it was asked', () => {
  rememberQuestion('m1', { said: 'move the charger', asked: 'Which one?' }, 1000);
  assert.equal(takeQuestion('m2', 1000), null);
  assert.deepEqual(takeQuestion('m1', 1000 + QUESTION_TTL_MS), { said: 'move the charger', asked: 'Which one?' });
  assert.equal(takeQuestion('m1', 1000), null, 'only once');
  rememberQuestion('m1', { said: 'move the charger', asked: 'Which one?' }, 1000);
  assert.equal(takeQuestion('m1', 1001 + QUESTION_TTL_MS), null, 'too old');
});

test('a second question still knows what it was about, and long texts stay short', () => {
  rememberQuestion('m1', { said: 'the black one', asked: 'There are two black ones, which?', before: { said: 'move the charger to the office' } }, 0);
  assert.equal(takeQuestion('m1', 0).said, 'move the charger to the office / the black one');
  rememberQuestion('m1', { said: 'x'.repeat(5000), asked: 'y'.repeat(5000) }, 0);
  const q = takeQuestion('m1', 0);
  assert.ok(q.said.length <= 400 && q.asked.length <= 400);
});

test('asksSomething knows the question marks of the languages the bot answers in', () => {
  for (const yes of ['Which one?', '\u00bfCu\u00e1l?', '\u0623\u064a \u0648\u0627\u062d\u062f\u061F']) assert.equal(asksSomething(yes), true);
  for (const no of ['Saved.', '', null]) assert.equal(asksSomething(no), false);
});

/** A world where the fake brain answers with `next` and every input is kept. */
async function chat(run) {
  const w = await makeWorld();
  const seen = [];
  const think = w.brain.think.bind(w.brain);
  w.deps.brain = { think: (input) => (seen.push(input), think(input)) };
  try {
    await run({ ...w, seen, answer: (d) => (w.brain.next = decision(d)) });
  } finally {
    await w.cleanup();
  }
}

test('the next message reaches the brain with the question, the one after it does not', () =>
  chat(async ({ send, answer, seen }) => {
    answer({ reply: 'Which one, the phone charger or the laptop charger?', actions: [{ type: 'none' }] });
    await send(A, 'move the charger to the office');
    answer({ reply: 'Done.', actions: [{ type: 'none' }] });
    await send(A, 'the laptop one');
    assert.deepEqual(seen[1].pending, { kind: 'question', payload: { said: 'move the charger to the office', asked: 'Which one, the phone charger or the laptop charger?' } });
    await send(A, 'and where is the tent?');
    assert.equal(seen[2].pending, undefined);
  }));

test('"ok" after a question is an answer; after ten minutes, a command or somebody else\'s message there is no question', () =>
  chat(async ({ send, answer, seen, clock }) => {
    const ask = async () => {
      answer({ reply: 'Did you mean the laptop charger?', actions: [{ type: 'none' }] });
      await send(A, 'move the charger to the office');
      answer({ reply: 'Done.', actions: [{ type: 'none' }] });
    };
    await ask();
    await send(A, 'ok');
    assert.equal(seen.at(-1).text, 'ok');
    assert.equal(seen.at(-1).pending.kind, 'question');
    await ask();
    await send(B, 'the laptop one');
    assert.equal(seen.at(-1).pending, undefined, 'another person');
    clock.t += QUESTION_TTL_MS + 1;
    await send(A, 'the laptop one');
    assert.equal(seen.at(-1).pending, undefined, 'too late');
    await ask();
    await send(A, 'HELP');
    await send(A, 'the laptop one');
    assert.equal(seen.at(-1).pending, undefined, 'a command in between');
  }));

test('a question that comes with a change, or an answer that asks nothing, is not kept', () =>
  chat(async ({ send, answer, seen }) => {
    answer({ reply: 'Saved in the winter bin. Where do you keep that bin?', actions: [{ type: 'add_items', place: 'winter bin', use_photo: false, items: [{ name: 'sledge' }] }] });
    await send(A, 'I put the sledge in the winter bin');
    answer({ reply: 'It is in the winter bin.', actions: [{ type: 'none' }] });
    await send(A, 'where is the sledge');
    assert.equal(seen.at(-1).pending, undefined, 'LAST ACTION tells the brain about that one');
    await send(A, 'in the attic');
    assert.equal(seen.at(-1).pending, undefined);
  }));
