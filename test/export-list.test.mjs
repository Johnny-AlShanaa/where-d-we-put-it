// "Send me the home list" over iMessage: the brain action, the agent's note and the follow-up job, and the way
// inbound.js delivers the PDF after the note. Fake brain, fake media, fake renderer: no network, no key.
import assert from 'node:assert/strict';
import test from 'node:test';
import { COPY, fixedReply, handleInbound } from '../src/agent.js';
import { countItems } from '../src/core/items.js';
import { createDemoSandbox, DEMO_EXPORT } from '../src/demo.js';
import { createDailyBudget, createHomeExporter } from '../src/home-export.js';
import { createInboundProcessor } from '../src/inbound.js';
import { LuxorError } from '../src/luxor.js';
import { fakePdf } from './luxor-fake.mjs';
import { chatIdFor, decision, fakeBrain, joinWithApproval, makeWorld, memberRowByChat } from './helpers.mjs';

import { SYSTEM } from '../src/core/secret.js';
const A = '+10000000001';
const B = '+10000000002';
const EXPORT = (extra = {}) => decision({ reply: 'Sure, one moment please.', actions: [{ type: 'export_list' }], ...extra });
const text = (reply) => reply.parts[0].value;
const addAction = (place, names) => ({ type: 'add_items', place, use_photo: false, items: names.map((name) => ({ name })) });

/** A world with a home owned by A, three things saved, and an exporter on a fake renderer. */
async function setup(t, { render, configured = () => true, cap = 100 } = {}) {
  const w = await makeWorld();
  t.after(() => w.cleanup());
  const rendered = [];
  w.rendered = rendered;
  const budget = createDailyBudget({ cap, now: () => w.clock.t });
  w.exporter = createHomeExporter({
    budget,
    configured,
    now: () => w.clock.t,
    render:
      render ??
      (async (job) => {
        rendered.push({ html: job.html({ sessionId: 'sbx_1', chromeVersion: '131.0.0.0', readyMs: 900 }), files: job.files });
        return { pdf: fakePdf('the list'), proof: { sessionId: 'sbx_1', chromeVersion: '131.0.0.0', readyMs: 900, ms: 2500 } };
      }),
  });
  w.budget = budget;
  w.deps.exporter = w.exporter;
  await w.send(A, 'START');
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('Garage', ['Camping stove', 'Winter tyres']), addAction('Office', ['Passports'])] });
  await w.send(A, 'camping stove and tyres in the garage, passports in the office');
  assert.equal(countItems(w.db, homeOf(w, A), SYSTEM), 3, 'three things are saved');
  return w;
}
const homeOf = (w, sender) => memberRowByChat(w.db, chatIdFor(sender)).home_id;

test('the brain action export_list: a short note now, the job later; the brain reply text is not sent and nothing else runs', async (t) => {
  const w = await setup(t);
  w.brain.next = EXPORT({ actions: [{ type: 'export_list' }, addAction('Attic', ['Should not be saved'])] });
  const reply = await w.send(A, 'send me the list of everything');
  assert.equal(text(reply), COPY.listAck.en);
  assert.equal(reply.parts.length, 1);
  assert.doesNotMatch(text(reply), /Sure, one moment/);
  assert.equal(countItems(w.db, homeOf(w, A), SYSTEM), 3, 'the other actions of the same decision did not run');
  assert.equal(reply.followUp.chatId, chatIdFor(A));
  assert.equal(typeof reply.followUp.job, 'function');
  assert.equal(w.rendered.length, 0, 'the render has not started: the note comes first');
  assert.equal(w.media.documents.length, 0);
  reply.followUp.cancel();
});

test('the follow-up job makes the PDF in the sandbox and gives back one message: the PDF alone, as an application/pdf upload', async (t) => {
  const w = await setup(t);
  w.brain.next = EXPORT();
  const reply = await w.send(A, 'PDF of our stuff');
  const out = await reply.followUp.job();

  assert.deepEqual(out.parts.map((p) => p.type), ['media'], 'one media part and no text part (so the PDF is never swallowed by a text fallback)');
  assert.match(out.parts[0].attachment_id, /^att_doc_/);
  assert.equal(w.media.documents.length, 1);
  const doc = w.media.documents[0];
  assert.match(doc.filename, /^home-list-\d{4}-\d{2}-\d{2}\.pdf$/);
  assert.equal(doc.contentType, 'application/pdf');
  assert.deepEqual([...doc.data], [...fakePdf('the list')]);
  assert.match(out.summary, /^\[home list PDF, 3 items\]$/);
  assert.equal(text(out.ifSendFails), COPY.listSendFailed.en);

  // what went to the sandbox: this home's things, grouped by place, with the proof of the run in the footer
  const html = w.rendered[0].html;
  for (const name of ['Camping stove', 'Winter tyres', 'Passports', 'Garage', 'Office']) assert.ok(html.includes(name), name);
  assert.match(html, /sbx_1/);
  assert.match(html, /Rendered in an isolated Luxor sandbox/);
});

