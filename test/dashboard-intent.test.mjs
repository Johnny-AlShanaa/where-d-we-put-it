// The dashboard link asked for in free wording: the brain's dashboard_link action gives the same answer
// as the command word, the command word has a few more spellings, and HELP mentions it.
// No network: the brain is a double, the clock is fake, no real phone numbers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COPY, DASHBOARD_RE, isDashboardCommand } from '../src/agent.js';
import { createDemoSandbox, DEMO_DASHBOARD } from '../src/demo.js';
import { SUPPORTED_LANGS } from '../src/lang.js';
import { chatIdFor, decision, fakeBrain, joinWithApproval, makeWorld } from './helpers.mjs';

const A = '+10000000001'; // owner
const B = '+10000000002'; // member
const PUBLIC = 'https://home.example';

const text = (reply) => reply.parts[0].value;
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const memberOf = (w, sender) => w.db.prepare('SELECT * FROM members WHERE chat_id = ?').get(chatIdFor(sender));
const ASKS = (lang = 'en', reply = 'Sorry, I have no dashboard link.') => decision({ lang, reply, actions: [{ type: 'dashboard_link' }] });

async function setup(t) {
  const w = await makeWorld();
  t.after(() => w.cleanup());
  w.deps.publicUrl = PUBLIC;
  await w.send(A, 'START');
  return w;
}

// ---- the brain's dashboard_link action ----

test('dashboard_link from the owner gives the one-time link, and the brain reply text is never sent', async (t) => {
  const w = await setup(t);
  w.brain.next = ASKS('en', 'Sorry, I have no dashboard link.');
  const r = await w.send(A, 'can you send me the link to manage our home?');
  assert.equal(w.brain.calls.length, 1, 'the brain was asked once');
  assert.match(text(r), new RegExp(`^Here is your dashboard link\\. It works once, for 15 minutes:\\n${PUBLIC}/home#t=[A-Za-z0-9_-]{43}$`));
  assert.doesNotMatch(text(r), /no dashboard link|Sorry/);
  assert.equal(r.parts.length, 1, 'one text part, nothing else');
  assert.equal(count(w.db, 'dashboard_tokens'), 1);
  const token = /#t=([A-Za-z0-9_-]{43})$/.exec(text(r))[1];
  assert.ok(!r.summary.includes(token), 'the log and mirror summary has no token');
  assert.match(r.summary, /\[link\]/);
  assert.equal(r.notify, undefined);
});

