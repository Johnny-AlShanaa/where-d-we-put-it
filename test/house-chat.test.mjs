// "Show me the house" over iMessage: the words that ask for it, the short note and the follow-up job, the picture going out
// alone as a media part, the honest answers when it cannot be made, what stays private in a group chat, the help line and the
// web try-out line. Fake brain, fake media, fake renderer: no network, no key.
import assert from 'node:assert/strict';
import test from 'node:test';
import { COPY, fixedReply, handleInbound } from '../src/agent.js';
import { SYSTEM } from '../src/core/secret.js';
import { countItems, getPending } from '../src/core/items.js';
import { groupHome } from '../src/core/groups.js';
import { createDemoSandbox, DEMO_HOUSE } from '../src/demo.js';
import { handleGroup } from '../src/group.js';
import { createDailyBudget } from '../src/home-export.js';
import { HOUSE_MARKER, createHouseMaker } from '../src/house-picture.js';
import { createInboundProcessor } from '../src/inbound.js';
import { LuxorError } from '../src/luxor.js';
import { fakeJpeg, fakePng } from './luxor-fake.mjs';
import { chatIdFor, decision, fakeBrain, joinWithApproval, makeWorld, memberRowByChat } from './helpers.mjs';

const A = '+10000000001';
const B = '+10000000002';
const D = '+10000000004';
const PAGE = `<script>window.__HOUSE__ = ${HOUSE_MARKER};</script>`;
const text = (reply) => reply.parts[0].value;
const homeOf = (w, sender) => memberRowByChat(w.db, chatIdFor(sender)).home_id;
const addAction = (place, names) => ({ type: 'add_items', place, use_photo: false, items: names.map((name) => ({ name })) });
const HOUR = 3_600_000;

/** A world with a home owned by A, three things saved, and a house maker on a fake renderer. */
async function setup(t, { render, configured = () => true, cap = 100, saved = true, limits } = {}) {
  const w = await makeWorld();
  t.after(() => w.cleanup());
  w.drawn = [];
  w.budget = createDailyBudget({ cap, now: () => w.clock.t });
  w.maker = createHouseMaker({
    page: PAGE,
    budget: w.budget,
    configured,
    now: () => w.clock.t,
    limits,
    render:
      render ??
      (async (job) => {
        w.drawn.push(job);
        return { image: fakeJpeg(), mime: 'image/jpeg', width: 1080, height: 1320, proof: { sessionId: 'sbx_1' } };
      }),
  });
  w.deps.house = w.maker;
  await w.send(A, 'START');
  if (saved) {
    w.brain.next = decision({ reply: 'Saved.', actions: [addAction('Garage', ['Camping stove', 'Winter tyres']), addAction('Office', ['Passports'])] });
    await w.send(A, 'camping stove and tyres in the garage, passports in the office');
    assert.equal(countItems(w.db, homeOf(w, A), SYSTEM), 3);
  }
  w.brain.calls.length = 0;
  w.brain.next = decision({ reply: 'THE MODEL ANSWERED' });
  return w;
}

test('"show me the house": a short note now, the job later, and the model is never asked', async (t) => {
  const w = await setup(t);
  const reply = await w.send(A, 'show me the house');
  assert.equal(text(reply), COPY.houseAck.en);
  assert.equal(reply.parts.length, 1);
  assert.equal(w.brain.calls.length, 0, 'answered here, never by the model');
  assert.equal(reply.followUp.chatId, chatIdFor(A));
  assert.equal(typeof reply.followUp.job, 'function');
  assert.equal(typeof reply.followUp.cancel, 'function');
  assert.equal(w.drawn.length, 0, 'the sandbox is not started before the note is delivered');
  reply.followUp.cancel();
});

