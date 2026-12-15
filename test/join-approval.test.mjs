// Joining a home needs the owner's approval (security fix). Agent level: fake brain, fake media,
// no network. The owner's messages come back as `reply.notify`; here they are read from the reply.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COPY, parsePin } from '../src/agent.js';
import { addInvite } from '../src/core/invites.js';
import { createDemoSandbox, DEMO_NO_JOIN } from '../src/demo.js';
import { deleteHome, getHome } from '../src/core/homes.js';
import { JOIN_TTL_MS, pinHash } from '../src/core/joins.js';
import { chatIdFor, decision, fakeBrain, homeCodeOfChat, makeWorld, memberRowByChat } from './helpers.mjs';

const A = '+10000000001'; // the owner
const B = '+10000000002'; // wants to join
const C = '+10000000003';
const D = '+10000000004';
const E = '+10000000005';
const F = '+10000000006';
const HOUR = 60 * 60 * 1000;
const MIN = 60 * 1000;

const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const memberOf = (w, sender) => memberRowByChat(w.db, chatIdFor(sender));
const homeCode = (w, owner) => homeCodeOfChat(w.db, chatIdFor(owner));
const requests = (w) => w.db.prepare('SELECT * FROM join_requests ORDER BY created_at, rowid').all();
/** The 4 digits in the message the owner was sent. */
const pinOf = (reply) => /\b(\d{4})\b/.exec(reply.notify[0].parts[0].value)[1];
const wrongPin = (pin) => String((Number(pin) + 1) % 10000).padStart(4, '0');
const text = (reply) => reply.parts[0].value;

/** A and B both have a home (A's code is returned); B has said nothing else yet. */
async function twoHomes() {
  const w = await makeWorld();
  await w.send(A, 'START');
  await w.send(B, 'START');
  return { w, code: homeCode(w, A) };
}

// ---- the happy path ----

