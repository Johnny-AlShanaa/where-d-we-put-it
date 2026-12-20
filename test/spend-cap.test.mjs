// The daily spend caps (src/spend-cap.js): per sender and for the whole app, text turns and photo turns counted apart,
// checked in the agent right before a turn goes on to the model (or to the photo download that comes before it).
// A fake brain counts the calls, so "does not call the model" is a number. No network, in-memory database.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSpendCap, DEFAULT_SPEND_LIMITS, limitsFromEnv, parseCap } from '../src/spend-cap.js';
import { GUARD_COPY, GUARD_LANGS, guardLine } from '../src/guard-copy.js';
import { createNumberMatcher } from '../src/core/numbers.js';
import { handleGroup } from '../src/group.js';
import { decision, joinWithApproval, makeWorld } from './helpers.mjs';

const DAY = 24 * 60 * 60 * 1000;
const BIG = 1_000_000;
const limits = (extra = {}) => ({ textPerSender: BIG, photoPerSender: BIG, textPerDay: BIG, photoPerDay: BIG, ...extra });
const text = (reply) => reply?.parts?.[0]?.value;

const A = '+10000000001';
const B = '+10000000002';
const C = '+10000000003';
const ADMIN = '+10000000009';

// ---- the counter on its own ----

test('the defaults: 150 text and 40 photo turns per sender, 2500 and 600 for the whole app, per UTC day', () => {
  assert.deepEqual({ ...DEFAULT_SPEND_LIMITS }, { textPerSender: 150, photoPerSender: 40, textPerDay: 2500, photoPerDay: 600 });
  assert.deepEqual(limitsFromEnv({}, () => assert.fail('no warning for an empty environment')), { ...DEFAULT_SPEND_LIMITS });
});

test('the caps are read from the environment: a whole number of 1 or more, anything else is the default with one warning', () => {
  const warned = [];
  const got = limitsFromEnv(
    { MODEL_TEXT_PER_SENDER_DAILY: '20', MODEL_PHOTO_PER_SENDER_DAILY: ' 5 ', MODEL_TEXT_DAILY_CAP: '0', MODEL_PHOTO_DAILY_CAP: 'lots' },
    (line) => warned.push(line),
  );
  assert.deepEqual(got, { textPerSender: 20, photoPerSender: 5, textPerDay: 2500, photoPerDay: 600 });
  assert.equal(warned.length, 1);
  assert.match(warned[0], /MODEL_TEXT_DAILY_CAP, MODEL_PHOTO_DAILY_CAP/);
  assert.ok(!warned[0].includes('lots'), 'the value is never printed');
  for (const [input, expected] of [['7', 7], ['', 9], [undefined, 9], ['0', 9], ['-3', 9], ['1.5', 9], ['1e3', 9], ['x', 9], ['12345678', 9], ['1', 1]]) {
    assert.equal(parseCap(input, 9), expected, String(input));
  }
});

test('a sender may use the cap exactly, then is turned away: told once, then silently, and the refusals are not counted', () => {
  const t = { now: Date.UTC(2026, 11, 20, 10) };
  const cap = createSpendCap({ limits: limits({ textPerSender: 3 }), now: () => t.now });
  const ask = (h = 'h1', kind = 'text') => cap.check({ sender: '+1', senderHash: h, kind });
  assert.deepEqual([ask(), ask(), ask()], [{ ok: true }, { ok: true }, { ok: true }], 'just under and exactly at the cap');
  assert.deepEqual(ask(), { ok: false, scope: 'sender', tell: true });
  assert.deepEqual(ask(), { ok: false, scope: 'sender', tell: false });
  assert.deepEqual(ask(), { ok: false, scope: 'sender', tell: false });
  assert.deepEqual(ask('h2'), { ok: true }, 'another sender has their own allowance');
});