test('the job: the picture goes out alone as one media part with its own type, and the summary says what it is', async (t) => {
  const w = await setup(t);
  const reply = await w.send(A, 'show me the house');
  const out = await reply.followUp.job();
  assert.deepEqual(out.parts.map((p) => p.type), ['media'], 'no text part next to the picture');
  assert.match(out.parts[0].attachment_id, /^att_doc_/);
  assert.equal(w.media.documents.length, 1);
  const doc = w.media.documents[0];
  assert.equal(doc.filename, 'house.jpg');
  assert.equal(doc.contentType, 'image/jpeg');
  assert.deepEqual([...doc.data], [...fakeJpeg()]);
  assert.equal(out.summary, '[picture of the house]');
  assert.equal(text(out.ifSendFails), COPY.houseSendFailed.en);

  // what was drawn: this home's things, at the agreed size
  assert.equal(w.drawn.length, 1);
  assert.deepEqual([w.drawn[0].width, w.drawn[0].height], [1080, 1320]);
  for (const name of ['Camping stove', 'Winter tyres', 'Passports', 'Garage', 'Office']) assert.ok(w.drawn[0].html.includes(name), name);
});

test('a PNG (a machine without ImageMagick) goes out as a PNG with its own type', async (t) => {
  const w = await setup(t, { render: async () => ({ image: fakePng(), mime: 'image/png', width: 1080, height: 1320, proof: {} }) });
  const reply = await w.send(A, 'show me the house');
  const out = await reply.followUp.job();
  assert.equal(w.media.documents[0].filename, 'house.png');
  assert.equal(w.media.documents[0].contentType, 'image/png');
  assert.deepEqual(out.parts.map((p) => p.type), ['media']);
});

test('every language: the note comes in the asker\'s language (what the message shows, else what the member spoke before) and the page is drawn in it', async (t) => {
  const w = await setup(t, { limits: { home: { limit: 100, windowMs: HOUR } } });
  const cases = [
    ['zeig mir das Haus', 'de'],
    ['muéstrame la casa', 'es'],
    ['montre-moi la maison', 'fr'],
    ['فرجيني البيت', 'ar'],
    ['show me the house', 'en'],
  ];
  for (const [said, lang] of cases) {
    // the language the member spoke last is remembered from the model's answers (the short sentence alone may not show it)
    w.brain.next = decision({ lang, reply: 'ok' });
    await w.send(A, 'where is the stove');
    w.brain.calls.length = 0;
    const reply = await w.send(A, said);
    assert.equal(text(reply), COPY.houseAck[lang], lang);
    await reply.followUp.job();
    assert.ok(w.drawn.at(-1).html.includes(`"lang":"${lang}"`), `the page is told ${lang}`);
    assert.equal(w.brain.calls.length, 0, 'the picture never asks the model');
  }
});

test('many ways of asking, in five languages, all reach the picture and none the model', async (t) => {
  const w = await setup(t, { limits: { home: { limit: 1000, windowMs: HOUR } }, cap: 1000 });
  const asks = [
    'Show me the house!', 'can you draw our home?', 'send me a picture of the house', 'what does our home look like?', 'Tag, show me the house please',
    'أرني البيت', 'صورة بيتنا', 'ارسم لي بيتنا',
    'Zeig mir bitte das Haus', 'wie sieht unser Zuhause aus?', 'schick mir ein Bild vom Haus',
    'enséñame mi casa', 'dibuja la casa', '¿cómo es nuestra casa?',
    'dessine la maison', 'plan de la maison', 'à quoi ressemble notre maison ?',
  ];
  for (const said of asks) {
    const reply = await w.send(A, said);
    assert.ok(reply.followUp, said);
    reply.followUp.cancel();
  }
  assert.equal(w.brain.calls.length, 0);
});

test('sentences that are not that go to the model as before', async (t) => {
  const w = await setup(t);
  for (const said of ['where are the house keys?', 'show me the garage', 'the map of Berlin is in the office', 'where is the picture of the house?']) {
    const reply = await w.send(A, said);
    assert.equal(text(reply), 'THE MODEL ANSWERED', said);
    assert.equal(reply.followUp, undefined);
  }
  assert.equal(w.brain.calls.length, 4);
  assert.equal(w.budget.used, 0);
});

test('a saved thing named in the sentence keeps it with the model ("House map")', async (t) => {
  const w = await setup(t);
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('Drawer', ['House map'])] });
  await w.send(A, 'the house map is in the drawer');
  w.brain.calls.length = 0;
  w.brain.next = decision({ reply: 'THE MODEL ANSWERED' });
  const named = await w.send(A, 'show me the house map');
  assert.equal(text(named), 'THE MODEL ANSWERED');
  assert.equal(named.followUp, undefined);
  const plain = await w.send(A, 'show me the house');
  assert.equal(text(plain), COPY.houseAck.en);
  plain.followUp.cancel();
});

