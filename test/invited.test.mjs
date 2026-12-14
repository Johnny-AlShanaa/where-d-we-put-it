// Agent tests for invited contacts and the reply language order. Fake brain and media, no network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { getSecret } from '../src/store.js';
import { addInvite, listInvites } from '../src/core/invites.js';
import { setMemberPreferredLang } from '../src/core/homes.js';
import { makeWorld, decision, chatIdFor } from './helpers.mjs';

const OWNER = '+10000000001';
const GUEST = '+10000000002';
const THIRD = '+10000000003';

const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const memberBy = (w, sender) => w.db.prepare('SELECT * FROM members WHERE chat_id = ?').get(chatIdFor(sender));
const homeOf = (w) => w.db.prepare('SELECT * FROM homes').get();

/** A world where OWNER has a home and GUEST is invited to it in advance. */
async function invitedWorld({ contact = '+1 000 000 0002', lang = 'de', name = 'Mom' } = {}) {
  const w = await makeWorld();
  await w.send(OWNER, 'START');
  const home = homeOf(w);
  const added = addInvite(w.db, { homeId: home.id, contact, lang, name, now: w.clock.t });
  assert.equal(added.ok, true);
  return { w, home };
}

// ---- the first message of an invited contact ----

test('invited, photo only: the photo is saved, the brain answers in the invite language, the invited welcome line follows', async () => {
  const { w, home } = await invitedWorld({ lang: 'de' });
  w.brain.next = decision({
    lang: 'de',
    reply: 'Ich sehe einen Karton mit Schere und Klebepistole. Wo steht er?',
    actions: [{ type: 'need_place', items: [{ name: 'Schere' }, { name: 'Klebepistole' }] }],
  });
  const r = await w.send(GUEST, '', w.photo());
  assert.equal(w.brain.calls.length, 1, 'the brain is used');
  assert.equal(w.brain.calls[0].text, '');
  assert.ok(w.brain.calls[0].image, 'the photo is sent to the brain');
  assert.equal(w.brain.calls[0].defaultLang, 'de', 'no text, so the invite language is the default language');
  assert.equal(w.media.saved.length, 1, 'the photo is saved');
  assert.equal(w.media.saved[0].homeId, home.id, 'in the invite home');
  assert.equal(count(w.db, 'photos'), 1);
  assert.equal(r.parts.length, 1);
  assert.equal(r.parts[0].type, 'text');
  assert.ok(r.parts[0].value.startsWith('Ich sehe einen Karton mit Schere und Klebepistole. Wo steht er?\n\n'));
  assert.ok(r.parts[0].value.endsWith(`Willkommen! Du wurdest zum gemeinsamen Gedächtnis deines Zuhauses hinzugefügt. Andere aus deinem Zuhause können beitreten, indem sie mir schreiben: JOIN ${home.invite_code}`));
  assert.equal(count(w.db, 'homes'), 1, 'no new home');
  assert.equal(count(w.db, 'members'), 2);
  assert.equal(count(w.db, 'invites'), 0, 'the invite is used up');
  const guest = memberBy(w, GUEST);
  assert.equal(guest.home_id, home.id);
  assert.equal(guest.role, 'member');
  assert.equal(guest.preferred_lang, 'de');
  assert.equal(guest.display_name, 'Mom');
  assert.equal(memberBy(w, OWNER).role, 'owner');
  // the next message with a place saves the items of that photo, in the invite home
  w.brain.next = decision({ lang: 'de', reply: 'Gespeichert.', actions: [{ type: 'add_items', place: 'Keller', use_photo: true, items: [{ name: 'Schere' }] }] });
  await w.send(GUEST, 'im Keller');
  assert.equal(w.db.prepare('SELECT home_id, photo_id FROM items').get().home_id, home.id);
  assert.ok(w.db.prepare('SELECT photo_id FROM items').get().photo_id);
  await w.cleanup();
});