test('the language of the note and of the PDF is the asker\'s own wording (the brain\'s read), not the default', async (t) => {
  const w = await setup(t);
  for (const [lang, ack] of [['de', COPY.listAck.de], ['ar', COPY.listAck.ar], ['es', COPY.listAck.es]]) {
    w.brain.next = EXPORT({ lang });
    w.clock.t += 2 * 3_600_000; // out of the hourly window of the earlier lists
    const reply = await w.send(A, 'x');
    assert.equal(text(reply), ack, lang);
    await reply.followUp.job();
    assert.match(w.rendered.at(-1).html, new RegExp(`<html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}">`), lang);
  }
});

test('any member of the home can ask, not only the owner', async (t) => {
  const w = await setup(t);
  await w.send(B, 'START');
  await joinWithApproval(w, A, B);
  w.brain.next = EXPORT();
  const reply = await w.send(B, 'inventory for the insurance please');
  assert.equal(text(reply), COPY.listAck.en);
  assert.equal(reply.followUp.chatId, chatIdFor(B), 'the PDF goes back to the one who asked');
  const out = await reply.followUp.job();
  assert.equal(out.parts[0].type, 'media');
  assert.match(w.rendered[0].html, /Camping stove/);
});

test('an empty home: "nothing saved yet", no PDF, no sandbox, no cost', async (t) => {
  const w = await makeWorld();
  t.after(() => w.cleanup());
  w.deps.exporter = createHomeExporter({ configured: () => true, render: async () => assert.fail('no render for an empty home') });
  await w.send(A, 'START');
  w.brain.next = EXPORT();
  const reply = await w.send(A, 'send me the list');
  assert.equal(text(reply), COPY.listEmpty.en);
  assert.equal(reply.followUp, undefined);
});

test('no Luxor key, no exporter or no way to upload: one honest line, no job, never a fake PDF', async (t) => {
  const w = await setup(t, { configured: () => false });
  w.brain.next = EXPORT();
  let reply = await w.send(A, 'send me the list');
  assert.equal(text(reply), COPY.listUnavailable.en);
  assert.equal(reply.followUp, undefined);
  assert.equal(w.rendered.length, 0);

  const noExporter = { ...w.deps };
  delete noExporter.exporter;
  reply = await handleInbound({ eventId: 'e1', chatId: chatIdFor(A), isGroup: false, sender: A, service: 'iMessage', text: 'list please', media: [] }, noExporter);
  assert.equal(text(reply), COPY.listUnavailable.en);
  assert.equal(reply.followUp, undefined);
});

test('a home gets at most 3 lists an hour; the whole app has a daily cap; both are honest short answers', async (t) => {
  const w = await setup(t, { cap: 4 });
  w.brain.next = EXPORT();
  const jobs = [];
  for (let i = 0; i < 3; i++) {
    const r = await w.send(A, `list ${i}`);
    assert.equal(text(r), COPY.listAck.en, `list ${i + 1}`);
    jobs.push(r.followUp);
  }
  const fourth = await w.send(A, 'again');
  assert.equal(text(fourth), COPY.listLimit.en);
  assert.equal(fourth.followUp, undefined);
  assert.equal(w.budget.used, 3);

  // an hour later the home may ask again; the app-wide budget (4 a day) is then the limit
  w.clock.t += 61 * 60_000;
  const fifth = await w.send(A, 'once more');
  assert.equal(text(fifth), COPY.listAck.en);
  const sixth = await w.send(A, 'and again');
  assert.equal(text(sixth), COPY.listUnavailable.en, 'the daily cap of the whole app is used up');
  for (const f of [...jobs, fifth.followUp]) f.cancel();
});

