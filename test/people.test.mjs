// People in a home: the name a member goes by (set in chat or by the owner), what each member may do (delete things,
// erase the home), and who may join and how. Fake brain, fake media, a real database in memory or in a temp folder.
// Every name here is made up.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import { COPY, handleInbound, parsePinInText } from '../src/agent.js';
import { createBrain, validateDecision } from '../src/brain.js';
import { catalog, getPending } from '../src/core/items.js';
import { canDelete, canErase, createHomeFor, getMember, listMembers, memberNames, removeMember, setMemberName, setMemberRights } from '../src/core/homes.js';
import { addInvite, claimInvite } from '../src/core/invites.js';
import { cleanPersonName, MAX_NAME_CHARS } from '../src/core/names.js';
import { insertRequest, MAX_OWNER_NOTICES_PER_HOUR, MAX_REQUESTS_PER_SENDER_PER_HOUR, requestJoin } from '../src/core/joins.js';
import { collectHomeList } from '../src/home-list.js';
import { createHomeApi } from '../src/home-api.js';
import { openDb } from '../src/store.js';
import { chatIdFor, decision, fakeBrain, fakeMedia, homeCodeOfChat, joinWithApproval, makeWorld, memberRowByChat } from './helpers.mjs';
import { findInFiles, KEY_A, tempDir } from './protect-helpers.mjs';

import { SYSTEM } from '../src/core/secret.js';
delete process.env.TURNS_SALT; // the sender salt then lives in the database, which is the case the scan below checks

const A = '+10000000001'; // the owner
const B = '+10000000002';
const C = '+10000000003';
const D = '+10000000004';
const E = '+10000000005';
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const text = (reply) => reply.parts[0].value;
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const memberOf = (w, sender) => memberRowByChat(w.db, chatIdFor(sender));
const homeCode = (w, owner) => homeCodeOfChat(w.db, chatIdFor(owner));
const pinOf = (reply) => /\b(\d{4})\b/.exec(reply.notify[0].parts[0].value)[1];
const add = (place, ...names) => ({ type: 'add_items', place, use_photo: false, items: names.map((name) => ({ name })) });
const say = (w, who, words, next) => {
  if (next) w.brain.next = next;
  return w.send(who, words);
};

/** A world where A owns a home and each of `members` has joined it the real way (JOIN, then the owner's code). */
async function household(members = [], options) {
  const w = await makeWorld(undefined, options);
  await w.send(A, 'START');
  for (const m of members) await joinWithApproval(w, A, m);
  return w;
}

// ---- the name: what is a name ----

test('cleanPersonName: a short name on one line is kept, tidied; a number, an address or a tag is not a name', () => {
  const ok = {
    Tom: 'Tom',
    '  Anna Maria  ': 'Anna Maria',
    '"Tom."': 'Tom',
    "O'Brien": "O'Brien",
    'Jean-Luc': 'Jean-Luc',
    José: 'José',
    علي: 'علي',
    'Tom\u200b': 'Tom',
    'Mo   Salah': 'Mo Salah',
    [`${'x'.repeat(MAX_NAME_CHARS)}`]: 'x'.repeat(MAX_NAME_CHARS),
  };
  for (const [raw, expected] of Object.entries(ok)) assert.equal(cleanPersonName(raw), expected, raw);
  for (const bad of ['', '   ', '1234', '+49 151 2345', '12345 Tom', 'tom@example.com', 'http://example.com', 'www.example.com', 'x'.repeat(MAX_NAME_CHARS + 1), 'Tom\nSmith', 'Tom\r\nSmith', 'Tom\u2028Smith', '<b>Tom</b>', 'a|b', '...', null, undefined, 5, {}]) {
    assert.equal(cleanPersonName(bad), null, JSON.stringify(bad));
  }
});

test('validateDecision: set_my_name carries a clean name; anything else is invalid output the model must redo; invite_help stands alone', () => {
  const wrap = (actions) => ({ lang: 'en', reply: 'Hi Tom.', actions, show_photos: [] });
  assert.deepEqual(validateDecision(wrap([{ type: 'set_my_name', name: '  Tom ' }]), new Set()).actions, [{ type: 'set_my_name', name: 'Tom' }]);
  for (const name of ['', '1234', 'a@b.co', 'Tom\nSmith', 'x'.repeat(41), 7, null]) {
    assert.throws(() => validateDecision(wrap([{ type: 'set_my_name', name }]), new Set()), { code: 'INVALID_OUTPUT' }, JSON.stringify(name));
  }
  assert.deepEqual(validateDecision(wrap([{ type: 'invite_help' }]), new Set()).actions, [{ type: 'invite_help' }]);
});

test('the brain input tells the model who the member is: name or "no name set", owner or not, and which catalog lines are theirs', async () => {
  const sent = [];
  const client = { messages: { create: async (params) => (sent.push(params), { id: 'm', type: 'message', role: 'assistant', model: 'm', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ lang: 'en', reply: 'ok', actions: [{ type: 'none' }], show_photos: [] }) }], usage: { input_tokens: 1, output_tokens: 1 } }) } };
  const brain = createBrain({ apiKey: 'k', model: 'm', client, log: () => {} });
  const rows = [
    { id: 'i1', name: 'Drill', description: '', place: 'garage', tags: [], seasonal: null, added_by_name: 'Tom', updated_at: Date.parse('2026-11-02T10:00:00Z'), mine: true },
    { id: 'i2', name: 'Tent', description: '', place: 'attic', tags: [], seasonal: null, added_by_name: 'Kim', updated_at: Date.parse('2026-11-03T10:00:00Z') },
  ];
  const userText = (params) => params.messages[0].content.find((b) => b.type === 'text').text;
  await brain.think({ text: 'what did I add?', catalog: rows, places: ['garage'], memberName: 'Tom', memberNamed: true, memberRole: 'owner' });
  assert.match(userText(sent[0]), /MEMBER: Tom \(owner\)/);
  assert.match(userText(sent[0]), /Tom \(you\)/, 'the member own line is marked');
  assert.doesNotMatch(userText(sent[0]), /Kim \(you\)/);
  await brain.think({ text: 'hi', catalog: [], places: [], memberName: 'Member 2', memberNamed: false, memberRole: 'member' });
  assert.match(userText(sent[1]), /MEMBER: Member 2 \(no name set, not the owner\)/);
  await brain.think({ text: 'Tom', catalog: [], places: [], memberName: 'Member 2', memberNamed: false, memberRole: 'member', pending: { kind: 'ask_name', payload: {} } });
  assert.match(userText(sent[2]), /PENDING: ask_name/);
});