test('it starts again at the next UTC day, and the one line is said again when the cap is next reached', () => {
  const t = { now: Date.UTC(2026, 11, 20, 23, 59) };
  const cap = createSpendCap({ limits: limits({ textPerSender: 1 }), now: () => t.now });
  const ask = () => cap.check({ sender: '+1', senderHash: 'h1', kind: 'text' });
  assert.equal(ask().ok, true);
  assert.equal(ask().tell, true);
  assert.equal(ask().tell, false);
  t.now += 2 * 60 * 1000; // after midnight UTC
  assert.equal(ask().ok, true, 'a new day');
  assert.equal(ask().tell, true, 'told again, once');
  assert.equal(ask().tell, false);
});

test('text turns and photo turns are separate counters, for the sender and for the whole app', () => {
  const cap = createSpendCap({ limits: limits({ textPerSender: 2, photoPerSender: 1, textPerDay: 3, photoPerDay: 2 }), now: () => Date.UTC(2026, 11, 20) });
  const ask = (h, kind) => cap.check({ sender: '+1', senderHash: h, kind });
  assert.equal(ask('x', 'photo').ok, true);
  assert.equal(ask('x', 'photo').ok, false, 'a second photo is over the sender cap');
  assert.equal(ask('x', 'text').ok, true, 'texts are not affected');
  assert.equal(ask('x', 'text').ok, true);
  assert.equal(ask('x', 'text').ok, false);
  assert.equal(ask('y', 'photo').ok, true, 'the second photo of the whole app');
  assert.deepEqual(ask('z', 'photo'), { ok: false, scope: 'app', tell: true }, 'the app is out of photos');
  assert.equal(ask('z', 'text').ok, true, 'but not of texts');
  assert.deepEqual(ask('z', 'text'), { ok: false, scope: 'app', tell: false }, 'now it is too (3 texts: 2 of x and 1 of z); z was already told today');
  assert.deepEqual(ask('w', 'text'), { ok: false, scope: 'app', tell: true }, 'somebody who was not told yet is told');
  assert.throws(() => ask('z', 'voice'), TypeError);
});

test('numbers on the exempt list are never held to the per sender cap, but still count for the whole app', () => {
  const exempt = createNumberMatcher(() => ({}), `${ADMIN}, nobody@example.com`, { hash: (s) => `#${s}` });
  const cap = createSpendCap({ limits: limits({ textPerSender: 2, textPerDay: 8 }), isExempt: exempt, now: () => Date.UTC(2026, 11, 20) });
  const ask = (sender, kind = 'text') => cap.check({ sender, senderHash: `#${sender}`, kind });
  for (let i = 0; i < 5; i++) assert.equal(ask(ADMIN).ok, true, `exempt turn ${i + 1}`);
  assert.equal(ask(A).ok, true);
  assert.equal(ask(A).ok, true);
  assert.deepEqual(ask(A), { ok: false, scope: 'sender', tell: true }, 'a stranger at the same time is held to it');
  assert.equal(ask(B).ok, true, 'the 8th turn of the app: the 5 exempt ones, 2 of A and 1 of B');
  assert.deepEqual(ask(ADMIN), { ok: false, scope: 'app', tell: true }, 'the whole app cap does apply to everybody');
  assert.equal(ask('nobody@example.com').scope, 'app', 'an e-mail contact on the list is exempt from the sender cap too');
});

test('only a short key is kept, never the phone number', () => {
  const cap = createSpendCap({ limits: limits({ textPerSender: 1 }), now: () => Date.UTC(2026, 11, 20) });
  const seen = [];
  const check = cap.check;
  // the cap takes the sender hash as the key; the number is only handed to the exempt check
  cap.check = (turn) => (seen.push(Object.keys(turn).sort().join()), check(turn));
  cap.check({ sender: A, senderHash: 'a'.repeat(300), kind: 'text' });
  assert.deepEqual(seen, ['kind,sender,senderHash']);
});

// ---- in the agent ----