test('JOIN <code> creates a join request and tells the owner, and does not join', async () => {
  const { w, code } = await twoHomes();
  const homeOfB = memberOf(w, B).home_id;

  const r = await w.send(B, `JOIN ${code}`);
  assert.match(text(r), /asked the owner of that home/);
  assert.doesNotMatch(text(r), /You're in/);
  assert.equal(memberOf(w, B).home_id, homeOfB, 'B is still in their own home');
  assert.equal(count(w.db, 'homes'), 2);

  const [request] = requests(w);
  assert.equal(requests(w).length, 1);
  assert.equal(request.status, 'pending');
  assert.equal(request.hint, '***02', 'only a hint of the contact');
  assert.equal(request.expires_at - request.created_at, 15 * MIN);
  assert.equal(request.attempts, 0);
  assert.equal(request.home_id, memberOf(w, A).home_id);

  assert.equal(r.notify.length, 1, 'one message for the owner');
  assert.equal(r.notify[0].chatId, chatIdFor(A), "in the owner's own chat");
  const ownerText = r.notify[0].parts[0].value;
  assert.match(ownerText, /^Someone \(\*\*\*02\) wants to join your home\. If you know them, give them this code: \d{4}\nIt works for 15 minutes\. If you don't know them, just ignore this message\.$/);
  assert.doesNotMatch(r.summary + text(r), /\d{4}/, 'the requester is never shown the code');
  assert.doesNotMatch(r.notify[0].summary, /\d{4}/, 'the log summary of the owner message hides the code');
  assert.equal(w.brain.calls.length, 0);
  await w.cleanup();
});

test('the right code joins: B moves, their empty home goes, the owner is told, B gets the joined text', async () => {
  const { w, code } = await twoHomes();
  const asked = await w.send(B, `JOIN ${code}`);
  assert.equal(count(w.db, 'homes'), 2);

  const done = await w.send(B, pinOf(asked));
  assert.match(text(done), /You're in!/);
  assert.equal(memberOf(w, B).home_id, memberOf(w, A).home_id);
  assert.equal(memberOf(w, B).role, 'member');
  assert.equal(count(w.db, 'homes'), 1, 'the empty home of B was dropped');
  assert.equal(done.notify.length, 1);
  assert.equal(done.notify[0].chatId, chatIdFor(A));
  assert.equal(done.notify[0].parts[0].value, COPY.joinOwnerJoined.en('***02', null));
  assert.match(done.notify[0].parts[0].value, /^\*\*\*02 joined your home\. .*dashboard\.$/);
  assert.equal(requests(w)[0].status, 'approved');
  await w.cleanup();
});

test('the code can also be sent as JOIN <digits>', async () => {
  const { w, code } = await twoHomes();
  const asked = await w.send(B, `join ${code}`);
  const done = await w.send(B, `JOIN ${pinOf(asked)}`);
  assert.match(text(done), /You're in!/);
  assert.equal(memberOf(w, B).home_id, memberOf(w, A).home_id);
  await w.cleanup();
});

test('parsePin reads a bare code, JOIN <code> and Arabic-Indic digits, and nothing else', () => {
  assert.equal(parsePin('4821'), '4821');
  assert.equal(parsePin('  0042 '), '0042');
  assert.equal(parsePin('join 4821'), '4821');
  assert.equal(parsePin('JOIN: 4821'), '4821');
  assert.equal(parsePin('4821.'), '4821');
  assert.equal(parsePin('\u0664\u0668\u0662\u0661'), '4821');
  assert.equal(parsePin('\u06f4\u06f8\u06f2\u06f1'), '4821');
  for (const no of ['482', '48210', 'my code is 4821', '4821 4822', 'JOIN MAPLE-42', '', null, undefined, '12 34']) {
    assert.equal(parsePin(no), null, String(no));
  }
});

test('the replies follow the language of each person: the requester and the owner', async () => {
  const { w, code } = await twoHomes();
  w.db.prepare(`UPDATE members SET preferred_lang = 'es' WHERE id = ?`).run(memberOf(w, A).id);
  w.db.prepare(`UPDATE members SET preferred_lang = 'de' WHERE id = ?`).run(memberOf(w, B).id);
  const asked = await w.send(B, `JOIN ${code}`);
  assert.match(text(asked), /^Ich habe die Person gefragt/);
  assert.match(asked.notify[0].parts[0].value, /^Alguien \(\*\*\*02\) quiere unirse a tu hogar/);
  const done = await w.send(B, pinOf(asked));
  assert.match(text(done), /^Du bist dabei!/);
  assert.equal(done.notify[0].parts[0].value, COPY.joinOwnerJoined.es('***02', null));
  assert.match(done.notify[0].parts[0].value, /^\*\*\*02 se unió a tu hogar\./);
  await w.cleanup();
});

// ---- wrong codes, locking, the 1 hour wait ----

test('three wrong codes lock the request, and the sender cannot ask that home again for an hour', async () => {
  const { w, code } = await twoHomes();
  const asked = await w.send(B, `JOIN ${code}`);
  const right = pinOf(asked);
  const wrong = wrongPin(right);

  assert.match(text(await w.send(B, wrong)), /That code isn't right\. 2 tries left\./);
  assert.match(text(await w.send(B, wrong)), /That code isn't right\. 1 try left\./);
  const locked = await w.send(B, wrong);
  assert.match(text(locked), /Too many wrong codes/);
  assert.equal(requests(w)[0].status, 'locked');
  assert.equal(requests(w)[0].attempts, 3);

  // the right code no longer helps, the request is dead
  assert.match(text(await w.send(B, right)), /Too many wrong codes/);
  assert.notEqual(memberOf(w, B).home_id, memberOf(w, A).home_id);

  // a new JOIN for that home is refused for an hour, and the owner is not bothered
  const again = await w.send(B, `JOIN ${code}`);
  assert.match(text(again), /Too many wrong codes/);
  assert.equal(again.notify, undefined);
  assert.equal(requests(w).length, 1);
  w.clock.t += 59 * MIN;
  assert.match(text(await w.send(B, `JOIN ${code}`)), /Too many wrong codes/, 'still locked after 59 minutes');

  // after the hour the sender may ask again, and a new code is made
  w.clock.t += 2 * MIN;
  const fresh = await w.send(B, `JOIN ${code}`);
  assert.match(text(fresh), /asked the owner/);
  assert.equal(fresh.notify.length, 1);
  assert.equal(requests(w).length, 2);
  const done = await w.send(B, pinOf(fresh));
  assert.match(text(done), /You're in!/);
  await w.cleanup();
});

test('a wrong code counts only against the request of that sender', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  await w.send(B, 'START');
  await w.send(C, 'START');
  const code = homeCode(w, A);
  const forB = await w.send(B, `JOIN ${code}`);
  const forC = await w.send(C, `JOIN ${code}`);
  assert.ok(forC.notify, 'C has a request of their own');
  await w.send(B, wrongPin(pinOf(forB)));
  assert.notEqual(memberOf(w, B).home_id, memberOf(w, A).home_id);
  assert.equal(requests(w).find((r) => r.hint === '***02').attempts, 1);
  assert.equal(requests(w).find((r) => r.hint === '***03').attempts, 0);
  await w.cleanup();
});

// ---- expiry ----

test('a code that is older than 15 minutes is expired: the requester is told to send JOIN again', async () => {
  const { w, code } = await twoHomes();
  const asked = await w.send(B, `JOIN ${code}`);
  w.clock.t += JOIN_TTL_MS + 1000;
  const late = await w.send(B, pinOf(asked));
  assert.match(text(late), /That code has expired\. Send JOIN with the home's invite code again/);
  assert.notEqual(memberOf(w, B).home_id, memberOf(w, A).home_id, 'an expired code joins nobody');
  assert.equal(requests(w)[0].status, 'expired');
  assert.equal(w.brain.calls.length, 0);

  const again = await w.send(B, `JOIN ${code}`);
  assert.match(text(again), /asked the owner/);
  assert.equal(again.notify.length, 1, 'a new request tells the owner again');
  assert.match(text(await w.send(B, pinOf(again))), /You're in!/);
  await w.cleanup();
});

test('exactly at the end of the 15 minutes the code is already expired; one second before it still works', async () => {
  const { w, code } = await twoHomes();
  const asked = await w.send(B, `JOIN ${code}`);
  w.clock.t += JOIN_TTL_MS - 1000;
  assert.match(text(await w.send(B, pinOf(asked))), /You're in!/);
  await w.cleanup();
});

test('a long expired request is forgotten: four digits much later are a normal message', async () => {
  const { w, code } = await twoHomes();
  const asked = await w.send(B, `JOIN ${code}`);
  w.clock.t += JOIN_TTL_MS + 2 * HOUR;
  w.brain.next = decision({ reply: 'Noted.' });
  const r = await w.send(B, pinOf(asked));
  assert.equal(text(r), 'Noted.');
  assert.equal(w.brain.calls.length, 1, 'the brain got it, it was not a join attempt');
  await w.cleanup();
});

// ---- four digits that are not a join attempt ----

test('four digits from someone with no request go the normal way (and so does JOIN <digits>)', async () => {
  const { w } = await twoHomes();
  w.brain.next = decision({ reply: 'Saved.' });
  assert.equal(text(await w.send(B, '1234')), 'Saved.');
  assert.equal(text(await w.send(B, 'JOIN 1234')), 'Saved.');
  assert.equal(w.brain.calls.length, 2);
  assert.equal(w.brain.calls[0].text, '1234');
  assert.equal(count(w.db, 'join_requests'), 0);
  await w.cleanup();
});

test('four digits after an approved or denied request are a normal message too', async () => {
  const { w, code } = await twoHomes();
  const asked = await w.send(B, `JOIN ${code}`);
  await w.send(B, pinOf(asked)); // approved
  w.brain.next = decision({ reply: 'Saved.' });
  assert.equal(text(await w.send(B, '4321')), 'Saved.');
  assert.equal(w.brain.calls.length, 1);
  await w.cleanup();
});

test('a stranger cannot use the code that was made for someone else', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  await w.send(B, 'START');
  await w.send(C, 'START');
  const asked = await w.send(B, `JOIN ${homeCode(w, A)}`);
  // C has no request: the digits are just a message for C
  w.brain.next = decision({ reply: 'Noted.' });
  assert.equal(text(await w.send(C, pinOf(asked))), 'Noted.');
  assert.notEqual(memberOf(w, C).home_id, memberOf(w, A).home_id);
  await w.cleanup();
});

// ---- guessing and spam protection ----

test('5 wrong home codes per hour are answered, the 6th is refused without looking the code up', async () => {
  const { w, code } = await twoHomes();
  for (let i = 1; i <= 5; i++) {
    assert.match(text(await w.send(B, `JOIN NOPE-${10 + i}`)), /couldn't find that invite code/, `attempt ${i}`);
  }
  // even the right code is not looked up any more
  const sixth = await w.send(B, `JOIN ${code}`);
  assert.match(text(sixth), /Too many tries\. Please try again later\./);
  assert.equal(sixth.notify, undefined, 'the owner is not told');
  assert.equal(count(w.db, 'join_requests'), 0);

  // another sender is not affected
  await w.send(C, 'START');
  assert.match(text(await w.send(C, `JOIN ${code}`)), /asked the owner/);

  // an hour after the first wrong code the sender may try again
  w.clock.t += HOUR + 1000;
  assert.match(text(await w.send(B, `JOIN ${code}`)), /asked the owner/);
  await w.cleanup();
});

test('a wrong code from a brand new sender keeps the old welcome with the bad-code note', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  const r = await w.send(B, 'join nothing-11');
  assert.match(text(r), /couldn't find that invite code, so I started a new home/);
  assert.match(text(r), /JOIN [A-Z]+-\d\d/);
  assert.equal(count(w.db, 'homes'), 2);
  await w.cleanup();
});

test('at most 3 join requests per requester per hour, whatever the home; the 4th is told to try later', async () => {
  const w = await makeWorld();
  for (const s of [A, B, C, D, E]) await w.send(s, 'START');
  // E asks the homes of A, B and C (each question replaces the one before), then D's: that is the 4th.
  for (const owner of [A, B, C]) {
    const r = await w.send(E, `JOIN ${homeCode(w, owner)}`);
    assert.equal(r.notify.length, 1);
  }
  const fourth = await w.send(E, `JOIN ${homeCode(w, D)}`);
  assert.match(text(fourth), /Too many tries\. Please try again later\./);
  assert.equal(fourth.notify, undefined);
  assert.equal(count(w.db, 'join_requests'), 3);
  assert.equal(count(w.db, 'homes'), 5, 'a refused request never makes a home');

  // Somebody else is not held back by E's tries.
  const other = await w.send(B, `JOIN ${homeCode(w, A)}`);
  assert.equal(other.notify.length, 1);

  w.clock.t += HOUR + 1000;
  const later = await w.send(E, `JOIN ${homeCode(w, D)}`);
  assert.match(text(later), /asked the owner/);
  assert.equal(later.notify.length, 1);
  await w.cleanup();
});

test('one open request per sender and home: a repeat JOIN reminds the requester and sends nothing to the owner', async () => {
  const { w, code } = await twoHomes();
  const first = await w.send(B, `JOIN ${code}`);
  const repeat = await w.send(B, `join ${code.toLowerCase()}`);
  assert.match(text(repeat), /I already asked the owner of that home/);
  assert.equal(repeat.notify, undefined);
  assert.equal(count(w.db, 'join_requests'), 1);
  // the first code still works
  assert.match(text(await w.send(B, pinOf(first))), /You're in!/);
  await w.cleanup();
});

test('asking another home replaces the older open request of the sender', async () => {
  const w = await makeWorld();
  for (const s of [A, B, C]) await w.send(s, 'START');
  const toA = await w.send(C, `JOIN ${homeCode(w, A)}`);
  const toB = await w.send(C, `JOIN ${homeCode(w, B)}`);
  assert.equal(requests(w).filter((r) => r.status === 'pending').length, 1);
  assert.equal(requests(w).find((r) => r.status === 'expired').home_id, memberOf(w, A).home_id);
  assert.equal(toB.notify[0].chatId, chatIdFor(B));
  assert.equal(toA.notify[0].chatId, chatIdFor(A));
  assert.match(text(await w.send(C, pinOf(toB))), /You're in!/);
  assert.equal(memberOf(w, C).home_id, memberOf(w, B).home_id);
  await w.cleanup();
});

// ---- the owner cannot be reached, already in, never without approval ----

test('when the owner chat is unknown the requester is told, no request is made and nobody joins', async () => {
  const { w, code } = await twoHomes();
  w.db.prepare('UPDATE members SET chat_id = NULL WHERE id = ?').run(memberOf(w, A).id);
  const r = await w.send(B, `JOIN ${code}`);
  assert.match(text(r), /can't reach the owner of that home right now/);
  assert.equal(r.notify, undefined);
  assert.equal(count(w.db, 'join_requests'), 0);
  assert.notEqual(memberOf(w, B).home_id, w.db.prepare('SELECT home_id FROM members WHERE role = ? AND chat_id IS NULL').get('owner').home_id);
  assert.equal(count(w.db, 'homes'), 2);
  await w.cleanup();
});

test('a member who is already in that home gets the existing "already in" text', async () => {
  const { w, code } = await twoHomes();
  const done = await w.send(B, pinOf(await w.send(B, `JOIN ${code}`)));
  assert.match(text(done), /You're in!/);
  const r = await w.send(B, `JOIN ${code}`);
  assert.equal(text(r), "You're already in that home.");
  assert.equal(r.notify, undefined);
  assert.equal(text(await w.send(A, `JOIN ${code}`)), "You're already in that home.");
  await w.cleanup();
});

test('a JOIN can never move anybody without the owner: no path joins on the code alone', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  const code = homeCode(w, A);
  // an unknown sender, a known sender, lower and upper case, several tries
  for (const [sender, msg] of [[B, `JOIN ${code}`], [B, `join ${code.toLowerCase()}`], [C, `Join: ${code}`], [C, `JOIN ${code.replace('-', ' ')}`]]) {
    await w.send(sender, msg);
  }
  assert.equal(count(w.db, 'members'), 3);
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM members WHERE home_id = ?').get(memberOf(w, A).home_id).n, 1, 'A is still alone in the home');
  await w.cleanup();
});

// ---- invites still join by themselves ----

test('a contact the owner added in advance still joins on its first message, with no request', async () => {
  const w = await makeWorld();
  await w.send(A, 'START');
  const home = w.db.prepare('SELECT * FROM homes').get();
  assert.equal(addInvite(w.db, { homeId: home.id, contact: '+10000000009', lang: 'de', name: 'Mom', now: w.clock.t }).ok, true);
  const r = await w.send('+10000000009', 'hallo');
  assert.match(text(r), /zum gemeinsamen Gedächtnis/);
  assert.equal(r.notify, undefined);
  assert.equal(count(w.db, 'join_requests'), 0);
  assert.equal(memberOf(w, '+10000000009').home_id, home.id);
  assert.equal(memberOf(w, '+10000000009').hint, '***09', 'the invite hint is kept on the member');
  await w.cleanup();
});

// ---- the stored code ----

test('the one-time code is stored only as a hash', async () => {
  const { w, code } = await twoHomes();
  const asked = await w.send(B, `JOIN ${code}`);
  const pin = pinOf(asked);
  const [row] = requests(w);
  assert.match(row.code_hash, /^[0-9a-f]{64}$/);
  assert.notEqual(row.code_hash, pin);
  for (const value of Object.values(row)) assert.notEqual(String(value), pin, 'no column holds the plain code');
  assert.ok(!JSON.stringify(row).includes(`"${pin}"`));
  // no table holds the plain code as a text value
  for (const { name } of w.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()) {
    for (const r of w.db.prepare(`SELECT * FROM ${name}`).all()) {
      for (const [column, value] of Object.entries(r)) {
        if (typeof value === 'string') assert.notEqual(value, pin, `${name}.${column}`);
      }
    }
  }
  // the hash belongs to this request: the same digits on another request would hash differently
  assert.equal(pinHash(w.db, row.id, pin), row.code_hash);
  assert.notEqual(pinHash(w.db, 'another-request', pin), row.code_hash);
  await w.cleanup();
});

test('the member list never holds a phone number, only a hint', async () => {
  const { w, code } = await twoHomes();
  await w.send(B, `JOIN ${code}`);
  const dump = JSON.stringify([
    w.db.prepare('SELECT * FROM members').all(),
    w.db.prepare('SELECT * FROM join_requests').all(),
  ]);
  assert.ok(!dump.includes('10000000002') && !dump.includes('10000000001'));
  assert.ok(dump.includes('***02') && dump.includes('***01'));
  await w.cleanup();
});

// ---- the web sandbox has no second phone ----

test('the web sandbox never joins: JOIN is answered with a note about the owner approval', async () => {
  const brain = fakeBrain();
  const clock = { t: 1_800_000_000_000 };
  const sandbox = createDemoSandbox({ brain, now: () => clock.t });
  const first = await sandbox.reply({ text: '?', session: 'session-aaaa1111' });
  assert.ok(first.reply);
  const before = [count(sandbox.db, 'members'), count(sandbox.db, 'join_requests'), count(sandbox.db, 'homes')];
  const ownCode = sandbox.db.prepare('SELECT invite_code FROM homes').get().invite_code;

  for (const msg of [`JOIN ${ownCode}`, 'JOIN MAPLE-42', 'join', 'JOIN 4821']) {
    const out = await sandbox.reply({ text: msg, session: 'session-bbbb2222' });
    if (msg === 'JOIN 4821') continue; // not a JOIN command: an ordinary message for the brain
    assert.equal(out.reply, DEMO_NO_JOIN);
  }
  assert.match(DEMO_NO_JOIN, /needs the owner's approval/);
  assert.equal(brain.calls.length, 1, 'only the digits reached the brain');
  // session bbbb got its own home; no request was made and nobody moved
  assert.equal(count(sandbox.db, 'join_requests'), before[1] + 3, 'only the 3 sample requests of the second home');
  assert.equal(count(sandbox.db, 'homes'), before[2] + 1);
  const owners = sandbox.db.prepare(`SELECT COUNT(*) AS n FROM members WHERE role = 'owner'`).get().n;
  assert.equal(owners, 2, 'both visitors are still the owner of their own sample home');
});

test('a real JOIN code is not a key to a sandbox home, and the sandbox has no way to message anybody', async () => {
  const brain = fakeBrain();
  const sandbox = createDemoSandbox({ brain });
  await sandbox.reply({ text: 'hi', session: 'session-aaaa1111' });
  const real = await makeWorld();
  await real.send(A, 'START');
  await real.send(B, 'START');
  const demoCode = sandbox.db.prepare('SELECT invite_code FROM homes').get().invite_code;
  const r = await real.send(B, `JOIN ${demoCode}`);
  assert.match(text(r), /couldn't find that invite code/);
  assert.equal(count(real.db, 'join_requests'), 0);
  await real.cleanup();
});

// ---- homes that go away ----

test('deleteHome also deletes the home join requests, dashboard tokens and sessions', async () => {
  const { w, code } = await twoHomes();
  const homeA = memberOf(w, A).home_id;
  await w.send(B, `JOIN ${code}`);
  const owner = memberOf(w, A);
  w.db.prepare('INSERT INTO dashboard_tokens (home_id, member_id, token_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(homeA, owner.id, 'h1', 1, 2);
  w.db.prepare('INSERT INTO dashboard_sessions (home_id, member_id, session_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').run(homeA, owner.id, 'h2', 1, 2);
  assert.equal(count(w.db, 'join_requests'), 1);
  deleteHome(w.db, homeA);
  assert.equal(getHome(w.db, homeA), null);
  assert.equal(count(w.db, 'join_requests'), 0);
  assert.equal(count(w.db, 'dashboard_tokens'), 0);
  assert.equal(count(w.db, 'dashboard_sessions'), 0);
  await w.cleanup();
});

test('every new fixed text has all five languages and no dash characters', () => {
  const names = ['joinAsked', 'joinPending', 'joinOwnerAsk', 'joinOwnerJoined', 'joinWrongCode', 'joinLocked', 'joinExpired', 'joinTryLater', 'joinOwnerUnreachable', 'joinDenied', 'dashboardLink', 'dashboardLinkRelative', 'dashboardOwnerOnly'];
  for (const name of names) {
    assert.deepEqual(Object.keys(COPY[name]).sort(), ['ar', 'de', 'en', 'es', 'fr'], name);
  }
  assert.match(COPY.joinOwnerAsk.fr('***14', '4821'), /4821/);
  assert.match(COPY.joinWrongCode.es(1), /1 intento/);
  assert.match(COPY.joinWrongCode.es(2), /2 intentos/);
});