test('a failed render is an honest text and no file; the log line has the error code only', async (t) => {
  const errors = [];
  const original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  t.after(() => {
    console.error = original;
  });
  const w = await setup(t, { render: async () => { throw new LuxorError('RENDER_FAILED', 'the sandbox said: Camping stove secret text'); } });
  w.brain.next = EXPORT();
  const reply = await w.send(A, 'send me the list');
  const out = await reply.followUp.job();
  assert.deepEqual(out.parts.map((p) => p.type), ['text']);
  assert.equal(out.parts[0].value, COPY.listUnavailable.en);
  assert.equal(w.media.documents.length, 0, 'no file was made or uploaded');
  assert.ok(errors.some((e) => e.includes('RENDER_FAILED')));
  assert.equal(errors.join('\n').includes('Camping stove'), false, 'what the error said is never logged');
});

test('a failed upload of the PDF is also an honest text', async (t) => {
  const w = await setup(t);
  w.media.failDocument = true;
  w.brain.next = EXPORT();
  const reply = await w.send(A, 'send me the list');
  const out = await reply.followUp.job();
  assert.equal(out.parts[0].value, COPY.listUnavailable.en);
});

test('cancel gives the reservation back when the note could not be sent', async (t) => {
  const w = await setup(t);
  w.brain.next = EXPORT();
  const reply = await w.send(A, 'send me the list');
  assert.equal(w.budget.used, 1);
  reply.followUp.cancel();
  assert.equal(w.budget.used, 0);
});

// ---- delivery in inbound.js ----

function event({ chat = 'chat_a', sender = '+14155550123', value = 'send me the list' } = {}) {
  return {
    event_type: 'message.received',
    event_id: `evt_${Math.random().toString(16).slice(2)}`,
    data: { chat: { id: chat, is_group: false }, sender_handle: { handle: sender, service: 'iMessage' }, parts: [{ type: 'text', value }] },
  };
}

function inbound({ handle, deliver } = {}) {
  const logs = [];
  const recorded = [];
  const delivered = [];
  const processInbound = createInboundProcessor({
    agentDeps: {},
    handle,
    deliver: deliver ?? (async (chatId, parts) => {
      delivered.push({ chatId, types: parts.map((p) => p.type), value: parts[0].value ?? parts[0].attachment_id });
      return { mediaSent: parts.filter((p) => p.type === 'media').length, textOnlyFallback: false };
    }),
    record: (turn) => recorded.push(turn),
    ping: () => {},
    log: (line) => logs.push(line),
    coalesceMs: 0,
  });
  return { processInbound, logs, recorded, delivered };
}

const ackReply = (followUp) => ({ parts: [{ type: 'text', value: 'Putting your home list together.' }], summary: 'Putting your home list together.', followUp });
const pdfResult = () => ({ parts: [{ type: 'media', attachment_id: 'att_pdf_1' }], summary: '[home list PDF, 3 items]', ifSendFails: { parts: [{ type: 'text', value: 'I could not send the file.' }], summary: 'I could not send the file.' } });

test('the note is sent first, then the job runs, then the PDF goes to the same chat; log lines are safe', async () => {
  let ran = 0;
  const s = inbound({ handle: async () => ackReply({ chatId: 'chat_a', job: async () => { ran++; return pdfResult(); }, cancel() { assert.fail('not cancelled'); } }) });
  await s.processInbound(event(), 1000);
  assert.equal(ran, 1);
  assert.deepEqual(s.delivered.map((d) => [d.chatId, d.types[0]]), [['chat_a', 'text'], ['chat_a', 'media']]);
  assert.equal(s.recorded.length, 2, 'the public mirror has the question and the note, not the PDF');
  const outLines = s.logs.filter((l) => l.includes('dir=out'));
  assert.equal(outLines.length, 2);
  assert.match(outLines[1], /^\[turn\] who=u_[0-9a-f]{10} dir=out len=\d+ media=1 ms=\d+$/);
  const all = s.logs.join('\n');
  for (const leak of ['att_pdf_1', 'chat_a', '4155550123', 'home-list']) assert.ok(!all.includes(leak), `the log must not contain ${leak}`);
});

test('the chat is not blocked while the PDF is made: the next message is answered at once, the PDF comes after it, in order', async () => {
  let finish;
  const slow = new Promise((resolve) => { finish = resolve; });
  let n = 0;
  const s = inbound({
    handle: async () => {
      n++;
      if (n === 1) return ackReply({ chatId: 'chat_a', job: async () => { await slow; return pdfResult(); }, cancel() {} });
      return { parts: [{ type: 'text', value: 'The stove is in the garage.' }], summary: 'The stove is in the garage.' };
    },
  });
  const first = s.processInbound(event({ value: 'list please' }), 1000);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await s.processInbound(event({ value: 'where is the stove?' }), 1100);
  assert.deepEqual(s.delivered.map((d) => d.value), ['Putting your home list together.', 'The stove is in the garage.'], 'the answer did not wait for the sandbox');
  finish();
  await first;
  assert.deepEqual(s.delivered.map((d) => d.types[0]), ['text', 'text', 'media'], 'the PDF arrives after what was already being sent');
});