test('not with a photo, and not while a question is open: those go on as before', async (t) => {
  const w = await setup(t);
  // with a photo
  w.brain.next = decision({ reply: 'THE MODEL ANSWERED' });
  const withPhoto = await w.send(A, 'show me the house', w.photo());
  assert.equal(withPhoto.followUp, undefined);
  assert.equal(w.brain.calls.length, 1, 'the model got the message with its photo');

  // while "forget everything" waits for a yes or no: the message cancels it and goes on to the model
  w.brain.next = decision({ reply: 'Sure!', actions: [{ type: 'forget_all_request' }] });
  await w.send(A, 'forget everything');
  const member = memberRowByChat(w.db, chatIdFor(A));
  assert.equal(getPending(w.db, member.id, w.clock.t).kind, 'confirm_forget');
  w.brain.next = decision({ reply: 'THE MODEL ANSWERED' });
  const before = w.brain.calls.length;
  const open = await w.send(A, 'show me the house');
  assert.equal(open.followUp, undefined);
  assert.equal(w.brain.calls.length, before + 1);
  assert.equal(getPending(w.db, member.id, w.clock.t), null, 'the question is over');
  assert.equal(countItems(w.db, homeOf(w, A), SYSTEM), 3, 'nothing was erased');

  // the next time, with nothing open, it is the picture
  const again = await w.send(A, 'show me the house');
  assert.equal(text(again), COPY.houseAck.en);
  again.followUp.cancel();
});

test('another member of the home can ask, and the picture goes back to the one who asked', async (t) => {
  const w = await setup(t);
  await w.send(B, 'START');
  await joinWithApproval(w, A, B);
  const reply = await w.send(B, 'show me the house');
  assert.equal(reply.followUp.chatId, chatIdFor(B));
  await reply.followUp.job();
  assert.ok(w.drawn[0].html.includes('Camping stove'));
  assert.equal(w.budget.used, 1);
});

test('a thing kept secret from the asker never reaches the picture', async (t) => {
  const w = await setup(t);
  await w.send(B, 'START');
  await joinWithApproval(w, A, B);
  const mia = memberRowByChat(w.db, chatIdFor(B));
  const { addItems } = await import('../src/core/items.js');
  addItems(w.db, {
    home: homeOf(w, A),
    member: memberRowByChat(w.db, chatIdFor(A)).id,
    place: 'Attic, behind the tarp',
    items: [{ name: 'Surprise present', description: '', tags: [], seasonal: null }],
    secret: { from: [mia.id], names: ['Mia'], until: '2999-01-01' },
    now: w.clock.t,
  });
  for (const sender of [A, B]) {
    const reply = await w.send(sender, 'show me the house');
    await reply.followUp.job();
    assert.equal(w.drawn.at(-1).html.includes('Surprise present'), false, `${sender}: a picture is passed around, so no secret is on it`);
    assert.equal(w.drawn.at(-1).html.includes('Attic'), false);
  }
});

test('the first message of a new person: a home with nothing in it, so there is nothing to draw, said honestly', async (t) => {
  const w = await setup(t, { saved: false });
  const reply = await w.send('+10000000009', 'show me the house');
  assert.match(text(reply), new RegExp(COPY.houseEmpty.en.slice(0, 30)));
  assert.equal(reply.followUp, undefined);
  assert.equal(w.brain.calls.length, 0);
  assert.equal(w.budget.used, 0);
  assert.equal(w.drawn.length, 0);
});

test('an empty home: "nothing saved yet", no sandbox, no cost', async (t) => {
  const w = await setup(t, { saved: false });
  const reply = await w.send(A, 'show me the house');
  assert.equal(text(reply), COPY.houseEmpty.en);
  assert.equal(reply.followUp, undefined);
  assert.equal(w.budget.used, 0);
});

