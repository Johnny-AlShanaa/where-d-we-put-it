// The public mirror (GET /api/turns) leaves out turns written in the Unicode scripts listed in
// MIRROR_HIDDEN_SCRIPTS, in either direction, and nothing is hidden when it is empty or unset. The
// rows stay in the database. The real server runs as a child process on a free local port with no
// keys, so nothing can leave the machine; turns are seeded straight into its database, as public
// turns (only the turns of MIRROR_NUMBERS are public, see mirror-numbers.test.mjs).
// Non-Latin text is written with \u escapes so this file itself holds no such characters.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/store.js';
import { hiddenScriptMatcher } from '../src/privacy.js';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');

// "where is the drill" and "the drill is in the garage", in Arabic
const AR_QUESTION = '\u0623\u064A\u0646 \u0627\u0644\u0645\u0641\u0643';
const AR_ANSWER = '\u0627\u0644\u0645\u0641\u0643 \u0641\u064A \u0627\u0644\u0645\u0631\u0622\u0628';
// Persian: "hello, my friend"
const FA_TEXT = '\u0633\u0644\u0627\u0645 \u062F\u0648\u0633\u062A \u0645\u0646';
// Hebrew: "hello"; Russian: "hello"
const HE_TEXT = '\u05E9\u05DC\u05D5\u05DD';
const RU_TEXT = '\u043F\u0440\u0438\u0432\u0435\u0442';

// ---- hiddenScriptMatcher ----

/** A matcher plus the warnings it raised. */
function matcher(list) {
  const warnings = [];
  const hidden = hiddenScriptMatcher(list, (line) => warnings.push(line));
  return { hidden, warnings };
}

test('"Arabic" matches Arabic letters alone or inside other text, and Persian and Urdu letters', () => {
  const { hidden, warnings } = matcher('Arabic');
  assert.equal(hidden(AR_QUESTION), true);
  assert.equal(hidden(`the drill is here ${AR_ANSWER}`), true);
  assert.equal(hidden('\u0645'), true);
  assert.equal(hidden(FA_TEXT), true);
  assert.equal(hidden('\u067E\u0686\u06AF\u0698\u06CC'), true, 'peh, tcheh, gaf, zheh, farsi yeh');
  assert.equal(hidden('\u0679\u0688\u06D2'), true, 'Urdu letters');
  for (const ch of ['\u0621', '\u06FF', '\u0750', '\u077F', '\u08A0', '\uFB50', '\uFE70', '\uFEFC']) {
    assert.equal(hidden(`a${ch}b`), true, `U+${ch.codePointAt(0).toString(16).toUpperCase()}`);
  }
  assert.deepEqual(warnings, []);
});

test('"Arabic" does not match Latin, other scripts, emoji, empty or missing text', () => {
  const { hidden } = matcher('Arabic');
  assert.equal(hidden('The drill is in the garage, red toolbox.'), false);
  assert.equal(hidden('Wo ist der Bohrer? \u00DCber dem Regal, Caf\u00E9 ni\u00F1o'), false);
  assert.equal(hidden(RU_TEXT), false, 'Cyrillic');
  assert.equal(hidden(HE_TEXT), false, 'Hebrew');
  for (const ch of ['\u0710', '\u0780', '\u0905', '\uFB1D']) assert.equal(hidden(`a${ch}b`), false, `U+${ch.codePointAt(0).toString(16).toUpperCase()}`);
  assert.equal(hidden('\u30C9\u30EA\u30EB\u306F\u3053\u3053'), false, 'Japanese');
  assert.equal(hidden('\u{1F384}\u{1F4E6}\u{1F44D}'), false, 'emoji only');
  assert.equal(hidden('box 12 +1 415 555 0100 a@b.co'), false);
  assert.equal(hidden(''), false);
  assert.equal(hidden(null), false);
  assert.equal(hidden(undefined), false);
  assert.equal(hidden(42), false);
});

test('empty or unset hides nothing and raises no warning', () => {
  for (const list of [undefined, null, '', ' ', ',', ' , , ', []]) {
    const { hidden, warnings } = matcher(list);
    assert.equal(hidden(AR_QUESTION), false, `list ${JSON.stringify(list)}`);
    assert.equal(hidden(HE_TEXT), false);
    assert.equal(hidden('hello'), false);
    assert.deepEqual(warnings, []);
  }
});

