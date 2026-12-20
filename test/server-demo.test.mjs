// Starts the real server as a child process on a free local port with an empty model setup, so no
// request can leave the machine. Checks that POST /api/brain is closed unless DEMO_API=1, and limited,
// what the web sandbox answers, that it stays out of the public mirror and the user counter, what the
// companion page contains, and that the console never shows message text. Anything that needs a model
// talks to a fake one on a local port (ANTHROPIC_BASE_URL), so the tests never touch the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import vm from 'node:vm';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');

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

/** Start a tiny local HTTP server. handler(req, rawBody) -> {status?, body?}; every request is recorded. */
async function startFake(t, handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      hits.push({ method: req.method, url: req.url, raw });
      const { status = 200, body = {} } = handler(req, raw);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { url: `http://127.0.0.1:${server.address().port}`, hits };
}

/** A fake model API: answers like the real brain would for the sample home, from the catalog it is shown. */
function fakeModel(t) {
  return startFake(t, (req, raw) => {
    const body = JSON.parse(raw);
    const turn = body.messages[0].content.find((b) => b.type === 'text').text;
    const message = /<message>\n([\s\S]*?)\n<\/message>/.exec(turn)?.[1] ?? '';
    const row = (name) => turn.split('\n').find((l) => l.split(' | ')[1] === name)?.split(' | ');
    let decision = { lang: 'en', reply: 'Noted.', actions: [{ type: 'none' }], show_photos: [] };
    if (/christmas lights/i.test(message)) {
      const [id, , place] = row('Christmas lights');
      decision = { ...decision, reply: `Your Christmas lights are in ${place}.`, show_photos: [id] };
    } else if (/drill is now in the garage/i.test(message)) {
      const [id] = row('Cordless drill');
      decision = { ...decision, reply: 'Moved the drill to the garage.', actions: [{ type: 'move_item', item_id: id, new_place: 'garage' }] };
    } else if (/where is the drill/i.test(message)) {
      decision = { ...decision, reply: `The drill is in ${row('Cordless drill')[2]}.` };
    }
    return {
      body: {
        id: 'msg_fake', type: 'message', role: 'assistant', model: 'test-model', stop_reason: 'end_turn', stop_sequence: null,
        content: [{ type: 'text', text: JSON.stringify(decision) }],
        usage: { input_tokens: 10, output_tokens: 10 },
      },
    };
  });
}

/** Start the server; `demo` is the value of DEMO_API (undefined leaves it unset); `extraEnv` overrides the rest. */
async function startServer(t, demo, extraEnv = {}) {
  const port = await freePort();
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-server-'));
  const env = {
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
    ...extraEnv,
  };
  delete env.DEMO_API;
  if (demo !== undefined) env.DEMO_API = demo;

  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER], { env, stdio: ['ignore', 'pipe', 'pipe'] });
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
    health: () => fetch(`${base}/api/health`),
    page: () => fetch(`${base}/`),
    turns: async () => (await fetch(`${base}/api/turns`)).json(),
    brain: (body = '{"text":"hello"}', headers = {}) =>
      fetch(`${base}/api/brain`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body }),
    ask: async (text, session, headers = {}) => {
      const res = await fetch(`${base}/api/brain`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...headers },
        body: JSON.stringify({ text, session }),
      });
      return { status: res.status, headers: res.headers, json: await res.json() };
    },
    webhook: (event) =>
      fetch(`${base}/webhook`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(event) }),
  };
}

const waitFor = async (check, what, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`timed out waiting for ${what}`);
};

test('POST /api/brain is a 404 unless DEMO_API=1 (unset, 0 and other values)', async (t) => {
  for (const demo of [undefined, '0', 'true']) {
    const server = await startServer(t, demo);
    assert.equal((await server.health()).status, 200, 'the rest of the server works');
    const res = await server.brain();
    assert.equal(res.status, 404, `DEMO_API=${demo}`);
    assert.deepEqual(await res.json(), { error: 'not found' });
  }
});