/** A world whose agent has a spend cap on the fake clock. The senders A, B and C already have a home (START is no model turn). */
async function capped(extra = {}, capOptions = {}) {
  const w = await makeWorld();
  w.brain.next = decision({ reply: 'Noted.' });
  w.deps.spend = createSpendCap({ limits: limits(extra), now: () => w.clock.t, ...capOptions });
  for (const sender of [A, B, C]) await w.send(sender, 'START');
  return w;
}

test('the turn just under the cap goes to the model; the next one does not, and gets the one line; after that: silence', async () => {
  const w = await capped({ textPerSender: 3 });
  for (let i = 1; i <= 3; i++) assert.equal(text(await w.send(A, `where is the drill number ${i}`)), 'Noted.', `turn ${i}`);
  assert.equal(w.brain.calls.length, 3);

  const over = await w.send(A, 'where is the drill number 4');
  assert.equal(text(over), GUARD_COPY.overLimit.en);
  assert.equal(over.summary, GUARD_COPY.overLimit.en);
  assert.equal(w.brain.calls.length, 3, 'the model was not called');
  assert.equal(await w.send(A, 'where is the drill number 5'), null, 'the rest of the day: no reply at all');
  assert.equal(await w.send(A, 'and the saw?'), null);
  assert.equal(w.brain.calls.length, 3);

  assert.equal(text(await w.send(B, 'where is the drill')), 'Noted.', 'somebody else is not affected');
  await w.cleanup();
});

test('the commands that need no model keep working under the cap', async () => {
  const w = await capped({ textPerSender: 1 });
  await w.send(A, 'the drill is in the garage');
  assert.equal(text(await w.send(A, 'where is the drill?')), GUARD_COPY.overLimit.en);
  assert.equal(await w.send(A, 'where is the saw?'), null);
  const calls = w.brain.calls.length;

  assert.match(text(await w.send(A, 'HELP')), /Tell me where something is/, 'HELP');
  assert.match(text(await w.send(A, 'START')), /JOIN [A-Z]+-\d\d/, 'START');
  assert.match(text(await w.send(A, 'dashboard')), /\/home/, 'the dashboard link');
  assert.ok(text(await w.send(A, 'undo')), 'undo answers (nothing to undo is an answer too)');
  assert.ok(text(await w.send(A, 'JOIN NOPE-99')), 'JOIN');
  assert.equal(w.brain.calls.length, calls, 'none of them called the model');
  await w.cleanup();
});

test('the operator command works under the cap, and the operator is exempt from the per sender cap', async () => {
  const w = await capped({ textPerSender: 1 }, { isExempt: createNumberMatcher(() => w.db, ADMIN) });
  w.deps.adminNumbers = ADMIN;
  await w.send(ADMIN, 'where is the drill 1');
  for (let i = 2; i <= 6; i++) assert.equal(text(await w.send(ADMIN, `where is the drill ${i}`)), 'Noted.', `exempt turn ${i}`);
  assert.equal(w.brain.calls.length, 6);
  assert.match(text(await w.send(ADMIN, 'admin')), /\/admin/);
  await w.send(A, 'where is the drill 1');
  assert.equal(text(await w.send(A, 'where is the drill 2')), GUARD_COPY.overLimit.en, 'a stranger is held to it');
  await w.cleanup();
});

test('the next UTC day starts again', async () => {
  const w = await capped({ textPerSender: 2 });
  await w.send(A, 'where is the drill 1');
  await w.send(A, 'where is the drill 2');
  assert.equal(text(await w.send(A, 'where is the drill 3')), GUARD_COPY.overLimit.en);
  assert.equal(await w.send(A, 'where is the drill 4'), null);
  const before = w.brain.calls.length;
  w.clock.t += DAY;
  assert.equal(text(await w.send(A, 'where is the drill 5')), 'Noted.');
  assert.equal(w.brain.calls.length, before + 1);
  await w.send(A, 'where is the drill 6');
  assert.equal(text(await w.send(A, 'where is the drill 7')), GUARD_COPY.overLimit.en, 'the one line again');
  await w.cleanup();
});