test('what the bot can take is said next to the message only when the message has a word about it, and the web try-out only takes typing', async () => {
  const sent = [];
  const client = { messages: { create: async (params) => (sent.push(params), { id: 'm', type: 'message', role: 'assistant', model: 'm', stop_reason: 'end_turn', content: [{ type: 'text', text: JSON.stringify({ lang: 'en', reply: 'ok', actions: [{ type: 'none' }], show_photos: [] }) }], usage: { input_tokens: 1, output_tokens: 1 } }) } };
  const brain = createBrain({ apiKey: 'k', model: 'm', client, log: () => {} });
  const about = async (text, extra = {}) => {
    await brain.think({ text, catalog: [], places: [], memberName: 'Tom', memberNamed: true, memberRole: 'owner', ...extra });
    return sent.at(-1).messages[0].content.find((b) => b.type === 'text').text.split('\n').find((l) => l.startsWith('ABOUT YOU')) ?? null;
  };
  for (const text of ['Can I send a voice message?', 'can you hear me?', 'Kann ich eine Sprachnachricht schicken?', '\u00bfPuedo mandar un audio?', 'Je peux envoyer un message vocal ?']) {
    assert.match(await about(text, { voiceOn: true }), /you understand voice messages \(up to 60 seconds\)/, text);
  }
  assert.equal(await about('Can I send a voice message?'), null, 'voice is off on this server: nothing is promised');
  assert.equal(await about('where is the drill?', { voiceOn: true }), null);
  assert.equal(await about('can I send a photo?', { voiceOn: true }), null, 'photos over iMessage are in the prompt already');
  assert.match(await about('can I send a photo?', { voiceOn: true, channel: 'web' }), /typed messages only\. In iMessage photos \(up to 6 at once\) and voice messages/);
  assert.doesNotMatch(await about('can I send a photo?', { channel: 'web' }), /voice/);
  assert.equal(await about('where is the drill?', { voiceOn: true, channel: 'web' }), null);
});

// ---- the name: set in chat ----

test('"call me Tom": the name is stored, the reply is the model\'s, and the next brain call and the catalog use it', async () => {
  const w = await household();
  assert.equal(memberOf(w, A).display_name, null);
  await say(w, A, 'the drill is in the garage', decision({ reply: 'Saved.', actions: [add('garage', 'drill')] }));
  const first = w.brain.calls[0];
  assert.equal(first.memberName, 'Member 1');
  assert.equal(first.memberNamed, false);
  assert.equal(first.memberRole, 'owner');

  const r = await say(w, A, 'call me Tom', decision({ reply: 'Nice to meet you, Tom.', actions: [{ type: 'set_my_name', name: 'Tom' }] }));
  assert.equal(text(r), 'Nice to meet you, Tom.');
  assert.equal(memberOf(w, A).display_name, 'Tom');

  await say(w, A, 'what did I add?', decision({ reply: 'The drill.' }));
  const input = w.brain.calls.at(-1);
  assert.equal(input.memberName, 'Tom');
  assert.equal(input.memberNamed, true);
  assert.deepEqual(input.catalog.map((r) => [r.name, r.added_by_name, r.mine]), [['drill', 'Tom', true]]);
  await w.cleanup();
});

test('the lines a member saved are marked as theirs, the lines of the others are not, and "Member N" stays a label until there is a name', async () => {
  const w = await household([B]);
  await say(w, A, 'drill in the garage', decision({ reply: 'Saved.', actions: [add('garage', 'drill')] }));
  await say(w, B, 'tent in the attic', decision({ reply: 'Saved.', actions: [add('attic', 'tent')] }));
  await say(w, B, 'what did I add?', decision({ reply: '.' }));
  const seenByB = Object.fromEntries(w.brain.calls.at(-1).catalog.map((r) => [r.name, [r.added_by_name, r.mine ?? false]]));
  assert.deepEqual(seenByB, { drill: ['Member 1', false], tent: ['Member 2', true] });
  setMemberName(w.db, memberOf(w, A).id, 'Kim');
  await say(w, B, 'what did Kim save?', decision({ reply: '.' }));
  const again = Object.fromEntries(w.brain.calls.at(-1).catalog.map((r) => [r.name, [r.added_by_name, r.mine ?? false]]));
  assert.deepEqual(again, { drill: ['Kim', false], tent: ['Member 2', true] });
  await w.cleanup();
});

test('a name the model sends is checked again by the app: nothing invalid is stored, and a good name replaces an old one', async () => {
  const w = await household();
  await say(w, A, 'x', decision({ actions: [{ type: 'set_my_name', name: 'Tom' }] }));
  assert.equal(memberOf(w, A).display_name, 'Tom');
  const r = await say(w, A, 'call me 12345678', decision({ reply: 'Done, 12345678!', actions: [{ type: 'set_my_name', name: '12345678' }] }));
  assert.equal(memberOf(w, A).display_name, 'Tom', 'a phone-like text is not a name');
  assert.doesNotMatch(text(r), /12345678/, 'the reply never claims a name that was not stored');
  await say(w, A, 'call me Tommy', decision({ actions: [{ type: 'set_my_name', name: 'Tommy' }] }));
  assert.equal(memberOf(w, A).display_name, 'Tommy');
  await w.cleanup();
});

// ---- numbers and equal names ----

test('"Member N" is a number that stays: nobody else becomes Member 2 when Member 2 is removed, and the next one is not a repeat', async () => {
  const w = await household([B, C, D]);
  const home = memberOf(w, A).home_id;
  for (const [who, thing] of [[A, 'a1'], [B, 'b1'], [C, 'c1'], [D, 'd1']]) await say(w, who, thing, decision({ actions: [add('shed', thing)] }));
  const label = (name) => catalog(w.db, home, SYSTEM).find((r) => r.name === name).added_by_name;
  assert.deepEqual(['a1', 'b1', 'c1', 'd1'].map(label), ['Member 1', 'Member 2', 'Member 3', 'Member 4']);

  assert.deepEqual(removeMember(w.db, home, memberOf(w, B).id), { ok: true });
  assert.equal(label('c1'), 'Member 3', 'C keeps the number');
  assert.equal(label('d1'), 'Member 4');
  assert.equal(label('b1'), 'Someone', 'a removed member is only "Someone"');

  await joinWithApproval(w, A, E);
  assert.equal(memberNames(w.db, home).get(memberOf(w, E).id), 'Member 5');
  await w.cleanup();
});

test('two members with the same name are told apart by their number, in the catalog, the dashboard list and the PDF data', async () => {
  const w = await household([B]);
  const home = memberOf(w, A).home_id;
  setMemberName(w.db, memberOf(w, A).id, 'Tom');
  setMemberName(w.db, memberOf(w, B).id, 'tom');
  assert.deepEqual([...memberNames(w.db, home).values()], ['Tom (#1)', 'tom (#2)']);
  await say(w, A, 'drill', decision({ actions: [add('garage', 'drill')] }));
  await say(w, B, 'tent', decision({ actions: [add('attic', 'tent')] }));
  assert.deepEqual(catalog(w.db, home, SYSTEM).map((r) => r.added_by_name).sort(), ['Tom (#1)', 'tom (#2)']);
  const list = await collectHomeList(w.db, home, { dataDir: w.dataDir });
  assert.deepEqual(list.items.map((i) => i.savedBy).sort(), ['Tom (#1)', 'tom (#2)']);
  // a member named like the word for a removed one is not mistaken for it
  setMemberName(w.db, memberOf(w, B).id, 'Someone');
  assert.equal(memberNames(w.db, home).get(memberOf(w, B).id), 'Someone (#2)');
  await w.cleanup();
});