test('with DEMO_API=1 the route answers, and the 61st request from one address in 10 minutes gets 429', async (t) => {
  const server = await startServer(t, '1');
  for (let i = 0; i < 60; i++) {
    const res = await server.brain();
    assert.equal(res.status, 200, `request ${i + 1}`);
    assert.equal(typeof (await res.json()).reply, 'string');
  }
  const limited = await server.brain();
  assert.equal(limited.status, 429);
  assert.match((await limited.json()).error, /too many requests/);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);

  // the address is the LAST x-forwarded-for entry (the one the proxy added): another one has its own allowance
  const other = await server.brain('{"text":"hello"}', { 'x-forwarded-for': '10.0.0.1, 203.0.113.50' });
  assert.equal(other.status, 200);
  const sameAgain = await server.brain('{"text":"hello"}', { 'x-forwarded-for': '203.0.113.50' });
  assert.equal(sameAgain.status, 200);
});

test('with DEMO_API=1, invalid JSON is a 400, not a server error', async (t) => {
  const server = await startServer(t, '1');
  const res = await server.brain('{not json');
  assert.equal(res.status, 400);
});

// ---- the web sandbox over HTTP ----

const SESSION_A = 'websession-aaaa1111';
const SESSION_B = 'websession-bbbb2222';

test('with DEMO_API=1 the answer is {reply, photos: []}, for "text" and for "message"', async (t) => {
  const server = await startServer(t, '1');
  const viaText = await server.ask('hello there', SESSION_A);
  assert.equal(viaText.status, 200);
  assert.deepEqual(Object.keys(viaText.json).sort(), ['photos', 'reply']);
  assert.equal(typeof viaText.json.reply, 'string');
  assert.deepEqual(viaText.json.photos, []);

  const viaMessage = await server.brain(JSON.stringify({ message: 'hello there', session: SESSION_A }));
  assert.equal(viaMessage.status, 200);
  assert.deepEqual((await viaMessage.json()).photos, []);
});

test('empty text, ? and HELP get the fixed help reply; a missing or bad session still works', async (t) => {
  const server = await startServer(t, '1');
  const first = await server.ask('', SESSION_A);
  assert.equal(first.status, 200);
  assert.match(first.json.reply, /shared memory/);
  assert.doesNotMatch(first.json.reply, /JOIN [A-Z]+-\d\d/);
  assert.deepEqual((await server.ask('?', SESSION_A)).json, first.json);
  assert.deepEqual((await server.ask('help', undefined)).json, first.json);
  assert.deepEqual((await server.ask('', 'not a valid session!')).json, first.json);
  const noBody = await server.brain('{}');
  assert.equal(noBody.status, 200);
  assert.deepEqual(await noBody.json(), first.json);
  const nul = await server.brain('null');
  assert.equal(nul.status, 200, 'a JSON null body is not a server error');
});

test('the sandbox answers from its sample home, remembers changes per session, and never answers with photos', async (t) => {
  const model = await fakeModel(t);
  const server = await startServer(t, '1', { ANTHROPIC_API_KEY: 'test-key', AI_MODEL: 'test-model', ANTHROPIC_BASE_URL: model.url });

  const lights = await server.ask('Where are the Christmas lights?', SESSION_A);
  assert.equal(lights.status, 200);
  assert.deepEqual(lights.json, { reply: 'Your Christmas lights are in garage, top shelf.', photos: [] });

  const seenByModel = model.hits.map((h) => JSON.parse(h.raw).messages[0].content.find((b) => b.type === 'text').text).join('\n');
  for (const sample of ['Christmas lights', 'Advent wreath', 'Weihnachtsschmuck', 'Dachboden, Kiste 3', 'Spare keys', 'desk, top drawer']) {
    assert.ok(seenByModel.includes(sample), `the model saw "${sample}" in the sample home`);
  }

  assert.equal((await server.ask('The drill is now in the garage', SESSION_A)).json.reply, 'Moved the drill to the garage.');
  assert.equal((await server.ask('where is the drill?', SESSION_A)).json.reply, 'The drill is in garage.');
  assert.equal((await server.ask('where is the drill?', SESSION_B)).json.reply, 'The drill is in basement, red toolbox.', 'another session has its own home');
});