test('photo turns have their own, lower cap: a photo over it is not downloaded and the model is not called', async () => {
  const w = await capped({ textPerSender: 10, photoPerSender: 1 });
  assert.ok(text(await w.send(A, 'my passport is in the safe', w.photo())));
  assert.equal(w.media.saved.length, 1);
  assert.equal(w.brain.calls.length, 1);

  const over = await w.send(A, 'the scissors are in the drawer', w.photo());
  assert.equal(text(over), GUARD_COPY.overLimit.en);
  assert.equal(w.media.saved.length, 1, 'the second photo was never downloaded');
  assert.equal(w.brain.calls.length, 1, 'and the model was not called');
  assert.equal(await w.send(A, 'a photo again', w.photo()), null);
  assert.equal(w.media.saved.length, 1);

  assert.equal(text(await w.send(A, 'where is the passport?')), 'Noted.', 'text turns are counted on their own');
  assert.equal(text(await w.send(B, 'the tent is in the attic', w.photo())), 'Noted.', 'another sender has a photo of their own');
  assert.equal(w.media.saved.length, 2);
  await w.cleanup();
});

test('a sender who used up the texts can still send a photo, and the other way round', async () => {
  const w = await capped({ textPerSender: 1, photoPerSender: 1 });
  await w.send(A, 'where is the drill?');
  assert.equal(text(await w.send(A, 'where is the saw?')), GUARD_COPY.overLimit.en);
  assert.equal(text(await w.send(A, 'the saw is here', w.photo())), 'Noted.', 'texts are over, photos are not');
  assert.equal(await w.send(A, 'another photo', w.photo()), null, 'A was told today already: the photo is turned away without a word');
  await w.cleanup();
});

test('a message that is only a file or a photo with no words is a photo turn; a file with no words is none', async () => {
  const w = await capped({ textPerSender: 1, photoPerSender: 1 });
  w.deps.spend = { check: (turn) => (calls.push(turn.kind), { ok: true }) };
  const calls = [];
  await w.send(A, '', w.photo());
  await w.send(A, 'where is it?');
  await w.send(A, '', { media: [{ id: 'f', url: 'https://cdn.example/f.pdf', mime: 'application/pdf', size: 10, filename: 'f.pdf' }] });
  assert.deepEqual(calls, ['photo', 'text'], 'a PDF with no words never reaches the model, so it is not counted');
  await w.cleanup();
});

test('what the cap is given is the keyed sender hash, never the phone number', async () => {
  const w = await makeWorld();
  const seen = [];
  w.deps.spend = { check: (turn) => (seen.push(turn), { ok: true }) };
  await w.send(A, 'where is the drill?');
  assert.equal(seen.length, 1);
  assert.match(seen[0].senderHash, /^[0-9a-f]{64}$/);
  assert.notEqual(seen[0].senderHash, A);
  assert.equal(seen[0].kind, 'text');
  await w.cleanup();
});

test('the whole app cap: the turn that would go over it is turned away for everybody, each told once', async () => {
  const w = await capped({ textPerDay: 3 });
  await w.send(A, 'where is the drill 1');
  await w.send(A, 'where is the drill 2');
  await w.send(B, 'where is the drill 3');
  assert.equal(w.brain.calls.length, 3);

  const c = await w.send(C, 'where is the drill 4');
  assert.equal(text(c), GUARD_COPY.atCapacity.en);
  assert.equal(await w.send(C, 'where is the drill 5'), null, 'then silence');
  assert.equal(text(await w.send(A, 'where is the drill 6')), GUARD_COPY.atCapacity.en, 'the others are told once as well');
  assert.equal(await w.send(A, 'where is the drill 7'), null);
  assert.equal(w.brain.calls.length, 3, 'no model call after the cap');
  assert.match(text(await w.send(B, 'help')), /Tell me where something is/, 'commands without the model still work');

  w.clock.t += DAY;
  assert.equal(text(await w.send(C, 'where is the drill 8')), 'Noted.');
  await w.cleanup();
});