// ---- the name: asking for it, once ----

test('the person who opened a home is asked for their name once, after their first save, as one extra line; nobody is asked twice', async () => {
  const w = await household([], { askNames: true });
  const first = await say(w, A, 'scissors in the drawer', decision({ reply: 'Saved.', actions: [add('drawer', 'scissors')] }));
  assert.equal(first.parts.length, 1);
  assert.equal(text(first), `Saved.\n\n${COPY.nameAsk.en}`);
  assert.equal(first.summary, text(first));
  const second = await say(w, A, 'keys in the bowl', decision({ reply: 'Saved.', actions: [add('bowl', 'keys')] }));
  assert.equal(text(second), 'Saved.', 'not asked again');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM pending').get().n, 0, 'the question is no pending row, nothing to clean up');
  await w.cleanup();
});

test('a question only about something else is not a reason to ask; a member who has a name is never asked', async () => {
  const w = await household([], { askNames: true });
  const asked = await say(w, A, 'where are the keys?', decision({ reply: 'I do not know yet.' }));
  assert.equal(text(asked), 'I do not know yet.', 'no save, no question');
  setMemberName(w.db, memberOf(w, A).id, 'Tom');
  const saved = await say(w, A, 'keys in the bowl', decision({ reply: 'Saved.', actions: [add('bowl', 'keys')] }));
  assert.equal(text(saved), 'Saved.');
  await w.cleanup();
});

test('the name answers the question: bare "Tom", or "Tom, and the keys are in the drawer" (both actions run)', async () => {
  const w = await household([], { askNames: true });
  await say(w, A, 'scissors in the drawer', decision({ reply: 'Saved.', actions: [add('drawer', 'scissors')] }));
  const r = await say(w, A, 'Tom', (input) =>
    input.pending?.kind === 'ask_name' ? decision({ reply: 'Nice to meet you, Tom.', actions: [{ type: 'set_my_name', name: 'Tom' }] }) : decision({ reply: 'Which Tom?' }),
  );
  assert.deepEqual(w.brain.calls.at(-1).pending, { kind: 'ask_name', payload: {} });
  assert.equal(text(r), 'Nice to meet you, Tom.');
  assert.equal(memberOf(w, A).display_name, 'Tom');

  const w2 = await household([], { askNames: true });
  await say(w2, A, 'scissors in the drawer', decision({ reply: 'Saved.', actions: [add('drawer', 'scissors')] }));
  const r2 = await say(w2, A, 'Tom, and the keys are in the drawer', decision({ reply: 'Hi Tom. Saved the keys.', actions: [{ type: 'set_my_name', name: 'Tom' }, add('drawer', 'keys')] }));
  assert.equal(text(r2), 'Hi Tom. Saved the keys.', 'no second question after the answer');
  assert.equal(memberOf(w2, A).display_name, 'Tom');
  assert.deepEqual(catalog(w2.db, memberOf(w2, A).home_id, SYSTEM).map((i) => i.name).sort(), ['keys', 'scissors']);
  await w.cleanup();
  await w2.cleanup();
});

test('the question lasts for one message and 30 minutes: a later "Tom" is an ordinary message', async () => {
  const w = await household([], { askNames: true });
  await say(w, A, 'scissors in the drawer', decision({ reply: 'Saved.', actions: [add('drawer', 'scissors')] }));
  await say(w, A, 'where are the scissors?', decision({ reply: 'In the drawer.' }));
  assert.deepEqual(w.brain.calls.at(-1).pending, { kind: 'ask_name', payload: {} }, 'the next message may be the answer');
  await say(w, A, 'Tom', decision({ reply: 'Which Tom?' }));
  assert.equal('pending' in w.brain.calls.at(-1), false, 'but only that one');

  const late = await household([], { askNames: true });
  await say(late, A, 'scissors in the drawer', decision({ reply: 'Saved.', actions: [add('drawer', 'scissors')] }));
  late.clock.t += 31 * MIN;
  await say(late, A, 'Tom', decision({ reply: 'Which Tom?' }));
  assert.equal('pending' in late.brain.calls.at(-1), false, 'asked too long ago');
  await w.cleanup();
  await late.cleanup();
});

test('the name question and the welcome come in the language of the answer; in a language they do not exist in, the question is left out', async () => {
  const w = await makeWorld(undefined, { askNames: true });
  const first = await say(w, A, '\u6ed1\u96ea\u624b\u5957\u5728\u62bd\u5c49\u91cc', decision({ lang: 'zh', reply: 'ok', actions: [add('drawer', 'gloves')] }));
  const code = homeCode(w, A);
  assert.equal(text(first), `ok\n\n${COPY.welcomeLine.zh(code)}\n\n${COPY.nameAsk.zh}`);
  await w.cleanup();

  const greek = await makeWorld(undefined, { askNames: true });
  const el = await say(greek, A, '\u03a4\u03b1 \u03b3\u03ac\u03bd\u03c4\u03b9\u03b1', decision({ lang: 'el', reply: 'ok', actions: [add('drawer', 'gloves')] }));
  assert.equal(text(el), `ok\n\n${COPY.welcomeLine.en(homeCode(greek, A))}`, 'the code has to be told, the question can wait');
  const later = await say(greek, A, 'keys in the bowl', decision({ lang: 'en', reply: 'Saved.', actions: [add('bowl', 'keys')] }));
  assert.equal(text(later), `Saved.\n\n${COPY.nameAsk.en}`, 'not asked yet, so it still comes');
  await greek.cleanup();
});

test('an open need_place or confirm_forget is never replaced or hidden by the name question', async () => {
  const w = await household([], { askNames: true });
  const asked = await say(w, A, 'a box of scissors', decision({ reply: 'Where is it?', actions: [{ type: 'need_place', items: [{ name: 'scissors' }] }] }));
  assert.equal(text(asked), 'Where is it?', 'no name line on a question about the place');
  assert.equal(getPending(w.db, memberOf(w, A).id, w.clock.t).kind, 'need_place');
  await say(w, A, 'Tom', decision({ reply: 'Where does it go?', actions: [{ type: 'need_place', items: [{ name: 'scissors' }] }] }));
  assert.equal(w.brain.calls.at(-1).pending.kind, 'need_place', 'the model is asked about the place, not the name');
  const saved = await say(w, A, 'the drawer', decision({ reply: 'Saved.', actions: [add('drawer', 'scissors')] }));
  assert.equal(text(saved), `Saved.\n\n${COPY.nameAsk.en}`, 'once the place is answered the question may come');

  const forget = await household([], { askNames: true });
  const both = await say(forget, A, 'keys in the bowl, and forget everything', decision({ reply: 'Saved.', actions: [add('bowl', 'keys'), { type: 'forget_all_request' }] }));
  assert.equal(text(both), COPY.forgetAsk.en(1), 'the erase question is the whole answer');
  assert.equal(getPending(forget.db, memberOf(forget, A).id, forget.clock.t).kind, 'confirm_forget');
  const no = await forget.send(A, 'no');
  assert.equal(text(no), COPY.forgetCancelled.en);
  await w.cleanup();
  await forget.cleanup();
});