test('web sandbox turns never reach the public mirror or the user counter, and the console shows no text', async (t) => {
  const counter = await startFake(t, () => ({ body: { ok: true } }));
  const model = await fakeModel(t);
  const server = await startServer(t, '1', {
    ANTHROPIC_API_KEY: 'test-key',
    AI_MODEL: 'test-model',
    ANTHROPIC_BASE_URL: model.url,
    MS_PROJECT_ID: 'proj_test',
    MS_INGEST_KEY: 'key_test',
    MS_USERS_ENDPOINT: `${counter.url}/users`,
    MIRROR_NUMBERS: '+14155550123', // the control sender is the mirror line, so its turn is public
  });

  // control: a real (webhook) message is counted once and is in the mirror, with its text redacted
  const SECRET = 'my wallet is under the sofa, call +1 415 555 0123';
  const res = await server.webhook({
    event_type: 'message.received',
    event_id: 'evt_control',
    data: { chat_id: 'chat_1', from: '+14155550123', message: { parts: [{ type: 'text', value: SECRET }] } },
  });
  assert.equal(res.status, 200);
  await waitFor(() => counter.hits.length === 1, 'the user counter ping');
  await waitFor(() => server.output().includes('[agent] failed'), 'the webhook to be processed (the send fails: no Linq key)');
  assert.equal((await server.turns()).turns.length, 1, 'the real message is in the mirror');
  assert.ok(!JSON.stringify(await server.turns()).includes('415555'), 'and its number is masked');

  // the web sandbox: several turns, none counted, none shown
  for (const text of ['Where are the Christmas lights?', 'The drill is now in the garage', 'ZEBRA-TOKEN-7731 is my private note']) {
    assert.equal((await server.ask(text, SESSION_A)).status, 200);
  }
  assert.equal(counter.hits.length, 1, 'demo turns send no user-counter ping');
  const mirror = await server.turns();
  assert.equal(mirror.turns.length, 1, 'demo turns are not in the mirror');
  assert.ok(!JSON.stringify(mirror).includes('ZEBRA'));

  // the console: lengths and pseudonyms only
  const out = server.output();
  assert.match(out, /\[turn\] who=u_[0-9a-f]{10} dir=in len=\d+ media=0/);
  assert.match(out, /\[demo\] who=u_[0-9a-f]{10} len=\d+ ms=\d+/);
  const words = out.replace(/\bu_[0-9a-f]{10}\b/g, 'u_'); // a random pseudonym can have "415" in it by chance
  for (const leak of ['wallet', 'sofa', '4155550123', '415', 'ZEBRA', 'Christmas lights?', 'drill is now']) {
    assert.ok(!words.includes(leak), `the console must not contain "${leak}"`);
  }
  assert.ok(!/\[(in|out)\]/.test(out), 'the old line format is gone');
});

test('a web session may send 100 messages a day, then gets a 429; other sessions are not affected', async (t) => {
  const server = await startServer(t, '1');
  const from = (i) => ({ 'x-forwarded-for': `198.51.100.${i}` }); // spread over addresses, so only the session limit applies
  for (let i = 1; i <= 100; i++) {
    const r = await server.ask('', SESSION_A, from(i));
    assert.equal(r.status, 200, `message ${i}`);
  }
  const limited = await server.ask('', SESSION_A, from(101));
  assert.equal(limited.status, 429);
  assert.match(limited.json.error, /too many requests/);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
  assert.equal((await server.ask('', SESSION_B, from(102))).status, 200);
});

test('without a session the limit is per address, not shared by everybody', async (t) => {
  const server = await startServer(t, '1');
  for (let i = 0; i < 60; i++) assert.equal((await server.ask('', undefined, { 'x-forwarded-for': '203.0.113.1' })).status, 200);
  assert.equal((await server.ask('', undefined, { 'x-forwarded-for': '203.0.113.1' })).status, 429);
  assert.equal((await server.ask('', undefined, { 'x-forwarded-for': '203.0.113.2' })).status, 200);
});

// ---- the companion page ----

test('GET / and GET /api/health are open (no login) and GET /api/turns starts empty', async (t) => {
  const server = await startServer(t);
  const page = await server.page();
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-type'), /text\/html/);
  const health = await server.health();
  assert.equal(health.status, 200);
  assert.equal((await health.json()).ok, true);
  const turns = await fetch(`${server.base}/api/turns`);
  assert.equal(turns.status, 200);
  assert.deepEqual(await turns.json(), { turns: [] });
});

test('the page has the one-tap sms START link above everything else, with the number filled in', async (t) => {
  const server = await startServer(t, undefined, { LINQ_NUMBER: '+1 (415) 555-0100', MS_PROJECT_SLUG: 'demo-slug' });
  const html = await (await server.page()).text();
  assert.ok(html.includes('href="sms:+14155550100?&body=START"'), 'sms:+1...?&body=START');
  assert.ok(html.indexOf('sms:+14155550100') < html.indexOf('id="try-h"'), 'the button comes before the tester');
  assert.ok(html.indexOf('sms:+14155550100') < html.indexOf('id="live-h"'), 'and before the live mirror');
  assert.ok(html.includes('<strong id="num">+14155550100</strong>'), 'the number is also shown as text for desktop visitors');
  assert.ok(!html.includes('{{'), 'no placeholder is left over');
  assert.match(html, /<script defer src="https:\/\/app\.merryshipmas\.com\/u\.js" data-project="demo-slug"><\/script>/);
});