test('dashboard_link from the owner gives exactly what the command word gives', async (t) => {
  const w = await setup(t);
  const word = await w.send(A, 'dashboard');
  w.brain.next = ASKS('en');
  const free = await w.send(A, 'please open the control panel for the house');
  const shape = (r) => text(r).replace(/#t=[A-Za-z0-9_-]{43}/, '#t=TOKEN');
  assert.equal(shape(free), shape(word));
  assert.equal(free.summary, word.summary);
  assert.equal(count(w.db, 'dashboard_tokens'), 2);
});

test('dashboard_link from a member who is not the owner gets the owner-only reply and no token', async (t) => {
  const w = await setup(t);
  await w.send(B, 'START');
  await joinWithApproval(w, A, B);
  w.brain.next = ASKS('en', 'Here you go: https://evil.example/dashboard');
  const r = await w.send(B, 'can you send me the link to manage our home?');
  assert.equal(text(r), 'Only the owner of the home can open the dashboard.');
  assert.equal(count(w.db, 'dashboard_tokens'), 0);
  w.brain.next = ASKS('de');
  assert.match(text(await w.send(B, 'wo sind die Einstellungen?')), /^Nur die Person, der das Zuhause gehört/);
  assert.equal(count(w.db, 'dashboard_tokens'), 0);
});

test('the reply language is the one the brain detected (the Arabic request from the phone)', async (t) => {
  const w = await setup(t);
  w.brain.next = ASKS('ar', 'ليس لدي رابط للوحة التحكم.');
  const ar = await w.send(A, 'أعطني رابط الداشبورد');
  assert.match(text(ar), /^هذا رابط لوحة التحكم الخاصة ببيتك/);
  assert.match(text(ar), /\/home#t=[A-Za-z0-9_-]{43}$/);
  assert.doesNotMatch(text(ar), /ليس لدي/);
  assert.equal(memberOf(w, A).lang, 'ar', 'the brain language is remembered like for any other reply');

  // The text has no language signal at all: the brain's answer decides, with or without a region.
  w.brain.next = ASKS('de-DE');
  assert.match(text(await w.send(A, 'xyzzy plugh')), /^Hier ist dein Dashboard-Link/);
  w.brain.next = ASKS('es');
  assert.match(text(await w.send(A, 'xyzzy plugh')), /^Aquí está el enlace de tu panel/);
  w.brain.next = ASKS('fr');
  assert.match(text(await w.send(A, 'xyzzy plugh')), /^Voici le lien de ton tableau de bord/);
});

test('a language the app has no copy for falls back to the language the message resolves to', async (t) => {
  const w = await setup(t);
  w.brain.next = ASKS('tr');
  const r = await w.send(A, 'xyzzy plugh');
  assert.match(text(r), /^Here is your dashboard link/);
});

test('dashboard_link stands alone: no other action of that decision runs', async (t) => {
  const w = await setup(t);
  w.brain.next = decision({
    lang: 'en',
    reply: 'Saved.',
    actions: [
      { type: 'add_items', place: 'garage', use_photo: false, items: [{ name: 'bike pump', description: '', tags: [], seasonal: null }] },
      { type: 'forget_all_request' },
      { type: 'dashboard_link' },
    ],
  });
  const r = await w.send(A, 'the bike pump is in the garage and I want the dashboard');
  assert.match(text(r), /^Here is your dashboard link/);
  assert.equal(count(w.db, 'items'), 0, 'nothing was saved');
  assert.equal(count(w.db, 'pending'), 0, 'no "forget everything" question is left waiting for a YES');
});

test('a normal decision is untouched: a search still answers from the brain', async (t) => {
  const w = await setup(t);
  w.brain.next = decision({ reply: 'I have nothing saved for the dashboard camera.', actions: [{ type: 'none' }] });
  const r = await w.send(A, 'where is the dashboard camera?');
  assert.equal(text(r), 'I have nothing saved for the dashboard camera.');
  assert.equal(count(w.db, 'dashboard_tokens'), 0);
});

test('demo: the web sandbox turns dashboard_link into the same note as the command word, and makes no token', async () => {
  const brain = fakeBrain();
  brain.next = ASKS('en', 'Here is a link.');
  const sandbox = createDemoSandbox({ brain });
  const out = await sandbox.reply({ text: 'give me the link to manage our home', session: 'session-aaaa1111' });
  assert.equal(out.reply, DEMO_DASHBOARD);
  assert.equal(count(sandbox.db, 'dashboard_tokens'), 0);
  assert.equal(count(sandbox.db, 'dashboard_sessions'), 0);
});

// ---- the command word: more spellings ----

test('the Arabic and English spellings of the borrowed word are the command word and never reach the brain', async (t) => {
  const w = await setup(t);
  const arabic = ['داشبورد', 'الداشبورد', 'داش بورد', 'الداش بورد', '  الداشبورد!  ', 'داشبورد؟'];
  for (const word of arabic) {
    const r = await w.send(A, word);
    assert.match(text(r), /^هذا رابط لوحة التحكم الخاصة ببيتك/, word);
    assert.match(text(r), /\/home#t=[A-Za-z0-9_-]{43}$/, word);
  }
  for (const word of ['dash board', 'Dash Board', 'DASHBOARD.', 'dashboard']) {
    const r = await w.send(A, word);
    assert.match(text(r), /^Here is your dashboard link/, word);
  }
  assert.equal(w.brain.calls.length, 0, 'the brain was never called');
});

test('the new spellings are whole-message matches only', async (t) => {
  assert.ok(isDashboardCommand('داشبورد'));
  assert.ok(isDashboardCommand('dash board'));
  for (const sentence of ['أعطني رابط الداشبورد', 'where is the dashboard camera', 'dash board games are in the attic', 'الداشبورد في السيارة', 'dashboards', 'داشبوردات']) {
    assert.equal(DASHBOARD_RE.test(sentence), false, sentence);
  }
  const w = await setup(t);
  w.brain.next = decision({ reply: 'No idea.', actions: [{ type: 'none' }] });
  await w.send(A, 'where is the dashboard camera');
  assert.equal(w.brain.calls.length, 1, 'a sentence goes to the brain');
  assert.equal(count(w.db, 'dashboard_tokens'), 0);
});

test('a member who is not the owner and sends the Arabic spelling is told it is for the owner, in Arabic', async (t) => {
  const w = await setup(t);
  await w.send(B, 'START');
  await joinWithApproval(w, A, B);
  const r = await w.send(B, 'الداشبورد');
  assert.equal(text(r), COPY.dashboardOwnerOnly.ar);
  assert.equal(count(w.db, 'dashboard_tokens'), 0);
});

// ---- HELP ----

test('the HELP text says in every language that the owner can send DASHBOARD', () => {
  assert.deepEqual(SUPPORTED_LANGS, ['en', 'ar', 'de', 'es', 'fr']);
  for (const lang of SUPPORTED_LANGS) {
    const help = COPY.help[lang]('MAPLE-42');
    assert.match(help, /DASHBOARD/, lang);
    assert.match(help, /JOIN MAPLE-42/, `${lang} still shows the join command`);
    assert.ok(!help.includes(String.fromCharCode(0x2013)) && !help.includes(String.fromCharCode(0x2014)), `${lang} has no em or en dash`);
  }
});

test('asking for help in chat shows the DASHBOARD sentence', async (t) => {
  const w = await setup(t);
  const en = await w.send(A, 'help');
  assert.match(text(en), /The owner of the home can send DASHBOARD to get a link to manage the home\./);
  const ar = await w.send(A, 'مساعدة');
  assert.match(text(ar), /DASHBOARD/);
  assert.equal(w.brain.calls.length, 0);
});