test('several scripts: a comma separated list (spaces allowed) or an array, each one matched', () => {
  for (const list of ['Arabic,Hebrew', ' Hebrew , Arabic ', ['Arabic', 'Hebrew']]) {
    const { hidden, warnings } = matcher(list);
    assert.equal(hidden(AR_QUESTION), true);
    assert.equal(hidden(HE_TEXT), true);
    assert.equal(hidden(RU_TEXT), false);
    assert.equal(hidden('hello'), false);
    assert.deepEqual(warnings, []);
  }
  const hebrewOnly = matcher('Hebrew').hidden;
  assert.equal(hebrewOnly(HE_TEXT), true);
  assert.equal(hebrewOnly(AR_QUESTION), false, 'the list decides, nothing else is built in');
  assert.equal(matcher('Cyrillic').hidden(RU_TEXT), true);
});

test('names with an underscore and astral characters work, and the case of the name is forgiven', () => {
  const old = matcher('Old_Italic');
  assert.equal(old.hidden('a\u{10300}b'), true);
  assert.equal(old.hidden('abc'), false);
  assert.deepEqual(old.warnings, []);
  for (const name of ['arabic', 'ARABIC', 'old_italic']) {
    const { hidden, warnings } = matcher(name);
    assert.equal(hidden(name === 'old_italic' ? '\u{10300}' : AR_QUESTION), true, name);
    assert.deepEqual(warnings, []);
  }
});

test('an invalid name is ignored with one warning that names no script and holds no text; valid names still work', () => {
  const mixed = matcher('Arabic,NotAScript,Bad Name,\\p{Script=Hebrew},');
  assert.equal(mixed.hidden(AR_QUESTION), true, 'the valid name still works');
  assert.equal(mixed.hidden(HE_TEXT), false, 'a pattern pasted as a name is not used');
  assert.equal(mixed.warnings.length, 1);
  assert.match(mixed.warnings[0], /MIRROR_HIDDEN_SCRIPTS/);
  assert.match(mixed.warnings[0], /3 name/);
  assert.ok(!/NotAScript|Bad Name|Hebrew/.test(mixed.warnings[0]), 'the line holds counts only');

  for (const bad of ['Foo', 'Arabic;', '..', 'a'.repeat(40), '\u0627\u0644', '\\p{Script=Arabic}', 'Arabic|Hebrew', '_Arabic', 'Ara__bic']) {
    const { hidden, warnings } = matcher(bad);
    assert.equal(hidden(AR_QUESTION), false, `${bad} hides nothing`);
    assert.equal(hidden('hello'), false);
    assert.equal(warnings.length, 1, `${bad} warns once`);
  }
});

// ---- GET /api/turns ----

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