test('the page works without a number or a tracker, and the tracker slug is sanitized', async (t) => {
  const bare = await startServer(t);
  const html = await (await bare.page()).text();
  assert.ok(html.includes('href="sms:?&body=START"'));
  assert.ok(!html.includes('u.js'));
  assert.ok(!html.includes('{{'));

  const odd = await startServer(t, undefined, { MS_PROJECT_SLUG: 'a"><script>x</script>' });
  const oddHtml = await (await odd.page()).text();
  assert.ok(oddHtml.includes('data-project="ascriptxscript"'));
});

test('the page: tester, live mirror, how it works, privacy line, three chips, labels, and nothing external', async (t) => {
  const server = await startServer(t, undefined, { LINQ_NUMBER: '+14155550100' });
  const html = await (await server.page()).text();
  for (const need of ['Try it here', 'Sample home, not your real one', 'Live from iMessage', 'The last 6 messages', 'How it works', "Where are the Christmas lights?", 'I lent the drill to Sam', 'Box 7 is in the garage, it has a tent', '¿Dónde están los pasaportes?']) {
    assert.ok(html.includes(need), need);
  }
  assert.ok(html.includes("fetch('/api/brain'") && html.includes("fetch('/api/turns?limit=6'"));
  assert.ok(html.includes('setInterval(poll, 5000)'), 'the mirror refreshes every 5 seconds');
  assert.ok(html.includes('localStorage'), 'the session id is kept in localStorage');
  assert.match(html, /<label class="sr" for="msg">/);
  assert.match(html, /role="log"/);
  assert.match(html, /prefers-reduced-motion/);
  assert.match(html, /<meta name="viewport"/);
  assert.match(html, /<html lang="en">/);

  // no external fonts, scripts, styles or images (the optional u.js tag is not in this page without a slug)
  assert.deepEqual(html.match(/(?:src|href)="https?:\/\/[^"]*"/g) ?? [], []);
  assert.ok(!/@import|url\(https?:/.test(html));
  // 45 KB until the house picture section came (its markup, styles and the reader of its stream are about 19 KB)
  assert.ok(html.length < 65_000, `the page stays small (${html.length} bytes)`);
});

test('a HEAD request is answered like GET, without a body', async (t) => {
  const server = await startServer(t, undefined, { LINQ_NUMBER: '+14155550100' });
  for (const path of ['/', '/api/health', '/labels', '/map', '/box', '/home', '/brand/favicon.svg']) {
    const res = await fetch(server.base + path, { method: 'HEAD' });
    assert.equal(res.status, 200, path);
    assert.equal(await res.text(), '');
  }
  assert.equal((await fetch(`${server.base}/nothing-here`, { method: 'HEAD' })).status, 404);
  assert.equal((await fetch(`${server.base}/webhook`, { method: 'HEAD' })).status, 404, 'only what GET answers');
});

test('the page script parses, and the no-dash and no-brand rules hold for the page', async () => {
  const src = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const script = /<script>([\s\S]*)<\/script>/.exec(src)[1];
  assert.doesNotThrow(() => new vm.Script(script));
  assert.ok(!new RegExp(['cl', 'aude'].join(''), 'i').test(src), 'the AI brand word is not on the page');
  assert.ok(!/[\u2013\u2014]/.test(src));
});

test('the address of the sample dashboard in an answer becomes a link, and nothing else in it does', async () => {
  const src = await readFile(new URL('../public/index.html', import.meta.url), 'utf8');
  const fn = /const SAMPLE = [\s\S]*?\n  const bubble = [\s\S]*?\n  \};/.exec(src)[0];
  const node = (tag) => ({ tag, kids: [], append(...k) { this.kids.push(...k); } });
  const run = (cls, text) => {
    const log = { appendChild(d) { this.last = d; } };
    vm.runInNewContext(`${fn}\nbubble(cls, text);`, { document: { createElement: node }, log, cls, text, String });
    return log.last.kids.map((k) => (typeof k === 'string' ? k : { [k.tag]: k.href })).filter((k) => k !== '');
  };
  assert.deepEqual(run('bot', 'Open it at /home?demo=1 and press <b>Download</b>.'), ['Open it at ', { a: '/home?demo=1' }, ' and press <b>Download</b>.']);
  assert.deepEqual(run('bot', 'See https://example.com'), ['See https://example.com']);
  assert.deepEqual(run('me', 'what is /home?demo=1'), ['what is /home?demo=1']);
});

// ---- the owner's dashboard API over HTTP (docs/DASHBOARD_API.md) ----

const HOME_KEYS = ['export_ready', 'home', 'house_ready', 'invites', 'items', 'languages', 'me', 'members', 'requests'];
const demoHome = (server, session = SESSION_A, extra = {}) =>
  fetch(`${server.base}/api/demo/home`, { headers: { 'x-demo-session': session, ...extra } });

test('/api/demo/home is a 404 unless DEMO_API=1 (unset, 0 and other values)', async (t) => {
  for (const demo of [undefined, '0', 'true']) {
    const server = await startServer(t, demo);
    const res = await demoHome(server);
    assert.equal(res.status, 404, `DEMO_API=${demo}`);
    assert.deepEqual(await res.json(), { error: 'not found' });
    const post = await fetch(`${server.base}/api/demo/home/invites`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-demo-session': SESSION_A },
      body: JSON.stringify({ contact: '+10000000077', lang: 'de' }),
    });
    assert.equal(post.status, 404);
  }
});