test('no Luxor key or snapshot, no maker, or no way to upload: one honest line, no job, never a fake picture', async (t) => {
  const off = await setup(t, { configured: () => false });
  let reply = await off.send(A, 'show me the house');
  assert.equal(text(reply), COPY.houseUnavailable.en);
  assert.equal(reply.followUp, undefined);
  assert.equal(off.drawn.length, 0);

  const bare = { ...off.deps };
  delete bare.house;
  reply = await handleInbound({ eventId: 'e1', chatId: chatIdFor(A), isGroup: false, sender: A, service: 'iMessage', text: 'show me the house', media: [] }, bare);
  assert.equal(text(reply), COPY.houseUnavailable.en);
  assert.equal(reply.followUp, undefined);

  const noUpload = await setup(t);
  noUpload.deps.media = { ...noUpload.deps.media, documentToOutboundPart: undefined };
  reply = await noUpload.send(A, 'show me the house');
  assert.equal(text(reply), COPY.houseUnavailable.en);
  assert.equal(noUpload.budget.used, 0, 'nothing was reserved');
});

test('a home gets 6 pictures an hour and the whole app has a daily cap; both are honest short answers', async (t) => {
  const w = await setup(t, { cap: 7 });
  const jobs = [];
  for (let i = 0; i < 6; i++) {
    const r = await w.send(A, `show me the house ${i % 2 ? 'please' : ''}`.trim());
    assert.equal(text(r), COPY.houseAck.en, `picture ${i + 1}`);
    jobs.push(r.followUp);
  }
  const seventh = await w.send(A, 'show me the house');
  assert.equal(text(seventh), COPY.houseLimit.en);
  assert.equal(seventh.followUp, undefined);
  assert.equal(w.budget.used, 6);

  w.clock.t += 61 * 60_000;
  const next = await w.send(A, 'show me the house');
  assert.equal(text(next), COPY.houseAck.en);
  const last = await w.send(A, 'show me the house');
  assert.equal(text(last), COPY.houseUnavailable.en, 'the daily cap of the whole app is used up (7)');
  for (const f of [...jobs, next.followUp]) f.cancel();
});

test('cancel gives the reservation back when the note could not be sent', async (t) => {
  const w = await setup(t);
  const reply = await w.send(A, 'show me the house');
  assert.equal(w.budget.used, 1);
  reply.followUp.cancel();
  assert.equal(w.budget.used, 0);
});

test('a failed drawing is an honest text and no file; the log has the error code only', async (t) => {
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  t.after(() => {
    console.error = original;
  });
  const w = await setup(t, { render: async () => { throw new LuxorError('RENDER_FAILED', 'the sandbox said: Camping stove secret text'); } });
  const reply = await w.send(A, 'show me the house');
  const out = await reply.followUp.job();
  assert.deepEqual(out.parts.map((p) => p.type), ['text']);
  assert.equal(out.parts[0].value, COPY.houseUnavailable.en);
  assert.equal(w.media.documents.length, 0);
  assert.ok(errors.some((e) => e.includes('RENDER_FAILED')));
  assert.equal(errors.join('\n').includes('Camping stove'), false);
});

test('a failed upload of the picture is also an honest text', async (t) => {
  const w = await setup(t);
  w.media.failDocument = true;
  const reply = await w.send(A, 'show me the house');
  const out = await reply.followUp.job();
  assert.equal(out.parts[0].value, COPY.houseUnavailable.en);
});

// ---- in the family group ----

function fakeLinq() {
  return { startTyping: async () => {}, stopTyping: async () => {} };
}

test('in a group chat the picture is private: one line, nothing drawn, nothing counted, no model; for members, for guests and for an owner who has not linked the group yet', async (t) => {
  const w = await setup(t);
  w.deps.linq = fakeLinq();
  await w.send(B, 'START');
  await joinWithApproval(w, A, B);
  const group = 'group_house_1';
  let n = 0;
  const say = (sender, said) => handleGroup({ eventId: `g${++n}`, messageId: `gm_${n}`, chatId: group, isGroup: true, sender, service: 'iMessage', text: said, media: [], mentionsMe: false }, w.deps);

  // not linked yet: the owner asks, nothing is linked by it
  const unlinked = await say(A, 'Tag, show me the house');
  assert.equal(text(unlinked), COPY.groupPrivate.en);
  assert.equal(groupHome(w.db, group), null, 'asking for the picture does not link the group');

  // linked: a member, the owner and somebody who is not in the home
  await say(A, 'Tag, hi');
  assert.ok(groupHome(w.db, group));
  for (const sender of [A, B, D]) {
    for (const said of ['Tag, show me the house', 'Tag, zeig mir das Haus', 'Tag, فرجيني البيت']) {
      const r = await say(sender, said);
      assert.equal(text(r), COPY.groupPrivate[said.includes('zeig') ? 'de' : said.includes('فرج') ? 'ar' : 'en'], `${sender} ${said}`);
      assert.equal(r.followUp, undefined);
    }
  }
  assert.equal(w.brain.calls.length, 0);
  assert.equal(w.budget.used, 0);
  assert.equal(w.drawn.length, 0);

  // an ordinary question in the group still goes to the model
  const ordinary = await say(B, 'Tag, where are the passports?');
  assert.equal(text(ordinary), 'THE MODEL ANSWERED');
});