test('invited, photo only: the welcome line is in each invite language', async () => {
  const lines = { en: /Welcome! You've been added/, ar: /تمت إضافتك إلى ذاكرة بيتك المشتركة/, de: /Willkommen! Du wurdest/, es: /¡Listo! Te añadieron/, fr: /Bienvenue ! Te voilà/ };
  for (const [lang, pattern] of Object.entries(lines)) {
    const { w } = await invitedWorld({ lang });
    w.brain.next = decision({ lang, reply: 'REPLY' });
    const r = await w.send(GUEST, '', w.photo());
    assert.equal(w.brain.calls[0].defaultLang, lang);
    assert.match(r.parts[0].value, /^REPLY\n\n/);
    assert.match(r.parts[0].value, pattern, lang);
    await w.cleanup();
  }
});

test('invited, a photo the model cannot read yet: the photo is kept, the fixed note and the welcome line come in the invite language', async () => {
  const w = await makeWorld({ convert: true });
  await w.send(OWNER, 'START');
  addInvite(w.db, { homeId: homeOf(w).id, contact: GUEST, lang: 'es', now: w.clock.t });
  const r = await w.send(GUEST, '', w.photo());
  assert.equal(w.brain.calls.length, 0);
  assert.match(r.parts[0].value, /^Guardé tu foto, pero todavía no puedo leer este formato de foto/);
  assert.match(r.parts[0].value, /¡Listo! Te añadieron a la memoria compartida de tu hogar/);
  assert.equal(count(w.db, 'photos'), 1);
  await w.cleanup();
});

test('invited, a truly empty message (no text, no attachment) gets the full invited welcome without the brain', async () => {
  const { w, home } = await invitedWorld({ lang: 'de' });
  const r = await w.send(GUEST, '');
  assert.match(r.parts[0].value, /Hallo! Du wurdest zum gemeinsamen Gedächtnis deines Zuhauses hinzugefügt/);
  assert.match(r.parts[0].value, new RegExp(`JOIN ${home.invite_code}`));
  assert.equal(w.brain.calls.length, 0);
  assert.equal(count(w.db, 'photos'), 0);
  assert.equal(count(w.db, 'homes'), 1, 'no new home');
  assert.equal(count(w.db, 'invites'), 0, 'the invite is used up');
  const guest = memberBy(w, GUEST);
  assert.equal(guest.preferred_lang, 'de');
  assert.equal(guest.home_id, home.id);
  await w.cleanup();
});

test('invited: START, HELP, ? , an empty message and a wave all get the invited welcome in the invite language', async () => {
  for (const first of ['START', 'HELP', '?', '', '👋', 'hey', 'ciao']) {
    const { w } = await invitedWorld({ lang: 'es' });
    const r = await w.send(GUEST, first);
    assert.match(r.parts[0].value, /Te añadieron a la memoria compartida de tu hogar/, `first message "${first}"`);
    assert.equal(w.brain.calls.length, 0, `"${first}" does not use the brain`);
    assert.equal(count(w.db, 'homes'), 1);
    await w.cleanup();
  }
});

test('invited, a greeting in a language is a signal: the invited welcome comes in the language of the greeting', async () => {
  const expected = {
    hi: /You've been added to your home's shared memory/,
    Hello: /You've been added to your home's shared memory/,
    Hallo: /Du wurdest zum gemeinsamen Gedächtnis/,
    'Guten Morgen': /Du wurdest zum gemeinsamen Gedächtnis/,
    Hilfe: /Du wurdest zum gemeinsamen Gedächtnis/,
    hola: /Te añadieron a la memoria compartida/,
    'buenas tardes': /Te añadieron a la memoria compartida/,
    Ayuda: /Te añadieron a la memoria compartida/,
    bonjour: /Te voilà dans la mémoire partagée/,
    Salut: /Te voilà dans la mémoire partagée/,
    Aide: /Te voilà dans la mémoire partagée/,
    مرحبا: /تمت إضافتك إلى ذاكرة بيتك المشتركة/,
  };
  for (const [first, pattern] of Object.entries(expected)) {
    const { w } = await invitedWorld({ lang: first === 'hi' || first === 'Hello' ? 'de' : 'ar' }); // the invite language differs from the greeting
    const r = await w.send(GUEST, first);
    assert.match(r.parts[0].value, pattern, first);
    assert.equal(w.brain.calls.length, 0);
    await w.cleanup();
  }
});

test('invited, every language has its invited welcome', async () => {
  const expected = { en: /You've been added to your home's shared memory/, ar: /تمت إضافتك إلى ذاكرة بيتك المشتركة/, de: /Du wurdest zum gemeinsamen/, es: /Te añadieron a la memoria/, fr: /Te voilà dans la mémoire partagée/ };
  for (const [lang, pattern] of Object.entries(expected)) {
    const { w, home } = await invitedWorld({ lang });
    const r = await w.send(GUEST, 'START');
    assert.match(r.parts[0].value, pattern, lang);
    assert.ok(r.parts[0].value.includes(`JOIN ${home.invite_code}`), `${lang} shows the join code`);
    await w.cleanup();
  }
});

test('invited, a greeting in another language: the message language wins over the invite language', async () => {
  const { w } = await invitedWorld({ lang: 'de' });
  const r = await w.send(GUEST, 'مرحبا');
  assert.match(r.parts[0].value, /تمت إضافتك إلى ذاكرة بيتك المشتركة/);
  await w.cleanup();
});

test('invited, Arabic text from a German-invited person: the brain answers, the welcome line is Arabic', async () => {
  const { w, home } = await invitedWorld({ lang: 'de' });
  w.brain.next = decision({ lang: 'ar', reply: 'ما عندي شيء محفوظ للمفاتيح.' });
  const r = await w.send(GUEST, 'وين المفاتيح؟');
  assert.equal(w.brain.calls.length, 1);
  assert.ok(r.parts[0].value.startsWith('ما عندي شيء محفوظ للمفاتيح.\n\n'));
  assert.match(r.parts[0].value, /تمت إضافتك إلى ذاكرة بيتك المشتركة/);
  assert.ok(r.parts[0].value.includes(`JOIN ${home.invite_code}`));
  assert.equal(count(w.db, 'homes'), 1);
  assert.equal(w.brain.calls[0].defaultLang, 'de', 'the brain is told the default language');
  assert.equal(memberBy(w, GUEST).lang, 'ar', 'the last detected language is saved from the answer');
  assert.equal(memberBy(w, GUEST).preferred_lang, 'de');
  await w.cleanup();
});

test('invited, a German question from an Arabic-invited person: German fixed copies', async () => {
  const { w } = await invitedWorld({ lang: 'ar' });
  w.brain.next = new Error('model down'); // the fixed "try again" reply is the one we look at
  const r = await w.send(GUEST, 'Wo ist die Schere?');
  assert.match(r.parts[0].value, /^Entschuldige, das konnte ich gerade nicht verarbeiten/);
  assert.match(r.parts[0].value, /Willkommen! Du wurdest zum gemeinsamen Gedächtnis/, 'the one-line welcome is German too');
  await w.cleanup();
});

test('invited, a statement with no language signal: the brain gets the invite language and the welcome line uses it', async () => {
  const { w } = await invitedWorld({ lang: 'fr' });
  w.brain.next = decision({ lang: 'fr', reply: 'Noté : les ciseaux sont dans le tiroir.' });
  const r = await w.send(GUEST, 'scissors, kitchen drawer');
  assert.equal(w.brain.calls[0].defaultLang, 'fr');
  assert.match(r.parts[0].value, /^Noté : les ciseaux sont dans le tiroir\.\n\nBienvenue ! Te voilà dans la mémoire partagée de ta maison/);
  await w.cleanup();
});

test('invited, text with a photo: saved through the brain and the one-line welcome is added', async () => {
  const { w, home } = await invitedWorld({ lang: 'es' });
  w.brain.next = decision({ lang: 'es', reply: 'Guardado.' });
  const r = await w.send(GUEST, 'caja de Navidad', w.photo());
  assert.equal(w.media.saved.length, 1);
  assert.equal(w.media.saved[0].homeId, home.id, 'the photo is stored in the invite home');
  assert.ok(w.brain.calls[0].image);
  assert.match(r.parts[0].value, /^Guardado\.\n\n¡Listo! Te añadieron a la memoria compartida de tu hogar/);
  await w.cleanup();
});

test('invited, what they save lands in the home of the invite, and the owner finds it', async () => {
  const { w, home } = await invitedWorld({ lang: 'en', name: 'Sara' });
  w.brain.next = decision({
    reply: 'Saved.',
    actions: [{ type: 'add_items', place: 'garage', use_photo: false, items: [{ name: 'drill' }] }],
  });
  await w.send(GUEST, 'the drill is in the garage');
  const item = w.db.prepare('SELECT * FROM items').get();
  assert.equal(item.home_id, home.id);
  assert.equal(item.added_by, memberBy(w, GUEST).id);
  w.brain.next = decision({ reply: 'In the garage.' });
  await w.send(OWNER, 'where is the drill?');
  assert.equal(w.brain.calls.at(-1).catalog[0].added_by_name, 'Sara', 'the invite name shows as the person who saved it');
  await w.cleanup();
});

test('the welcome only comes once: the second message is a normal one', async () => {
  const { w } = await invitedWorld({ lang: 'de' });
  await w.send(GUEST, 'START');
  w.brain.next = decision({ reply: 'Nothing saved yet.' });
  const r = await w.send(GUEST, 'where are the keys?');
  assert.equal(r.parts[0].value, 'Nothing saved yet.');
  await w.cleanup();
});

test('invited, JOIN with their own home code gets the invited welcome; another code asks that owner and moves them once approved', async () => {
  const { w, home } = await invitedWorld({ lang: 'de' });
  const r = await w.send(GUEST, `join ${home.invite_code.toLowerCase()}`);
  assert.match(r.parts[0].value, /Du wurdest zum gemeinsamen Gedächtnis/);
  assert.equal(count(w.db, 'members'), 2);

  const other = await invitedWorld({ lang: 'de' });
  await other.w.send(THIRD, 'START');
  const code = other.w.db.prepare("SELECT invite_code FROM homes WHERE id != ?").get(other.home.id).invite_code;
  const asked = await other.w.send(GUEST, `JOIN ${code}`);
  assert.match(asked.parts[0].value, /^Ich habe die Person gefragt/, 'an explicit JOIN of another home asks that home\'s owner, in the invite language');
  assert.equal(memberBy(other.w, GUEST).home_id, other.home.id, 'nobody moves before the owner approves');
  const pin = /\b(\d{4})\b/.exec(asked.notify[0].parts[0].value)[1];
  const moved = await other.w.send(GUEST, pin);
  assert.match(moved.parts[0].value, /^Du bist dabei!/);
  assert.equal(memberBy(other.w, GUEST).home_id, other.w.db.prepare('SELECT id FROM homes WHERE invite_code = ?').get(code).id);
  await w.cleanup();
  await other.w.cleanup();
});

test('invited by e-mail: the case of the address does not matter, and phone formatting does not either', async () => {
  const { w, home } = await invitedWorld({ contact: 'Mom@Example.COM', lang: 'fr' });
  const r = await w.send('mom@example.com', 'START');
  assert.match(r.parts[0].value, /Te voilà dans la mémoire partagée/);
  assert.equal(count(w.db, 'homes'), 1);
  assert.equal(w.db.prepare("SELECT home_id FROM members WHERE role = 'member'").get().home_id, home.id);
  await w.cleanup();

  const { w: w2 } = await invitedWorld({ contact: 'Dad@Example.com', lang: 'es' });
  const r2 = await w2.send('DAD@example.COM', 'START'); // the handle itself has capital letters
  assert.match(r2.parts[0].value, /Te añadieron/);
  assert.equal(count(w2.db, 'homes'), 1);
  await w2.cleanup();

  const { w: w3 } = await invitedWorld({ contact: '+1 (000) 000-0002', lang: 'de' });
  assert.match((await w3.send(GUEST, 'START')).parts[0].value, /Du wurdest/);
  await w3.cleanup();
});

test('an invite whose home was deleted is ignored: the contact gets a normal new home', async () => {
  const { w, home } = await invitedWorld({ lang: 'de' });
  w.db.prepare('DELETE FROM homes WHERE id = ?').run(home.id); // bypasses deleteHome on purpose
  const r = await w.send(GUEST, 'START');
  assert.match(r.parts[0].value, /shared memory/);
  assert.equal(memberBy(w, GUEST).role, 'owner');
  assert.equal(count(w.db, 'invites'), 0);
  await w.cleanup();
});

test('a sender with no invite still gets a new home as before', async () => {
  const { w } = await invitedWorld({ lang: 'de' });
  const r = await w.send(THIRD, 'START');
  assert.match(r.parts[0].value, /Hi! I'm your home's shared memory/);
  assert.equal(memberBy(w, THIRD).role, 'owner');
  assert.equal(count(w.db, 'homes'), 2);
  assert.equal(listInvites(w.db, homeOf(w).id).length, 1, 'the other invite is still open');
  await w.cleanup();
});

test('a person who is already a member cannot be invited, and stays where they are', async () => {
  const w = await makeWorld();
  await w.send(OWNER, 'START');
  await w.send(GUEST, 'START');
  const guestHome = memberBy(w, GUEST).home_id;
  const ownerHome = memberBy(w, OWNER).home_id;
  const result = addInvite(w.db, { homeId: ownerHome, contact: GUEST, lang: 'de', now: w.clock.t });
  assert.deepEqual(result, { ok: false, reason: 'already_member' });
  assert.equal(memberBy(w, GUEST).home_id, guestHome);
  await w.cleanup();
});

// ---- hashes ----

test('members are hashed from the E.164 sender exactly as before, and an invite uses the same hash', async () => {
  const { w } = await invitedWorld({ lang: 'de' });
  await w.send(GUEST, 'START');
  const salt = process.env.TURNS_SALT || getSecret(w.db, 'sender_salt');
  const expected = (s) => crypto.createHmac('sha256', salt).update(s).digest('hex');
  assert.equal(memberBy(w, OWNER).sender_hash, expected(OWNER), 'a member that started a home');
  assert.equal(memberBy(w, GUEST).sender_hash, expected(GUEST), 'an invited member');
  await w.cleanup();
});

test('an e-mail member stored under the raw hash (capital letters) is still found', async () => {
  const w = await makeWorld();
  const salt = process.env.TURNS_SALT || getSecret(w.db, 'sender_salt');
  const rawHash = crypto.createHmac('sha256', salt).update('Old.Member@Example.com').digest('hex');
  w.db.prepare("INSERT INTO homes (id, name, invite_code, created_at) VALUES ('h1', NULL, 'MAPLE-42', 1)").run();
  w.db
    .prepare("INSERT INTO members (id, home_id, sender_hash, chat_id, role, lang, joined_at) VALUES ('m1', 'h1', ?, 'c1', 'owner', 'en', 1)")
    .run(rawHash);
  w.brain.next = decision({ reply: 'Welcome back.' });
  const r = await w.send('Old.Member@Example.com', 'where are the keys?');
  assert.equal(r.parts[0].value, 'Welcome back.', 'no new home, no welcome line');
  assert.equal(count(w.db, 'homes'), 1);
  assert.equal(count(w.db, 'members'), 1);
  await w.cleanup();
});

test('a custom hash function gets the normalized contact', async () => {
  const w = await makeWorld();
  const seen = [];
  w.deps.hash = (s) => {
    seen.push(s);
    return `h:${s}`;
  };
  await w.send('Someone@Example.com', 'START');
  await w.send('demo:abc12345', 'START');
  assert.deepEqual(seen.slice(0, 1), ['someone@example.com']);
  assert.ok(seen.includes('demo:abc12345'), 'a handle that is not a contact is hashed as it is');
  await w.cleanup();
});

// ---- language order for a known member ----

test('language order: message, then preferred language, then last detected, then English', async () => {
  const w = await makeWorld();
  await w.send(OWNER, 'START');
  const id = memberBy(w, OWNER).id;
  const set = (preferred, lang) => {
    setMemberPreferredLang(w.db, id, preferred);
    w.db.prepare('UPDATE members SET lang = ? WHERE id = ?').run(lang, id);
  };
  const help = async (text) => (await w.send(OWNER, text)).parts[0].value;

  set('fr', 'de');
  assert.match(await help('?'), /^Voici comment je fonctionne/, 'b. preferred beats last detected');
  assert.match(await help('HELP'), /^Voici comment je fonctionne/, 'a command has no signal');
  assert.match(await help('Hilfe'), /^So funktioniere ich/, 'a. hilfe is German: the message language beats preferred');
  assert.match(await help('Ayuda'), /^Así funciono/);
  assert.match(await help('aide'), /^Voici comment je fonctionne/);
  set('fr', 'de');
  assert.match(await help('help'), /^Voici/, 'help is the English command word: no signal');

  w.brain.next = new Error('down');
  assert.match(await help('Where is the drill?'), /^Sorry, I couldn't process that/, 'a. the message language beats preferred');
  assert.match(await help('Wo ist die Schere?'), /^Entschuldige/);
  assert.match(await help('¿Dónde está la llave?'), /^Lo siento/);
  assert.match(await help('Où est la clé ?'), /^Désolé/);
  assert.match(await help('وين المفاتيح؟'), /^عذراً/);
  assert.match(await help('scissors'), /^Désolé/, 'Latin text nobody can place is no signal: preferred');

  set(null, 'de');
  assert.match(await help('?'), /^So funktioniere ich/, 'c. no preferred: last detected');
  set(null, 'de-DE');
  assert.match(await help('?'), /^So funktioniere ich/, 'a regional code counts as its language');
  set(null, 'pt');
  assert.match(await help('?'), /^Here's how I work/, 'a language without a copy falls back to English');
  set(null, null);
  assert.match(await help('?'), /^Here's how I work/, 'd. English');
  assert.match(await help('👋'), /^Sorry, I couldn't process/, 'emoji only: no signal, English');
  await w.cleanup();
});

test('the brain answer saves the last detected language, but the preferred language still comes first', async () => {
  const w = await makeWorld();
  await w.send(OWNER, 'START');
  const id = memberBy(w, OWNER).id;
  setMemberPreferredLang(w.db, id, 'es');
  w.brain.next = decision({ lang: 'en', reply: 'Hi.' });
  await w.send(OWNER, 'where is the drill?');
  assert.equal(memberBy(w, OWNER).lang, 'en');
  assert.equal(memberBy(w, OWNER).preferred_lang, 'es');
  const r = await w.send(OWNER, '?');
  assert.match(r.parts[0].value, /^Así funciono/);
  await w.cleanup();
});

test('forget everything: the question and the yes use the language order', async () => {
  const w = await makeWorld();
  await w.send(OWNER, 'START');
  const id = memberBy(w, OWNER).id;
  setMemberPreferredLang(w.db, id, 'de');
  w.brain.next = decision({ reply: 'ok', actions: [{ type: 'forget_all_request' }] });
  const ask = await w.send(OWNER, '1234');
  assert.match(ask.parts[0].value, /^Damit wird alles im Gedächtnis deines Zuhauses endgültig gelöscht/);
  const done = await w.send(OWNER, 'YES');
  assert.match(done.parts[0].value, /^Erledigt\. Das Gedächtnis/);
  await w.cleanup();
});

test('every message gets the default language in the brain input', async () => {
  const w = await makeWorld();
  w.brain.next = decision({ reply: 'ok' });
  await w.send(OWNER, 'where are the keys?'); // a new sender with no preferred language
  assert.equal(w.brain.calls[0].defaultLang, 'en');
  const id = memberBy(w, OWNER).id;
  setMemberPreferredLang(w.db, id, 'ar');
  await w.send(OWNER, 'where are the keys?');
  assert.equal(w.brain.calls[1].defaultLang, 'ar', 'the default is the preferred language, even when the message is English');
  setMemberPreferredLang(w.db, id, null);
  w.db.prepare('UPDATE members SET lang = ? WHERE id = ?').run('fr', id);
  await w.send(OWNER, 'where are the keys?');
  assert.equal(w.brain.calls[2].defaultLang, 'fr', 'else the last detected language');
  w.db.prepare('UPDATE members SET lang = NULL WHERE id = ?').run(id);
  await w.send(OWNER, 'where are the keys?');
  assert.equal(w.brain.calls[3].defaultLang, 'en', 'else English');
  await w.cleanup();
});

test('a new sender writing German gets the German welcome line after the answer', async () => {
  const w = await makeWorld();
  w.brain.next = decision({ lang: 'de', reply: 'Dazu habe ich nichts gespeichert.' });
  const r = await w.send(OWNER, 'Wo ist die Schere?');
  assert.match(r.parts[0].value, /^Dazu habe ich nichts gespeichert\.\n\nWillkommen! Ich habe das gemeinsame Gedächtnis deines Zuhauses angelegt/);
  assert.equal(memberBy(w, OWNER).lang, 'de');
  await w.cleanup();
});