test('with DEMO_API=1 the demo dashboard answers with the agreed keys, needs a session id, and keeps state per session', async (t) => {
  const server = await startServer(t, '1');
  const res = await demoHome(server);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control'), /no-store/);
  const body = await res.json();
  assert.deepEqual(Object.keys(body).sort(), HOME_KEYS);
  assert.deepEqual(body.languages.map((l) => l.code), ['en', 'de', 'es', 'fr', 'ar']);
  assert.equal(body.requests.length, 3);

  assert.equal((await fetch(`${server.base}/api/demo/home`)).status, 400, 'no session id');
  const pending = body.requests.find((r) => r.status === 'pending');
  const approved = await fetch(`${server.base}/api/demo/home/requests/${pending.id}/approve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-demo-session': SESSION_A },
    body: '{}',
  });
  assert.equal(approved.status, 200);
  const other = await (await demoHome(server, SESSION_B)).json();
  assert.equal(other.requests.find((r) => r.id === pending.id), undefined, 'another session has its own sample requests');
  assert.equal((await (await demoHome(server)).json()).requests.find((r) => r.id === pending.id).status, 'approved');
});

test('HIDDEN_LANGS leaves a language out of languages[] in the demo dashboard', async (t) => {
  const server = await startServer(t, '1', { HIDDEN_LANGS: 'ar,klingon' });
  const body = await (await demoHome(server)).json();
  assert.deepEqual(body.languages.map((l) => l.code), ['en', 'de', 'es', 'fr']);
  assert.ok(server.output().includes('[config] HIDDEN_LANGS'), 'one boot warning about the unsupported entry');
  assert.ok(!server.output().includes('klingon'), 'and it never prints the value');
});

test('/api/home is closed without a session, refuses a wrong content type, and never sets a cookie for a bad token', async (t) => {
  const server = await startServer(t);
  const read = await fetch(`${server.base}/api/home`);
  assert.equal(read.status, 401);
  assert.deepEqual(await read.json(), { error: 'unauthorized' });

  const wrongType = await fetch(`${server.base}/api/home/session`, { method: 'POST', body: JSON.stringify({ token: 'x' }) });
  assert.equal(wrongType.status, 415);
  assert.deepEqual(await wrongType.json(), { error: 'unsupported_media_type' });

  const bad = await fetch(`${server.base}/api/home/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: 'a'.repeat(43) }),
  });
  assert.equal(bad.status, 401);
  assert.equal(bad.headers.get('set-cookie'), null);
  assert.deepEqual(await bad.json(), { error: 'invalid_token' });

  const del = await fetch(`${server.base}/api/home/items/00000000-0000-4000-8000-000000000000`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' } });
  assert.equal(del.status, 401);
  assert.equal((await fetch(`${server.base}/api/home/photos/00000000-0000-4000-8000-000000000000`)).status, 401);
});