test('a PDF that cannot be sent is replaced by the honest note; the failure is logged by status only', async () => {
  const delivered = [];
  const s = inbound({
    handle: async () => ackReply({ chatId: 'chat_a', job: async () => pdfResult(), cancel() {} }),
    deliver: async (chatId, parts) => {
      if (parts[0].type === 'media') throw Object.assign(new Error('Linq POST -> 500: secret body'), { status: 500 });
      delivered.push(parts[0].value);
      return { mediaSent: 0, textOnlyFallback: false };
    },
  });
  await s.processInbound(event(), 1000);
  assert.deepEqual(delivered, ['Putting your home list together.', 'I could not send the file.']);
  const failure = s.logs.find((l) => l.startsWith('[followup]'));
  assert.match(failure, /^\[followup\] who=u_[0-9a-f]{10} send failed: HTTP 500$/);
  assert.ok(!s.logs.join('\n').includes('secret body'));
});

test('a job that throws is logged and ends quietly; a result with nothing to send sends nothing', async () => {
  const boom = inbound({ handle: async () => ackReply({ chatId: 'chat_a', job: async () => { throw new Error('boom 4155550123'); }, cancel() {} }) });
  await boom.processInbound(event(), 1000);
  assert.equal(boom.delivered.length, 1, 'only the note');
  assert.match(boom.logs.find((l) => l.startsWith('[followup]')), /^\[followup\] who=u_[0-9a-f]{10} job failed: /);
  assert.ok(!boom.logs.join('\n').includes('4155550123'), 'a phone number in an error message is redacted');

  const empty = inbound({ handle: async () => ackReply({ chatId: 'chat_a', job: async () => ({ parts: [] }), cancel() {} }) });
  await empty.processInbound(event(), 1000);
  assert.equal(empty.delivered.length, 1);
});

test('when the note cannot be sent the job is not started and what it reserved is given back', async () => {
  let ran = 0;
  let cancelled = 0;
  const s = inbound({
    handle: async () => ackReply({ chatId: 'chat_a', job: async () => { ran++; return pdfResult(); }, cancel: () => { cancelled++; } }),
    deliver: async () => { throw Object.assign(new Error('down'), { status: 502 }); },
  });
  await s.processInbound(event(), 1000).catch(() => {});
  assert.equal(ran, 0);
  assert.equal(cancelled, 1);
});

test('the whole path: real agent, real inbound: question, note, then the PDF upload part to the same chat', async (t) => {
  const w = await setup(t);
  const delivered = [];
  const logs = [];
  const processInbound = createInboundProcessor({
    agentDeps: w.deps,
    deliver: async (chatId, parts) => {
      delivered.push({ chatId, types: parts.map((p) => p.type) });
      return { mediaSent: parts.filter((p) => p.type === 'media').length, textOnlyFallback: false };
    },
    record: () => {},
    ping: () => {},
    log: (line) => logs.push(line),
    coalesceMs: 0,
  });
  w.brain.next = EXPORT({ lang: 'de' });
  await processInbound(event({ chat: chatIdFor(A), sender: A, value: 'schick mir die Liste' }), 1000);
  assert.deepEqual(delivered, [{ chatId: chatIdFor(A), types: ['text'] }, { chatId: chatIdFor(A), types: ['media'] }]);
  assert.equal(w.media.documents.length, 1);
  assert.equal(w.media.documents[0].contentType, 'application/pdf');
  assert.equal(fixedReply('listAck', 'de').includes('30'), true);
  assert.equal(logs.some((l) => /home-list|sbx_1|att_doc/.test(l)), false, 'no file name, session id or attachment id in the log');
});

test('the web tester chat box does not make PDFs: it points to the sample dashboard button, which has its own limits', async () => {
  const brain = fakeBrain();
  brain.next = EXPORT({ reply: 'Here is your PDF!' });
  const sandbox = createDemoSandbox({ brain });
  const out = await sandbox.reply({ text: 'send me the list of everything', session: 'session-aaaa1111' });
  assert.equal(out.reply, DEMO_EXPORT);
  assert.match(DEMO_EXPORT, /\/home\?demo=1/);
  assert.doesNotMatch(DEMO_EXPORT, /[\u2013\u2014]/);
  assert.equal(out.followUp, undefined);
});