test('the help text has the line in all five languages', () => {
  const lines = {
    en: 'Say "show me the house" and I draw it with everything in its room.',
    ar: 'قل "فرجيني البيت" وسأرسمه لك مع كل غرض في غرفته.',
    de: 'Sag "zeig mir das Haus" und ich zeichne es mit allem in seinem Zimmer.',
    es: 'Di "muéstrame la casa" y la dibujo con todo en su habitación.',
    fr: 'Dis "montre-moi la maison" et je la dessine avec chaque chose dans sa pièce.',
  };
  for (const [lang, line] of Object.entries(lines)) {
    const help = fixedReply('help', lang, 'MAPLE-42');
    assert.ok(help.includes(line), lang);
    assert.equal(help.split(line).length, 2, `${lang}: once`);
  }
});

test('the web try-out says what iMessage does and points to the button, and makes nothing itself', async () => {
  const brain = fakeBrain();
  brain.next = decision({ reply: 'Here is your house!' });
  const sandbox = createDemoSandbox({ brain });
  await sandbox.reply({ text: 'the camping stove is in the garage', session: 'session-aaaa1111' });
  brain.next = decision({ reply: 'Here is your house!' });
  const calls = brain.calls.length;
  const out = await sandbox.reply({ text: 'show me the house', session: 'session-aaaa1111' });
  assert.equal(out.reply, DEMO_HOUSE);
  assert.equal(out.followUp, undefined);
  assert.equal(brain.calls.length, calls, 'the model was not asked');
  assert.equal(DEMO_HOUSE, 'Over iMessage I draw your house and send you the picture. On this page, press "Draw this house" below and watch a real machine do it.');
  assert.doesNotMatch(DEMO_HOUSE, /[\u2013\u2014]/);
});

// ---- delivery in inbound.js ----

function event({ chat, sender, value }) {
  return {
    event_type: 'message.received',
    event_id: `evt_${Math.random().toString(16).slice(2)}`,
    data: { chat: { id: chat, is_group: false }, sender_handle: { handle: sender, service: 'iMessage' }, parts: [{ type: 'text', value }] },
  };
}

test('the whole path: real agent, real inbound: question, note, then the picture as one media part to the same chat; the log has no file name or id', async (t) => {
  const w = await setup(t);
  const delivered = [];
  const logs = [];
  const recorded = [];
  const processInbound = createInboundProcessor({
    agentDeps: w.deps,
    deliver: async (chatId, parts) => {
      delivered.push({ chatId, types: parts.map((p) => p.type) });
      return { mediaSent: parts.filter((p) => p.type === 'media').length, textOnlyFallback: false };
    },
    record: (turn) => recorded.push(turn),
    ping: () => {},
    log: (line) => logs.push(line),
    coalesceMs: 0,
  });
  await processInbound(event({ chat: chatIdFor(A), sender: A, value: 'zeig mir das Haus' }), 1000);
  assert.deepEqual(delivered, [{ chatId: chatIdFor(A), types: ['text'] }, { chatId: chatIdFor(A), types: ['media'] }]);
  assert.equal(w.media.documents.length, 1);
  assert.equal(w.media.documents[0].contentType, 'image/jpeg');
  assert.equal(recorded.length, 2, 'the public mirror has the question and the note, not the picture');
  assert.equal(logs.some((l) => /house\.jpg|sbx_1|att_doc/.test(l)), false);
  assert.ok(logs.some((l) => /dir=out len=\d+ media=1/.test(l)), 'the picture is one outgoing media part in the turn log');
});