const waitFor = async (check, what, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

// The seeded turns belong to the demo phone of these servers: at startup everyone else's leave the mirror.
const DEMO_PHONE = '+14155550199';
const SALT = 'mirror-test-salt';
const DEMO_WHO = 'u_' + createHmac('sha256', SALT).update(DEMO_PHONE).digest('hex').slice(0, 10);

/**
 * Seed `rows` ([direction, text, media?]) into a fresh database, then start the real server on it.
 * `env` is added to the server's environment (a value of undefined removes the variable; with none
 * given MIRROR_HIDDEN_SCRIPTS is empty). Returns a `turns()` call for the mirror, a read-only
 * `rows()` view of the table and the server `output()`.
 */
async function startWithTurns(t, rows, env = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-mirror-'));
  const file = path.join(dataDir, 'app.db');
  const seed = openDb(file);
  const insert = seed.prepare('INSERT INTO turns (at, who, direction, text, media, public) VALUES (?, ?, ?, ?, ?, 1)');
  // recent times: turns older than 7 days are deleted when the server starts
  const start = Date.now() - 10 * 60 * 1000;
  rows.forEach(([direction, text, media = 0], i) => insert.run(start + i * 1000, DEMO_WHO, direction, text, media));
  seed.close();

  const port = await freePort();
  const childEnv = {
    ...process.env,
    PORT: String(port),
    DATA_DIR: dataDir,
    NODE_ENV: 'development',
    LINQ_API_KEY: '',
    LINQ_WEBHOOK_SECRET: '',
    ANTHROPIC_API_KEY: '',
    AI_MODEL: '',
    BRAIN_WARMUP: '0',
    MS_PROJECT_ID: '',
    MS_INGEST_KEY: '',
    MS_PROJECT_SLUG: '',
    LINQ_NUMBER: '',
    PUBLIC_URL: '',
    MIRROR_HIDDEN_SCRIPTS: '',
    MIRROR_NUMBERS: DEMO_PHONE,
    TURNS_SALT: SALT,
    ...env,
  };
  delete childEnv.DEMO_API;
  for (const [key, value] of Object.entries(env)) if (value === undefined) delete childEnv[key];
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  let output = '';
  child.stderr.on('data', (c) => (output += c));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`server did not start: ${output.slice(0, 300)}`)), 15_000);
    child.stdout.on('data', (c) => {
      output += c;
      if (output.includes('Listening')) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once('exit', (code) => reject(new Error(`server exited early (${code}): ${output.slice(0, 300)}`)));
  });
  t.after(async () => {
    child.kill();
    await exited;
    await rm(dataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    output: () => output,
    turns: async (query = '') => (await (await fetch(`${base}/api/turns${query}`)).json()).turns,
    rows: () => {
      const view = openDb(file); // opened the way the server opens it, so a value sealed by DATA_KEY reads back as text
      try {
        return view.prepare('SELECT direction, text, media FROM turns ORDER BY id').all();
      } finally {
        view.close();
      }
    },
    webhook: (event) =>
      fetch(`${base}/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(event) }),
  };
}

const ARABIC = { MIRROR_HIDDEN_SCRIPTS: 'Arabic' };
const hidden = hiddenScriptMatcher('Arabic');

test('with MIRROR_HIDDEN_SCRIPTS=Arabic, a message and its reply stay in the database but are not in the mirror', async (t) => {
  const server = await startWithTurns(
    t,
    [
      ['in', 'where is the drill?'],
      ['out', 'The drill is in the garage.'],
      ['in', AR_QUESTION],
      ['out', AR_ANSWER],
    ],
    ARABIC,
  );
  const turns = await server.turns();
  assert.deepEqual(turns.map((x) => x.text), ['The drill is in the garage.', 'where is the drill?']);
  assert.ok(!hidden(JSON.stringify(turns)), 'nothing in that script anywhere in the response');

  // the rows are untouched
  assert.deepEqual(server.rows().map((r) => r.text), ['where is the drill?', 'The drill is in the garage.', AR_QUESTION, AR_ANSWER]);
});

test('a real message through the webhook is stored, redacted like any other, and not mirrored when its script is hidden', async (t) => {
  const server = await startWithTurns(t, [['in', 'where is the drill?']], { ...ARABIC, MIRROR_NUMBERS: '+14155550199' });
  const text = `${AR_QUESTION} 1234567`;
  const res = await server.webhook({
    event_type: 'message.received',
    event_id: 'evt_arabic_1',
    data: { chat_id: 'chat_ar', from: '+14155550199', message: { parts: [{ type: 'text', value: text }] } },
  });
  assert.equal(res.status, 200);
  await waitFor(() => server.rows().some((r) => r.direction === 'in' && hidden(r.text)), 'the turn to be stored');
  const stored = server.rows().find((r) => hidden(r.text));
  assert.equal(stored.text, `${AR_QUESTION} [number]`, 'the number is masked, the rest is kept as it is');
  assert.deepEqual((await server.turns()).map((x) => x.text), ['where is the drill?']);
});

test('a Latin message between hidden ones is shown, and so is a photo with no text', async (t) => {
  const server = await startWithTurns(
    t,
    [
      ['in', AR_QUESTION],
      ['out', AR_ANSWER],
      ['in', 'Christmas lights are in the attic, blue box'],
      ['in', '', 1],
      ['in', `drill ${AR_QUESTION}`],
      ['in', FA_TEXT],
    ],
    ARABIC,
  );
  const turns = await server.turns();
  assert.deepEqual(
    turns.map((x) => [x.direction, x.text, x.media]),
    [
      ['in', '', 1],
      ['in', 'Christmas lights are in the attic, blue box', 0],
    ],
    'newest first; mixed Latin and Arabic text and Persian text are hidden, a photo only turn stays',
  );
  assert.deepEqual(Object.keys(turns[0]).sort(), ['at', 'direction', 'media', 'text', 'who']);
});

test('a message goes with its answer: hidden answer, hidden message, so nothing looks unanswered', async (t) => {
  const server = await startWithTurns(
    t,
    [
      ['in', '', 1],
      ['out', 'Saved in the fridge: eggs and milk.'],
      ['in', '', 1],
      ['out', AR_ANSWER],
      ['in', 'fridge', 2],
      ['in', 'and what is in it?'],
      ['out', AR_ANSWER],
      ['out', AR_ANSWER],
    ],
    ARABIC,
  );
  assert.deepEqual((await server.turns()).map((x) => [x.direction, x.text, x.media]), [['out', 'Saved in the fridge: eggs and milk.', 0], ['in', '', 1]]);
});

test('with a long hidden history the mirror still shows 5 turns (6 for our page), the newest that may be shown, in order', async (t) => {
  const rows = [];
  for (let i = 1; i <= 12; i++) {
    rows.push(['in', `${AR_QUESTION} ${i}`]);
    rows.push(['out', `${AR_ANSWER} ${i}`]);
    rows.push([i % 2 ? 'in' : 'out', `message ${i}`]);
  }
  rows.push(['in', AR_QUESTION], ['out', AR_ANSWER]); // the very newest turns are hidden ones
  const server = await startWithTurns(t, rows, ARABIC);
  const turns = await server.turns();
  assert.equal(turns.length, 5, 'the number the challenge asks for');
  assert.deepEqual(turns.map((x) => x.text), ['message 12', 'message 11', 'message 10', 'message 9', 'message 8']);
  assert.deepEqual((await server.turns('?limit=6')).map((x) => x.text), [...turns.map((x) => x.text), 'message 7']);
  for (const odd of ['?limit=7', '?limit=1000', '?limit=0', '?limit=-1', '?limit=abc', '?limit=']) assert.equal((await server.turns(odd)).length, 5, odd);
  assert.ok(turns.every((x) => !hidden(x.text)));
  assert.equal(server.rows().length, 38, 'nothing was deleted');
});

test('with fewer than 5 turns to show, the mirror shows what there is; with none it is empty', async (t) => {
  const some = await startWithTurns(t, [['in', AR_QUESTION], ['out', AR_ANSWER], ['in', 'hello'], ['out', 'Hi! I keep track of where things are.']], ARABIC);
  assert.deepEqual((await some.turns()).map((x) => x.text), ['Hi! I keep track of where things are.', 'hello']);
  const none = await startWithTurns(t, [['in', AR_QUESTION], ['out', AR_ANSWER]], ARABIC);
  assert.deepEqual(await none.turns(), []);
});

test('MIRROR_HIDDEN_SCRIPTS empty or unset: nothing is hidden and nothing is warned about', async (t) => {
  const rows = [['in', 'where is the drill?'], ['out', 'The drill is in the garage.'], ['in', AR_QUESTION], ['out', AR_ANSWER], ['in', HE_TEXT]];
  for (const env of [{ MIRROR_HIDDEN_SCRIPTS: '' }, { MIRROR_HIDDEN_SCRIPTS: undefined }, { MIRROR_HIDDEN_SCRIPTS: ' , ' }]) {
    const server = await startWithTurns(t, rows, env);
    assert.deepEqual((await server.turns()).map((x) => x.text), [HE_TEXT, AR_ANSWER, AR_QUESTION, 'The drill is in the garage.', 'where is the drill?'], JSON.stringify(env));
    assert.ok(!server.output().includes('MIRROR_HIDDEN_SCRIPTS'), 'no warning');
  }
});

test('two scripts: both are hidden, other scripts and Latin are shown; the list alone decides', async (t) => {
  const rows = [['in', 'hello'], ['in', AR_QUESTION], ['in', RU_TEXT], ['out', HE_TEXT], ['out', FA_TEXT], ['out', 'Noted.']]; // one answer can be shown
  const both = await startWithTurns(t, rows, { MIRROR_HIDDEN_SCRIPTS: 'Arabic, Hebrew' });
  assert.deepEqual((await both.turns()).map((x) => x.text), ['Noted.', RU_TEXT, 'hello']);
  const hebrew = await startWithTurns(t, rows, { MIRROR_HIDDEN_SCRIPTS: 'Hebrew' });
  assert.deepEqual((await hebrew.turns()).map((x) => x.text), ['Noted.', FA_TEXT, RU_TEXT, AR_QUESTION, 'hello']);
  const cyrillic = await startWithTurns(t, rows, { MIRROR_HIDDEN_SCRIPTS: 'Cyrillic' });
  assert.deepEqual((await cyrillic.turns()).map((x) => x.text), ['Noted.', FA_TEXT, HE_TEXT, AR_QUESTION, 'hello']);
});

test('an invalid script name is ignored with one boot warning (no names, no text); the valid ones still apply', async (t) => {
  const rows = [['in', AR_QUESTION], ['out', AR_ANSWER], ['in', 'where is the drill?']];
  const server = await startWithTurns(t, rows, { MIRROR_HIDDEN_SCRIPTS: 'Arabic,NotAScript' });
  await waitFor(() => server.output().includes('MIRROR_HIDDEN_SCRIPTS'), 'the boot warning');
  assert.equal(server.output().split('MIRROR_HIDDEN_SCRIPTS').length - 1, 1, 'exactly one warning');
  assert.ok(!server.output().includes('NotAScript'), 'the warning does not repeat the name');
  assert.deepEqual((await server.turns()).map((x) => x.text), ['where is the drill?']);

  const onlyBad = await startWithTurns(t, rows, { MIRROR_HIDDEN_SCRIPTS: 'NotAScript' });
  await waitFor(() => onlyBad.output().includes('MIRROR_HIDDEN_SCRIPTS'), 'the boot warning');
  assert.equal((await onlyBad.turns()).length, 3, 'nothing is hidden when no name is valid');
  assert.ok(![AR_QUESTION, AR_ANSWER, 'where is the drill'].some((s) => onlyBad.output().includes(s)), 'no message text in the log');
});