test('somebody who joins is asked in the welcome, once; an invited person with a name from the invite is not asked', async () => {
  const w = await household([], { askNames: true });
  const welcome = await joinWithApproval(w, A, B);
  assert.equal(text(welcome), `${COPY.joined.en}\n\n${COPY.nameAsk.en}`);
  const saved = await say(w, B, 'tent in the attic', decision({ reply: 'Saved.', actions: [add('attic', 'tent')] }));
  assert.equal(text(saved), 'Saved.', 'asked in the welcome, not again');

  const home = memberOf(w, A).home_id;
  assert.equal(addInvite(w.db, { homeId: home, contact: C, lang: 'en', now: w.clock.t }).ok, true);
  assert.equal(addInvite(w.db, { homeId: home, contact: D, lang: 'en', name: 'Dora', now: w.clock.t }).ok, true);
  assert.match(text(await w.send(C, 'hello')), new RegExp(`${COPY.nameAsk.en.replace(/[?.]/g, '\\$&')}$`));
  assert.doesNotMatch(text(await w.send(D, 'hello')), /what should I call you/);
  await w.cleanup();
});

// ---- the owner sets a name in the dashboard ----

/** The dashboard API on a local port for the world's database. */
async function dashboard(t, w) {
  const api = createHomeApi({ db: w.db, send: async () => {}, now: () => w.clock.t, dataDir: w.dataDir, log: () => {} });
  const server = http.createServer((req, res) => {
    api.handle(req, res, new URL(req.url, 'http://localhost')).then((done) => {
      if (!done) {
        res.statusCode = 404;
        res.end('{}');
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, urlPath, { body, cookie, contentType = 'application/json' } = {}) => {
    const headers = {};
    if (cookie) headers.Cookie = cookie;
    const init = { method, headers };
    if (body !== undefined) init.body = JSON.stringify(body);
    if (method !== 'GET' && contentType) headers['Content-Type'] = contentType;
    const res = await fetch(`${base}${urlPath}`, init);
    let json = null;
    try {
      json = await res.json();
    } catch {
      // no body
    }
    return { status: res.status, json, headers: res.headers };
  };
  const link = await w.send(A, 'dashboard');
  const token = /#t=([A-Za-z0-9_-]{43})$/.exec(text(link))[1];
  const login = await call('POST', '/api/home/session', { body: { token } });
  const cookie = `home_session=${/home_session=([^;]+)/.exec(login.headers.get('set-cookie'))[1]}`;
  return { call, cookie };
}

test('dashboard: the owner sets, corrects and clears a member\'s name; the list shows the label and the name itself', async (t) => {
  const w = await household([B]);
  t.after(() => w.cleanup());
  w.deps.publicUrl = 'https://home.example';
  const { call, cookie } = await dashboard(t, w);
  const b = memberOf(w, B);

  const list = (await call('GET', '/api/home', { cookie })).json.members;
  assert.deepEqual(list.map((m) => [m.display_name, m.name, m.number, m.role]), [['Member 1', null, 1, 'owner'], ['Member 2', null, 2, 'member']]);

  const set = await call('PATCH', `/api/home/members/${b.id}`, { cookie, body: { display_name: '  Bea  ' } });
  assert.equal(set.status, 200);
  assert.equal(set.json.member.name, 'Bea');
  assert.equal(set.json.member.display_name, 'Bea');
  assert.equal(memberOf(w, B).display_name, 'Bea');
  // the next message of that member: the model knows the name
  await say(w, B, 'hello', decision({ reply: 'Hi.' }));
  assert.equal(w.brain.calls.at(-1).memberName, 'Bea');

  assert.equal((await call('PATCH', `/api/home/members/${b.id}`, { cookie, body: { display_name: 'Bella' } })).json.member.name, 'Bella', 'corrected');
  const cleared = await call('PATCH', `/api/home/members/${b.id}`, { cookie, body: { display_name: null } });
  assert.deepEqual([cleared.json.member.name, cleared.json.member.display_name], [null, 'Member 2']);
  assert.equal((await call('PATCH', `/api/home/members/${b.id}`, { cookie, body: { display_name: '   ' } })).status, 200, 'an empty text clears too');

  for (const bad of ['12345', 'a@b.co', 'x'.repeat(41), 'two\nlines', '<b>', 5, true]) {
    const res = await call('PATCH', `/api/home/members/${b.id}`, { cookie, body: { display_name: bad } });
    assert.deepEqual([res.status, res.json], [400, { error: 'invalid_name' }], JSON.stringify(bad));
  }
  assert.equal(memberOf(w, B).display_name, null, 'nothing bad was stored');

  assert.equal((await call('PATCH', `/api/home/members/${b.id}`, { body: { display_name: 'Eve' } })).status, 401, 'no session');
  assert.equal((await call('PATCH', `/api/home/members/${b.id}`, { cookie, body: { display_name: 'Eve' }, contentType: 'text/plain' })).status, 415, 'the CSRF guard');
  assert.equal((await call('PATCH', '/api/home/members/00000000-0000-4000-8000-000000000000', { cookie, body: { display_name: 'Eve' } })).status, 404);
  // a member of another home is out of reach
  await w.send(C, 'START');
  assert.equal((await call('PATCH', `/api/home/members/${memberOf(w, C).id}`, { cookie, body: { display_name: 'Eve' } })).status, 404);
  assert.equal(memberOf(w, C).display_name, null);
});

// ---- the name is personal text: sealed on disk ----

test('with a key the name is not readable in the database file or its WAL, however it was set; without a key it is (the control)', async (t) => {
  const NAMES = ['Quentin Fakename', 'Ottilie Invitee', 'Ferdinand Dashname'];
  async function story(dir, key) {
    const db = openDb(path.join(dir, 'app.db'), { dataKey: key });
    const brain = fakeBrain();
    const clock = { t: Date.now() - 60_000 };
    const deps = { db, brain, media: fakeMedia(), dataDir: dir, now: () => clock.t };
    const send = (sender, words) => handleInbound({ chatId: chatIdFor(sender), sender, text: words, media: [], isGroup: false }, deps);
    await send(A, 'START');
    brain.next = decision({ reply: 'Hi.', actions: [{ type: 'set_my_name', name: NAMES[0] }] });
    await send(A, `call me ${NAMES[0]}`);
    const owner = db.prepare("SELECT * FROM members WHERE role = 'owner'").get();
    addInvite(db, { homeId: owner.home_id, contact: B, lang: 'en', name: NAMES[1] });
    await send(B, 'hello');
    await send(C, 'START');
    await joinWithApproval({ db, send }, A, C);
    const third = db.prepare('SELECT * FROM members WHERE sender_hash NOT IN (?, ?)').all(owner.sender_hash, db.prepare("SELECT sender_hash FROM members WHERE role = 'member' ORDER BY joined_at LIMIT 1").get().sender_hash);
    assert.equal(third.length, 1);
    const { setHomeMemberName } = await import('../src/core/dashboard.js');
    assert.deepEqual(setHomeMemberName(db, { homeId: owner.home_id, memberId: third[0].id, name: NAMES[2] }), { ok: true });
    // every read path gives the name back
    assert.deepEqual(listMembers(db, owner.home_id).map((m) => m.display_name).sort(), [...NAMES].sort());
    assert.deepEqual([...memberNames(db, owner.home_id).values()].sort(), [...NAMES].sort());
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    db.close();
  }
  const plain = await tempDir(t);
  await story(plain, null);
  const control = new Set((await findInFiles(plain, NAMES)).map((f) => f.needle));
  for (const name of NAMES) assert.ok(control.has(name), `"${name}" is plain without a key`);
  const sealed = await tempDir(t);
  await story(sealed, KEY_A);
  assert.deepEqual(await findInFiles(sealed, NAMES), [], 'sealed with a key');
});

// ---- what a member may do ----

/** A household where B has joined; the owner is called Anna, B is called Bea, and Anna has saved a drill and a tent. */
async function twoPeople(options) {
  const w = await household([B], options);
  setMemberName(w.db, memberOf(w, A).id, 'Anna');
  setMemberName(w.db, memberOf(w, B).id, 'Bea');
  await say(w, A, 'drill and tent', decision({ reply: 'Saved.', actions: [add('garage', 'drill', 'tent')] }));
  return w;
}
const right = (w, who, rights) => setMemberRights(w.db, memberOf(w, who).id, rights);
const itemsLeft = (w) => catalog(w.db, memberOf(w, A).home_id, SYSTEM).map((i) => i.name).sort();
const deleteAction = (w, name) => ({ type: 'delete_item', item_id: catalog(w.db, memberOf(w, A).home_id, SYSTEM).find((i) => i.name === name).id });

test('rights: members start with delete on and erase off, the owner has both whatever is stored, and the owner\'s rights cannot be changed', async () => {
  const w = await twoPeople();
  const b = getMember(w.db, memberOf(w, B).id);
  assert.deepEqual([b.can_delete, b.can_erase, canDelete(b), canErase(b)], [1, 0, true, false]);
  const a = getMember(w.db, memberOf(w, A).id);
  w.db.prepare('UPDATE members SET can_delete = 0, can_erase = 0 WHERE id = ?').run(a.id);
  assert.deepEqual([canDelete(getMember(w.db, a.id)), canErase(getMember(w.db, a.id))], [true, true]);
  assert.deepEqual(setMemberRights(w.db, a.id, { canErase: false }), { ok: false, reason: 'cannot_change_owner' });
  assert.deepEqual(setMemberRights(w.db, 'nobody', { canErase: true }), { ok: false, reason: 'unknown_member' });
  assert.deepEqual(setMemberRights(w.db, b.id, { canDelete: false, canErase: true }), { ok: true });
  assert.deepEqual([canDelete(getMember(w.db, b.id)), canErase(getMember(w.db, b.id))], [false, true]);
  await w.cleanup();
});

test('rows and invites made before rights existed get the defaults when the database is opened, and an old invite gives a member with them', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, 'old.db');
  const first = openDb(file);
  const T = 1_800_000_000_000;
  const { home } = createHomeFor(first, { senderHash: 'h-owner', chatId: 'c1', now: T });
  first.prepare("INSERT INTO members (id, home_id, sender_hash, role, joined_at) VALUES ('m2', ?, 'h-two', 'member', ?)").run(home.id, T + 1);
  for (const column of ['can_delete', 'can_erase', 'name_ask', 'number']) first.exec(`ALTER TABLE members DROP COLUMN ${column}`);
  for (const column of ['can_delete', 'can_erase']) first.exec(`ALTER TABLE invites DROP COLUMN ${column}`);
  first.prepare("INSERT INTO invites (home_id, sender_hash, lang, name, hint, created_at) VALUES (?, 'h-guest', 'en', NULL, '', ?)").run(home.id, T);
  first.close();

  const db = openDb(file);
  const rows = db.prepare('SELECT id, number, can_delete, can_erase, name_ask FROM members ORDER BY joined_at').all().map((r) => ({ ...r }));
  assert.deepEqual(rows.map((r) => [r.number, r.can_delete, r.can_erase, r.name_ask]), [[1, 1, 0, null], [2, 1, 0, null]], 'numbers in join order, delete on, erase off');
  assert.deepEqual({ ...db.prepare('SELECT can_delete, can_erase FROM invites').get() }, { can_delete: 1, can_erase: 0 });
  const claimed = claimInvite(db, 'h-guest', { now: T + 5 });
  assert.deepEqual([claimed.member.number, claimed.member.can_delete, claimed.member.can_erase], [3, 1, 0]);
  assert.deepEqual([canDelete(claimed.member), canErase(claimed.member)], [true, false]);
  db.close();
  openDb(file).close(); // a second start changes nothing and does not fail
});

test('an invite carries the rights the owner chose; the invited person has exactly those once they write', async () => {
  const w = await household();
  const home = memberOf(w, A).home_id;
  assert.equal(addInvite(w.db, { homeId: home, contact: B, lang: 'en', canDelete: false, canErase: true, now: w.clock.t }).ok, true);
  assert.equal(addInvite(w.db, { homeId: home, contact: C, lang: 'en', now: w.clock.t }).ok, true);
  await w.send(B, 'hello');
  await w.send(C, 'hello');
  assert.deepEqual([memberOf(w, B).can_delete, memberOf(w, B).can_erase], [0, 1]);
  assert.deepEqual([memberOf(w, C).can_delete, memberOf(w, C).can_erase], [1, 0], 'the defaults');
  await w.cleanup();
});

test('somebody who joins with the home code and the owner\'s code has the defaults, and the owner is told it can be changed in the dashboard', async () => {
  const w = await household();
  const code = homeCode(w, A);
  await w.send(B, 'START');
  const asked = await w.send(B, `JOIN ${code}`);
  const done = await w.send(B, pinOf(asked));
  assert.deepEqual([memberOf(w, B).can_delete, memberOf(w, B).can_erase], [1, 0]);
  assert.equal(done.notify[0].parts[0].value, COPY.joinOwnerJoined.en('***02', null));
  assert.match(done.notify[0].parts[0].value, /can be changed in your dashboard\.$/);
  await w.cleanup();
});

test('dashboard: rights are in the owner\'s list only, switched one by one, and the owner\'s own cannot be touched; invites take them too', async (t) => {
  const w = await twoPeople();
  t.after(() => w.cleanup());
  w.deps.publicUrl = 'https://home.example';
  const { call, cookie } = await dashboard(t, w);
  const b = memberOf(w, B);
  const open = await call('GET', '/api/home');
  assert.equal(open.status, 401);
  assert.doesNotMatch(JSON.stringify(open.json), /can_delete|can_erase/, 'nothing about rights without the owner\'s session');

  const members = (await call('GET', '/api/home', { cookie })).json.members;
  assert.deepEqual(members.map((m) => [m.role, m.can_delete, m.can_erase]), [['owner', true, true], ['member', true, false]]);

  const on = await call('PATCH', `/api/home/members/${b.id}`, { cookie, body: { can_erase: true } });
  assert.equal(on.status, 200);
  assert.deepEqual([on.json.member.can_delete, on.json.member.can_erase], [true, true]);
  const off = await call('PATCH', `/api/home/members/${b.id}`, { cookie, body: { can_delete: false, can_erase: false } });
  assert.deepEqual([off.json.member.can_delete, off.json.member.can_erase], [false, false]);
  assert.deepEqual([memberOf(w, B).can_delete, memberOf(w, B).can_erase], [0, 0]);

  const owner = memberOf(w, A);
  const mine = await call('PATCH', `/api/home/members/${owner.id}`, { cookie, body: { can_erase: false } });
  assert.deepEqual([mine.status, mine.json], [400, { error: 'cannot_change_owner' }]);
  for (const body of [{ can_erase: 'yes' }, { can_delete: 1 }, { can_erase: null }]) {
    const res = await call('PATCH', `/api/home/members/${b.id}`, { cookie, body });
    assert.deepEqual([res.status, res.json], [400, { error: 'invalid_body' }], JSON.stringify(body));
  }
  assert.equal((await call('PATCH', `/api/home/members/${b.id}`, { cookie, body: { can_erase: true }, contentType: 'text/plain' })).status, 415);
  assert.equal((await call('PATCH', `/api/home/members/${b.id}`, { body: { can_erase: true } })).status, 401);

  const inv = await call('POST', '/api/home/invites', { cookie, body: { contact: '+10000000077', lang: 'en', can_delete: false, can_erase: true } });
  assert.deepEqual([inv.status, inv.json.invite.can_delete, inv.json.invite.can_erase], [201, false, true]);
  const plain = await call('POST', '/api/home/invites', { cookie, body: { contact: '+10000000078', lang: 'en' } });
  assert.deepEqual([plain.json.invite.can_delete, plain.json.invite.can_erase], [true, false]);
  assert.equal((await call('POST', '/api/home/invites', { cookie, body: { contact: '+10000000079', lang: 'en', can_erase: 'x' } })).status, 400);
});

test('erase: a member without the right is told no, kindly, by the app (not the model), and nothing is asked or changed', async () => {
  const w = await twoPeople();
  const r = await say(w, B, 'forget everything', decision({ reply: 'Sure, I will erase everything!', actions: [{ type: 'forget_all_request' }] }));
  assert.equal(text(r), COPY.eraseNotAllowed.en('Anna'));
  assert.match(text(r), /owner of the home \(Anna\) can change that/);
  assert.equal(getPending(w.db, memberOf(w, B).id, w.clock.t), null, 'no question was stored');
  assert.deepEqual(itemsLeft(w), ['drill', 'tent']);
  const yes = await say(w, B, 'yes', decision({ reply: 'Fine.' }));
  assert.equal(text(yes), 'Fine.', 'a lone "yes" is an ordinary message');
  assert.deepEqual(itemsLeft(w), ['drill', 'tent']);
  await w.cleanup();
});

test('erase: a member with the right asks, confirms, and the owner is told who did it; an erase by the owner is not announced', async () => {
  const w = await twoPeople();
  right(w, B, { canErase: true });
  const ask = await say(w, B, 'forget everything', decision({ reply: 'Sure!', actions: [{ type: 'forget_all_request' }] }));
  assert.equal(text(ask), COPY.forgetAsk.en(2));
  assert.equal(ask.notify, undefined, 'only the question so far');
  const done = await w.send(B, 'yes');
  assert.equal(text(done), COPY.forgotten.en);
  assert.deepEqual(itemsLeft(w), []);
  assert.equal(done.notify.length, 1);
  assert.equal(done.notify[0].chatId, chatIdFor(A));
  assert.equal(done.notify[0].parts[0].value, COPY.erasedByMember.en('***02', 'Bea'));
  assert.match(done.notify[0].parts[0].value, /^Bea \(\*\*\*02\) erased your home's whole memory\./);

  await say(w, A, 'drill', decision({ actions: [add('garage', 'drill')] }));
  await say(w, A, 'forget everything', decision({ reply: 'Sure!', actions: [{ type: 'forget_all_request' }] }));
  const own = await w.send(A, 'yes');
  assert.equal(text(own), COPY.forgotten.en);
  assert.equal(own.notify, undefined, 'the owner needs no message about their own erase');
  await w.cleanup();
});

test('erase: a right taken away between the question and the "yes" counts, and nothing is erased', async () => {
  const w = await twoPeople();
  right(w, B, { canErase: true });
  await say(w, B, 'forget everything', decision({ actions: [{ type: 'forget_all_request' }] }));
  assert.equal(getPending(w.db, memberOf(w, B).id, w.clock.t).kind, 'confirm_forget');
  right(w, B, { canErase: false });
  const r = await w.send(B, 'yes');
  assert.equal(text(r), COPY.eraseNotAllowed.en('Anna'));
  assert.equal(r.notify, undefined);
  assert.deepEqual(itemsLeft(w), ['drill', 'tent']);
  assert.equal(getPending(w.db, memberOf(w, B).id, w.clock.t), null, 'the question is closed');
  await w.cleanup();
});

test('delete: a member without the right deletes nothing, the others in the same message still run, and the reply says what really happened', async () => {
  const w = await twoPeople();
  right(w, B, { canDelete: false });
  const alone = await say(w, B, 'delete the drill', decision({ reply: 'Deleted the drill.', actions: [deleteAction(w, 'drill')] }));
  assert.equal(text(alone), COPY.deleteNotAllowed.en('Anna'));
  assert.doesNotMatch(text(alone), /Deleted the drill/);
  assert.deepEqual(itemsLeft(w), ['drill', 'tent']);

  const mixed = await say(w, B, 'delete the drill and save the saw in the shed', decision({ reply: 'Deleted the drill and saved the saw.', actions: [deleteAction(w, 'drill'), add('shed', 'saw')] }));
  assert.equal(text(mixed), COPY.deleteNotAllowedRest.en('Anna'));
  assert.deepEqual(itemsLeft(w), ['drill', 'saw', 'tent'], 'the save ran, the delete did not');
  await w.cleanup();
});

test('delete: with the right (the default) it works; the owner always may; a move or a rename is not a delete', async () => {
  const w = await twoPeople();
  const ok = await say(w, B, 'delete the drill', decision({ reply: 'Deleted the drill.', actions: [deleteAction(w, 'drill')] }));
  assert.equal(text(ok), 'Deleted the drill.');
  assert.deepEqual(itemsLeft(w), ['tent']);
  w.db.prepare('UPDATE members SET can_delete = 0 WHERE id = ?').run(memberOf(w, A).id); // whatever is stored for the owner
  await say(w, A, 'delete the tent', decision({ reply: 'Deleted the tent.', actions: [deleteAction(w, 'tent')] }));
  assert.deepEqual(itemsLeft(w), []);

  const w2 = await twoPeople();
  right(w2, B, { canDelete: false });
  const tent = catalog(w2.db, memberOf(w2, A).home_id, SYSTEM).find((i) => i.name === 'tent');
  const moved = await say(w2, B, 'the tent is in the attic', decision({ reply: 'Moved.', actions: [{ type: 'move_item', item_id: tent.id, new_place: 'attic' }] }));
  assert.equal(text(moved), 'Moved.');
  await w.cleanup();
  await w2.cleanup();
});

test('undo of one\'s own save still works for a member who may not delete', async () => {
  const w = await twoPeople();
  right(w, B, { canDelete: false });
  await say(w, B, 'saw in the shed', decision({ reply: 'Saved.', actions: [add('shed', 'saw')] }));
  assert.deepEqual(itemsLeft(w), ['drill', 'saw', 'tent']);
  const undone = await w.send(B, 'undo');
  assert.match(text(undone), /^Undone/);
  assert.deepEqual(itemsLeft(w), ['drill', 'tent']);

  await say(w, B, 'saw in the shed', decision({ reply: 'Saved.', actions: [add('shed', 'saw')] }));
  const byModel = await say(w, B, 'oops, take that back', decision({ reply: 'Undone.', actions: [{ type: 'undo' }] }));
  assert.equal(text(byModel), 'Undone.');
  assert.deepEqual(itemsLeft(w), ['drill', 'tent']);
  await w.cleanup();
});

test('a member who becomes the owner when the owner moves out has both rights; the one who moved starts with the defaults', async () => {
  const w = await twoPeople();
  await w.send(D, 'START');
  const bBefore = getMember(w.db, memberOf(w, B).id);
  assert.deepEqual([bBefore.can_delete, bBefore.can_erase], [1, 0]);
  await joinWithApproval(w, D, A); // A leaves her home for D's: B is next in line
  const heir = getMember(w.db, memberOf(w, B).id);
  assert.equal(heir.role, 'owner');
  assert.deepEqual([canDelete(heir), canErase(heir)], [true, true], 'the owner always has both, the stored 0 does not matter');
  const mover = getMember(w.db, memberOf(w, A).id);
  assert.deepEqual([mover.role, mover.can_delete, mover.can_erase, mover.number], ['member', 1, 0, 2]);

  const heirErase = await say(w, B, 'forget everything', decision({ actions: [{ type: 'forget_all_request' }] }));
  assert.equal(text(heirErase), COPY.forgetAsk.en(2));
  const moverErase = await say(w, A, 'forget everything', decision({ actions: [{ type: 'forget_all_request' }] }));
  assert.match(text(moverErase), /^You're not allowed to erase the whole home/);
  await w.cleanup();
});

// ---- joining ----

test('a person has at most 3 join requests an hour and a home 10; one person never uses up the home\'s ten', () => {
  const db = openDb(':memory:');
  const T = 1_800_000_000_000;
  const owner = createHomeFor(db, { senderHash: 'h-owner', chatId: 'chat-owner', now: T });
  const homes = [1, 2, 3].map((i) => createHomeFor(db, { senderHash: `h-home-${i}`, chatId: `chat-home-${i}`, now: T }).home);
  const people = Array.from({ length: MAX_OWNER_NOTICES_PER_HOUR + 1 }, (_, i) => createHomeFor(db, { senderHash: `h-${i}`, chatId: `chat-${i}`, hint: `***${i}`, now: T }).member);
  const ask = (member, code, now = T) => requestJoin(db, { member, code, hint: member.hint ?? '', chatId: member.chat_id, now }).status;
  const toOwner = () => db.prepare('SELECT COUNT(*) AS n FROM join_requests WHERE home_id = ?').get(owner.home.id).n;

  // one person: three questions to three homes, then no more, whatever home they ask
  const keen = people[0];
  assert.equal(MAX_REQUESTS_PER_SENDER_PER_HOUR, 3);
  assert.deepEqual(homes.map((h, i) => ask(keen, h.invite_code, T + i)), ['created', 'created', 'created']);
  assert.equal(ask(keen, owner.home.invite_code, T + 4), 'requester_busy');
  assert.equal(ask(keen, homes[0].invite_code, T + 5), 'requester_busy');
  assert.equal(toOwner(), 0, 'what they were refused never counted against the other home');
  // a home takes ten in an hour from different people, the eleventh waits
  const statuses = people.slice(1).map((m, i) => ask(m, owner.home.invite_code, T + 10 + i));
  assert.deepEqual(statuses, [...Array(MAX_OWNER_NOTICES_PER_HOUR).fill('created')]);
  assert.equal(ask(people[0], owner.home.invite_code, T + 100), 'requester_busy', 'busy people are stopped by their own count first');
  const extra = createHomeFor(db, { senderHash: 'h-extra', chatId: 'chat-extra', now: T }).member;
  assert.equal(ask(extra, owner.home.invite_code, T + 200), 'owner_busy');
  assert.equal(ask(extra, owner.home.invite_code, T + HOUR + 300), 'created', 'an hour later it starts over');
  assert.equal(ask(keen, owner.home.invite_code, T + HOUR + 400), 'created');
});

test('a join that is refused or throttled for a new sender makes no home for them and gets no full welcome', async () => {
  const w = await household();
  const code = homeCode(w, A);
  const home = memberOf(w, A).home_id;
  for (let i = 0; i < MAX_OWNER_NOTICES_PER_HOUR; i++) insertRequest(w.db, { homeId: home, senderHash: `x-${i}`, hint: '***00', pin: '1111', createdAt: w.clock.t });
  const members = count(w.db, 'members');
  const homes = count(w.db, 'homes');
  const busy = await w.send(E, `JOIN ${code}`);
  assert.equal(text(busy), COPY.joinTryLater.en);
  assert.equal(busy.notify, undefined, 'the owner is not asked');
  assert.deepEqual([count(w.db, 'members'), count(w.db, 'homes')], [members, homes], 'no member, no home');
  assert.doesNotMatch(text(busy), /JOIN [A-Z]+-\d+/, 'no welcome with a code of a home of their own');

  // the owner cannot be reached: the same
  w.db.prepare('UPDATE members SET chat_id = NULL WHERE id = ?').run(memberOf(w, A).id);
  const unreachable = await w.send(D, `JOIN ${code}`);
  assert.equal(text(unreachable), COPY.joinOwnerUnreachable.en);
  assert.deepEqual([count(w.db, 'members'), count(w.db, 'homes')], [members, homes]);

  // the next message of that person starts a home the usual way
  w.brain.next = decision({ reply: 'Saved.', actions: [add('shed', 'saw')] });
  assert.equal(text(await w.send(E, 'saw in the shed')), `Saved.\n\n${COPY.welcomeLine.en(homeCodeOfChat(w.db, chatIdFor(E)))}`);
  assert.equal(count(w.db, 'homes'), homes + 1);
  await w.cleanup();
});

test('the owner is told who asks to join by name when the person has one, else by the masked contact', async () => {
  const w = await household();
  const code = homeCode(w, A);
  await w.send(B, 'START');
  const unnamed = await w.send(B, `JOIN ${code}`);
  assert.match(unnamed.notify[0].parts[0].value, /^Someone \(\*\*\*02\) wants to join your home\./);
  assert.doesNotMatch(unnamed.notify[0].summary, /\d{4}/, 'the log never has the code');

  await w.send(C, 'START');
  setMemberName(w.db, memberOf(w, C).id, 'Cleo');
  const named = await w.send(C, `JOIN ${code}`);
  assert.match(named.notify[0].parts[0].value, /^Cleo \(\*\*\*03\) wants to join your home\./);
  assert.doesNotMatch(named.notify[0].summary, /Cleo|\d{4}/, 'the log has neither the name nor the code');
  const joined = await w.send(C, pinOf(named));
  assert.equal(joined.notify[0].parts[0].value, COPY.joinOwnerJoined.en('***03', 'Cleo'));
  assert.match(joined.notify[0].parts[0].value, /^Cleo \(\*\*\*03\) joined your home\./);
  await w.cleanup();
});

test('parsePinInText: exactly one separate group of four digits in a short sentence, and nothing else', () => {
  assert.equal(parsePinInText("it's 4821"), '4821');
  assert.equal(parsePinInText('The code is 4821, thanks!'), '4821');
  assert.equal(parsePinInText('الرمز ٤٨٢١'), '4821');
  assert.equal(parsePinInText('der Code ist 0042.'), '0042');
  for (const no of ['', 'hello', '123', '12345', 'it is 4821 or 1234', 'ref a4821', '4821x', 'version 4.8.2.1', 'on 12.2026', '1999-2026', 'x'.repeat(130) + ' 4821', null]) {
    assert.equal(parsePinInText(no), null, String(no));
  }
});

test('a four-digit group inside a sentence is the one-time code only while the sender has an open request; wrong tries count for the lock', async () => {
  const w = await household([]);
  const code = homeCode(w, A);
  // no request: a sentence with four digits is an ordinary message
  await w.send(B, 'START');
  w.brain.next = decision({ reply: 'Noted.' });
  const before = w.brain.calls.length;
  assert.equal(text(await w.send(B, 'my pin is 4821')), 'Noted.');
  assert.equal(w.brain.calls.length, before + 1, 'it went to the model');

  const asked = await w.send(B, `JOIN ${code}`);
  const pin = pinOf(asked);
  const wrong = String((Number(pin) + 1) % 10000).padStart(4, '0');
  const calls = w.brain.calls.length;
  assert.match(text(await w.send(B, `${pin} or ${wrong}`)), /Noted\./, 'two groups are no code and cost no try');
  assert.equal(w.brain.calls.length, calls + 1);
  assert.match(text(await w.send(B, `the code is ${wrong}`)), /2 tries left/);
  assert.match(text(await w.send(B, `hmm ${wrong}`)), /1 try left/);
  assert.match(text(await w.send(B, `it was ${wrong}`)), /Too many wrong codes/);
  assert.equal(memberOf(w, B).home_id === memberOf(w, A).home_id, false, 'locked, not joined');
  assert.match(text(await w.send(B, pin)), /Too many wrong codes/, 'even the right code is refused once locked');
  assert.equal(text(await w.send(B, `it's ${pin}`)), 'Noted.', 'a locked request is no longer open: a sentence is an ordinary message again');

  // a fresh request: the right code in a sentence joins
  w.clock.t += HOUR + 1000;
  const second = await w.send(B, `JOIN ${code}`);
  const joined = await w.send(B, `Here you go: ${pinOf(second)}`);
  assert.match(text(joined), /^You're in!/);
  assert.equal(memberOf(w, B).home_id, memberOf(w, A).home_id);
  await w.cleanup();
});

test('the welcome of a new member is in the language of their message, else the home\'s language', async () => {
  const w = await household();
  w.db.prepare("UPDATE members SET preferred_lang = 'de' WHERE id = ?").run(memberOf(w, A).id);
  const code = homeCode(w, A);
  await w.send(B, 'START');
  const bare = await w.send(B, `JOIN ${code}`);
  assert.equal(text(await w.send(B, pinOf(bare))), COPY.joined.de, 'a bare code says nothing about a language: the home\'s German');

  await w.send(C, 'START');
  const arabic = await w.send(C, `JOIN ${code}`);
  assert.equal(text(await w.send(C, `الرمز ${pinOf(arabic)}`)), COPY.joined.ar, 'the message was Arabic');

  await w.send(D, 'START');
  const english = await w.send(D, `JOIN ${code}`);
  assert.equal(text(await w.send(D, `here is the code, thank you, it is ${pinOf(english)} and I hope that you are well`)), COPY.joined.en, 'the message was English');
  await w.cleanup();
});

// ---- how to add somebody ----

test('"how do I add my wife?": the owner gets the real way (home code and dashboard), a member the one with the owner\'s code; the model\'s words never go out', async () => {
  const w = await household([B]);
  const code = homeCode(w, A);
  const act = decision({ lang: 'en', reply: 'Ask your owner to add her.', actions: [{ type: 'invite_help' }] });
  const owner = await say(w, A, 'how do I add my wife?', act);
  assert.equal(text(owner), COPY.inviteHelpOwner.en(code));
  assert.match(text(owner), new RegExp(`JOIN ${code}`));
  assert.match(text(owner), /dashboard/);
  assert.doesNotMatch(text(owner), /ask your owner/i);
  const member = await say(w, B, 'how do I add my wife?', act);
  assert.equal(text(member), COPY.inviteHelpMember.en(code));
  assert.match(text(member), new RegExp(`JOIN ${code}`));
  assert.match(text(member), /ask the owner/i);
  assert.doesNotMatch(text(member), /dashboard/, 'a member has none');
  // other languages exist
  const de = await say(w, A, 'wie füge ich meine Frau hinzu?', decision({ lang: 'de', reply: 'x', actions: [{ type: 'invite_help' }] }));
  assert.equal(text(de), COPY.inviteHelpOwner.de(code));
  await w.cleanup();
});

test('the model is told whether the member is the owner', async () => {
  const w = await household([B]);
  await say(w, A, 'hi', decision({ reply: 'Hi.' }));
  await say(w, B, 'hi', decision({ reply: 'Hi.' }));
  assert.deepEqual(w.brain.calls.map((c) => c.memberRole), ['owner', 'member']);
  await w.cleanup();
});