test('the photo cap of the whole app is its own number', async () => {
  const w = await capped({ photoPerDay: 1 });
  assert.equal(text(await w.send(A, 'the tent is in the attic', w.photo())), 'Noted.');
  assert.equal(text(await w.send(B, 'the lamp is in the hall', w.photo())), GUARD_COPY.atCapacity.en);
  assert.equal(text(await w.send(B, 'where is the lamp?')), 'Noted.', 'texts are still answered');
  await w.cleanup();
});

test('the one line comes in the language of the message, in all five languages; a missing language falls back to English', async () => {
  const asks = {
    en: 'where are the keys of the shed?',
    de: 'Wo ist die Schere?',
    es: '¿Dónde están las tijeras?',
    fr: 'Où sont les ciseaux ?',
    ar: 'أين المقص؟',
  };
  assert.deepEqual(Object.keys(GUARD_COPY.overLimit), GUARD_LANGS);
  assert.deepEqual(Object.keys(GUARD_COPY.atCapacity), GUARD_LANGS);
  let n = 0;
  for (const [lang, ask] of Object.entries(asks)) {
    const w = await capped({ textPerSender: 1 });
    const sender = `+1000000010${n++}`;
    await w.send(sender, 'where is the drill?');
    assert.equal(text(await w.send(sender, ask)), GUARD_COPY.overLimit[lang], `over the sender cap, ${lang}`);
    await w.cleanup();

    const full = await capped({ textPerDay: 1 });
    await full.send(A, 'where is the drill?');
    assert.equal(text(await full.send(B, ask)), GUARD_COPY.atCapacity[lang], `at capacity, ${lang}`);
    await full.cleanup();
  }
  assert.equal(guardLine('overLimit', 'xx'), GUARD_COPY.overLimit.en);
  for (const entry of Object.values(GUARD_COPY)) for (const line of Object.values(entry)) assert.ok(![0x2013, 0x2014].some((code) => line.includes(String.fromCodePoint(code))), 'no dash characters');
});

test('without a spend cap in the dependencies nothing is capped (how every other test runs)', async () => {
  const w = await makeWorld();
  w.brain.next = decision({ reply: 'Noted.' });
  await w.send(A, 'START');
  for (let i = 1; i <= 160; i++) assert.equal(text(await w.send(A, `where is the drill ${i}`)), 'Noted.');
  assert.equal(w.brain.calls.length, 160);
  await w.cleanup();
});

// ---- the family's group chat ----

test('in a group chat a member and a guest are counted too, by their own hash, and a refusal answers in the group', async () => {
  const w = await capped({ textPerSender: 1 });
  await w.send(A, 'START');
  await joinWithApproval(w, A, B);
  const D = '+10000000004'; // nobody
  let n = 0;
  const say = (sender, words) =>
    handleGroup({ eventId: `g${++n}`, messageId: `gm_${n}`, chatId: 'group_1', isGroup: true, sender, service: 'iMessage', text: words, media: [], mentionsMe: false }, w.deps);
  w.brain.next = decision({ reply: 'Noted.' });

  assert.ok(text(await say(A, 'Tag, hi')), 'a plain call is no model turn');
  assert.equal(text(await say(B, 'Tag, where is the lamp?')), 'Noted.', 'a member: the one turn');
  assert.equal(text(await say(B, 'Tag, where is the saw?')), GUARD_COPY.overLimit.en);
  assert.equal(await say(B, 'Tag, where is the saw?'), null, 'then silence');

  assert.equal(text(await say(D, 'Tag, where is the lamp?')), 'Noted.', 'a guest: their own cap');
  assert.equal(text(await say(D, 'Tag, where is the saw?')), GUARD_COPY.overLimit.en);
  assert.equal(await say(D, 'Tag, where is the saw?'), null);
  assert.equal(w.brain.calls.length, 2);
  await w.cleanup();
});
