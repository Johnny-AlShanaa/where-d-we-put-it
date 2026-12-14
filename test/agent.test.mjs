import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { catalog, getPending, getItem, places, countItems } from '../src/core/items.js';
import { makeWorld, textThenMedia, decision, chatIdFor } from './helpers.mjs';

const A = '+10000000001';
const B = '+10000000002';
const C = '+10000000003';

const countRows = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
const exists = (p) => access(p).then(() => true, () => false);
// the default hasher is internal: find the member through the only link we have, the chat id
const memberByChat = (w, sender) => w.db.prepare('SELECT * FROM members WHERE chat_id = ?').get(chatIdFor(sender));

const addAction = (place, names, extra = {}) => ({
  type: 'add_items',
  place,
  use_photo: false,
  items: names.map((name) => ({ name })),
  ...extra,
});

// ---- welcome, join, help ----

test('unknown sender: new home, welcome with the invite code, no links, no media', async () => {
  const w = await makeWorld();
  const r = await w.send(A, 'START');
  assert.equal(r.parts.length, 1);
  assert.equal(r.parts[0].type, 'text');
  const code = /JOIN ([A-Z]+-\d\d)/.exec(r.parts[0].value)?.[1];
  assert.ok(code, 'welcome carries the invite code');
  assert.doesNotMatch(r.parts[0].value, /https?:|www\./i);
  assert.equal(w.brain.calls.length, 0, 'the first reply never uses the brain');
  assert.equal(countRows(w.db, 'homes'), 1);
  const member = memberByChat(w, A);
  assert.equal(member.role, 'owner');
  assert.equal(w.db.prepare('SELECT invite_code FROM homes').get().invite_code, code);
  assert.ok(!JSON.stringify(member).includes('0000000001'), 'no raw phone number is stored');
  await w.cleanup();
});

test('unknown sender writing Arabic gets the Arabic welcome', async () => {
  const w = await makeWorld();
  const r = await w.send(A, 'مرحبا');
  assert.match(r.parts[0].value, /ذاكرة البيت/);
  assert.match(r.parts[0].value, /JOIN [A-Z]+-\d\d/);
  await w.cleanup();
});

test('the first message can be a photo: welcome asks to send it again, nothing is saved', async () => {
  const w = await makeWorld();
  const r = await w.send(A, '', w.photo());
  assert.equal(r.parts.length, 1);
  assert.match(r.parts[0].value, /send it again/);
  assert.equal(w.media.saved.length, 0);
  await w.cleanup();
});

test('JOIN with the code (any case) puts the second person in the same home and drops their empty home', async () => {
  const w = await makeWorld();
  const welcome = await w.send(A, 'hi');
  const code = /JOIN ([A-Z]+-\d\d)/.exec(welcome.parts[0].value)[1];
  await w.send(B, 'hello'); // B gets a home of their own first
  assert.equal(countRows(w.db, 'homes'), 2);

  const r = await w.send(B, `join ${code.toLowerCase()}`);
  assert.match(r.parts[0].value, /You're in/);
  assert.equal(countRows(w.db, 'homes'), 1);
  assert.equal(memberByChat(w, B).home_id, memberByChat(w, A).home_id);
  assert.equal(memberByChat(w, B).role, 'member');
  assert.equal(w.brain.calls.length, 0);
  await w.cleanup();
});

test('an unknown sender whose first message is JOIN <code> goes straight into that home', async () => {
  const w = await makeWorld();
  const welcome = await w.send(A, 'hi');
  const code = /JOIN ([A-Z]+-\d\d)/.exec(welcome.parts[0].value)[1];
  const r = await w.send(C, `JOIN ${code}`);
  assert.match(r.parts[0].value, /You're in/);
  assert.equal(countRows(w.db, 'homes'), 1);
  assert.equal(countRows(w.db, 'members'), 2);
  await w.cleanup();
});

test('wrong JOIN code: friendly error, nothing changes (existing member and unknown sender)', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  const before = memberByChat(w, A).home_id;
  const r = await w.send(A, 'JOIN NOPE-99');
  assert.match(r.parts[0].value, /couldn't find that invite code/);
  assert.equal(memberByChat(w, A).home_id, before);

  const fresh = await w.send(B, 'join nothing-11');
  assert.match(fresh.parts[0].value, /couldn't find that invite code/);
  assert.match(fresh.parts[0].value, /started a new home/);
  assert.match(fresh.parts[0].value, /JOIN [A-Z]+-\d\d/);
  assert.equal(countRows(w.db, 'homes'), 2);
  assert.equal(w.brain.calls.length, 0);
  await w.cleanup();
});

test('a sentence that starts with join is not a command', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.brain.next = decision({ reply: 'Sure.' });
  const r = await w.send(A, 'join the party in the garden');
  assert.equal(r.parts[0].value, 'Sure.');
  assert.equal(w.brain.calls.length, 1);
  await w.cleanup();
});

test('HELP is answered without the brain and shows the invite code', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  const code = w.db.prepare('SELECT invite_code FROM homes').get().invite_code;
  const r = await w.send(A, 'help');
  assert.match(r.parts[0].value, new RegExp(`JOIN ${code}`));
  const ar = await w.send(A, 'مساعدة');
  assert.match(ar.parts[0].value, /هكذا أعمل/);
  assert.equal(w.brain.calls.length, 0);
  await w.cleanup();
});

// ---- saving ----

test('save by text: add_items is stored and the next brain call sees it in the exact input shape', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.brain.next = decision({
    reply: 'Saved: scissors in the kitchen drawer.',
    actions: [
      {
        type: 'add_items',
        place: 'kitchen drawer',
        use_photo: false,
        items: [{ name: 'scissors', description: 'orange handle', tags: ['tools'], seasonal: null }],
      },
    ],
  });
  const r = await w.send(A, 'the scissors are in the kitchen drawer');
  assert.equal(r.parts.length, 1);
  assert.equal(r.parts[0].value, 'Saved: scissors in the kitchen drawer.');

  const home = memberByChat(w, A).home_id;
  const cat = catalog(w.db, home);
  assert.equal(cat.length, 1);
  assert.equal(cat[0].place, 'kitchen drawer');
  assert.deepEqual(places(w.db, home), ['kitchen drawer']);

  const first = w.brain.calls[0];
  assert.equal(first.text, 'the scissors are in the kitchen drawer');
  assert.deepEqual(first.catalog, []);
  assert.deepEqual(first.places, []);
  assert.equal('image' in first, false);
  assert.equal('pending' in first, false);

  w.brain.next = decision({ reply: 'In the kitchen drawer.' });
  await w.send(A, 'where are the scissors?');
  const second = w.brain.calls[1];
  assert.equal(second.catalog.length, 1);
  assert.equal(second.catalog[0].name, 'scissors');
  assert.deepEqual(second.places, ['kitchen drawer']);
  assert.match(second.lastAction.summary, /Saved scissors in kitchen drawer/);
  await w.cleanup();
});

test('photo save with use_photo: stored, read for the model, attached to every item of the box', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.brain.next = decision({
    reply: 'Saved the cables and the charger in the blue box.',
    actions: [addAction('blue box, hall closet', ['cables', 'charger'], { use_photo: true })],
  });
  const r = await w.send(A, 'in the blue box', w.photo());
  assert.equal(r.parts.length, 1, 'no photo goes back unless show_photos asks for it');

  assert.equal(w.media.saved.length, 1);
  const homeId = memberByChat(w, A).home_id;
  assert.equal(w.media.saved[0].homeId, homeId);
  assert.equal(w.media.saved[0].dataDir, w.dataDir);
  assert.equal(w.media.saved[0].hasDb, true);

  const call = w.brain.calls[0];
  assert.equal(call.image.mime, 'image/jpeg');
  assert.ok(Buffer.isBuffer(call.image.data));

  const photoRow = w.db.prepare('SELECT * FROM photos').get();
  assert.equal(photoRow.home_id, homeId);
  const items = w.db.prepare('SELECT photo_id FROM items').all();
  assert.equal(items.length, 2);
  assert.ok(items.every((i) => i.photo_id === photoRow.id));
  await w.cleanup();
});

test('use_photo false: the photo is kept in the photos table but not attached', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.brain.next = decision({ actions: [addAction('shed', ['spade'])] });
  await w.send(A, 'spade in the shed', w.photo());
  assert.equal(countRows(w.db, 'photos'), 1);
  assert.equal(w.db.prepare('SELECT photo_id FROM items').get().photo_id, null);
  await w.cleanup();
});

test('need_place then follow-up: the photo waits with the pending items and is attached on the next text', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.brain.next = decision({
    reply: 'Where did you put it?',
    actions: [{ type: 'need_place', items: [{ name: 'passport' }] }],
  });
  const first = await w.send(A, '', w.photo());
  assert.equal(first.parts[0].value, 'Where did you put it?');
  assert.equal(countRows(w.db, 'items'), 0);
  const member = memberByChat(w, A);
  const pending = getPending(w.db, member.id, w.clock.t);
  assert.equal(pending.kind, 'need_place');
  assert.deepEqual(pending.payload.items, [{ name: 'passport' }]);
  const photoId = w.db.prepare('SELECT id FROM photos').get().id;
  assert.equal(pending.payload.photoId, photoId);

  w.brain.next = decision({
    reply: 'Saved the passport in the bedroom safe.',
    actions: [addAction('bedroom safe', ['passport'], { use_photo: true })],
  });
  w.clock.t += 60_000;
  const second = await w.send(A, 'in the bedroom safe');
  assert.equal(second.parts[0].value, 'Saved the passport in the bedroom safe.');
  assert.equal(w.brain.calls[1].pending.kind, 'need_place');
  assert.deepEqual(w.brain.calls[1].pending.payload.items, [{ name: 'passport' }]);
  assert.equal('image' in w.brain.calls[1], false, 'the photo is sent to the model only once');
  assert.equal(getPending(w.db, member.id, w.clock.t), null, 'pending cleared after the add');
  assert.equal(w.db.prepare('SELECT photo_id FROM items').get().photo_id, photoId);
  await w.cleanup();
});

test('pending need_place expires after 30 minutes', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.brain.next = decision({ reply: 'Where?', actions: [{ type: 'need_place', items: [{ name: 'key' }] }] });
  await w.send(A, 'a key');
  w.brain.next = decision({ reply: 'OK' });
  w.clock.t += 31 * 60_000;
  await w.send(A, 'in the hall');
  assert.equal('pending' in w.brain.calls[1], false);
  await w.cleanup();
});

// ---- asking ----

test('ask with show_photos: one text part first, then the photos (distinct, max 3, only items with a photo)', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.brain.next = decision({ actions: [addAction('attic box', ['star', 'tree skirt'], { use_photo: true })] });
  await w.send(A, 'christmas things', w.photo());
  for (const [i, place] of ['garage', 'cellar', 'shed'].entries()) {
    w.brain.next = decision({ actions: [addAction(place, [`lights ${i}`], { use_photo: true })] });
    await w.send(A, `lights ${i}`, w.photo());
  }
  w.brain.next = decision({ actions: [addAction('drawer', ['batteries'])] });
  await w.send(A, 'batteries in the drawer');

  const cat = catalog(w.db, memberByChat(w, A).home_id);
  const id = (name) => cat.find((c) => c.name === name).id;
  w.brain.next = decision({
    reply: 'Your Christmas things are in the attic box, the garage, the cellar and the shed.',
    show_photos: [id('star'), id('tree skirt'), id('batteries'), id('lights 0'), id('lights 1'), id('lights 2')],
  });
  const r = await w.send(A, 'where is all the christmas stuff?');
  assert.ok(textThenMedia(r));
  assert.equal(r.parts.length, 4, 'one text and three photos');
  assert.equal(r.parts[0].type, 'text');
  const photoIds = w.db.prepare('SELECT photo_id FROM items WHERE name IN (?, ?, ?) ORDER BY name').all('star', 'lights 0', 'lights 1');
  assert.deepEqual(
    r.parts.slice(1).map((p) => p.attachment_id).sort(),
    photoIds.map((p) => `att_${p.photo_id}`).sort(),
  );
  await w.cleanup();
});

test('if a photo cannot be prepared the text is still sent', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.brain.next = decision({ actions: [addAction('shed', ['spade'], { use_photo: true })] });
  await w.send(A, 'spade', w.photo());
  const id = catalog(w.db, memberByChat(w, A).home_id)[0].id;
  w.media.failOutbound = true;
  w.brain.next = decision({ reply: 'In the shed.', show_photos: [id] });
  const r = await w.send(A, 'where is the spade?');
  assert.equal(r.parts.length, 1);
  assert.equal(r.parts[0].value, 'In the shed.');
  await w.cleanup();
});

test('a question about someone else\'s home never shows their photos (show_photos ids are scoped)', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  await w.send(B, 'hi');
  w.brain.next = decision({ actions: [addAction('attic', ['secret'], { use_photo: true })] });
  await w.send(B, 'secret in the attic', w.photo());
  const secretId = catalog(w.db, memberByChat(w, B).home_id)[0].id;
  w.brain.next = decision({ reply: 'Here.', show_photos: [secretId] });
  const r = await w.send(A, 'show me');
  assert.equal(r.parts.length, 1);
  await w.cleanup();
});

// ---- changing ----

test('move, rename, delete and undo', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  const home = memberByChat(w, A).home_id;
  w.brain.next = decision({ actions: [addAction('shed', ['spade'])] });
  await w.send(A, 'spade in the shed');
  const id = catalog(w.db, home)[0].id;

  w.brain.next = decision({ reply: 'Moved.', actions: [{ type: 'move_item', item_id: id, new_place: 'garage' }] });
  const moved = await w.send(A, 'the spade is in the garage now');
  assert.equal(moved.parts[0].value, 'Moved.');
  assert.equal(getItem(w.db, home, id).place, 'garage');

  w.brain.next = decision({ reply: 'Renamed.', actions: [{ type: 'rename_item', item_id: id, new_name: 'garden spade' }] });
  await w.send(A, 'call it garden spade');
  assert.equal(getItem(w.db, home, id).name, 'garden spade');

  w.brain.next = decision({ reply: 'Undone.', actions: [{ type: 'undo' }] });
  const undone = await w.send(A, 'undo');
  assert.equal(undone.parts[0].value, 'Undone.');
  assert.equal(getItem(w.db, home, id).name, 'spade');
  assert.equal(w.brain.calls.at(-1).lastAction.summary, 'Renamed spade to garden spade');
  assert.equal(getItem(w.db, home, id).place, 'garage', 'only the last action was undone');

  // a second undo has nothing to revert: the agent says so instead of repeating the brain's claim
  const again = await w.send(A, 'undo');
  assert.match(again.parts[0].value, /nothing to undo/i);

  w.brain.next = decision({ reply: 'Deleted.', actions: [{ type: 'delete_item', item_id: id }] });
  await w.send(A, 'throw away the spade');
  assert.equal(getItem(w.db, home, id), null);
  w.brain.next = decision({ reply: 'Restored.', actions: [{ type: 'undo' }] });
  await w.send(A, 'undo');
  assert.equal(getItem(w.db, home, id).name, 'spade');
  await w.cleanup();
});

test('several actions in one message are one undo step, and run in order', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  const home = memberByChat(w, A).home_id;
  w.brain.next = decision({ actions: [addAction('shed', ['spade', 'rake'])] });
  await w.send(A, 'spade and rake in the shed');
  const [spade, rake] = ['spade', 'rake'].map((n) => catalog(w.db, home).find((c) => c.name === n).id);
  w.brain.next = decision({
    reply: 'Moved both.',
    actions: [
      { type: 'move_item', item_id: spade, new_place: 'garage' },
      { type: 'move_item', item_id: rake, new_place: 'cellar' },
    ],
  });
  await w.send(A, 'spade to the garage and rake to the cellar');
  w.brain.next = decision({ actions: [{ type: 'undo' }] });
  await w.send(A, 'undo');
  assert.equal(getItem(w.db, home, spade).place, 'shed');
  assert.equal(getItem(w.db, home, rake).place, 'shed');
  await w.cleanup();
});

test('items of another home cannot be moved, renamed or deleted; an unknown id gets the not-found reply', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  await w.send(B, 'hi');
  w.brain.next = decision({ actions: [addAction('attic', ['trunk'])] });
  await w.send(B, 'trunk in the attic');
  const homeB = memberByChat(w, B).home_id;
  const trunk = catalog(w.db, homeB)[0].id;

  w.brain.next = decision({
    reply: 'Moved the trunk.',
    actions: [
      { type: 'move_item', item_id: trunk, new_place: 'garage' },
      { type: 'rename_item', item_id: trunk, new_name: 'hacked' },
      { type: 'delete_item', item_id: trunk },
      { type: 'move_item', item_id: 'does-not-exist', new_place: 'x' },
    ],
  });
  const r = await w.send(A, 'move the trunk to the garage');
  assert.match(r.parts[0].value, /couldn't find that item/);
  const item = getItem(w.db, homeB, trunk);
  assert.equal(item.place, 'attic');
  assert.equal(item.name, 'trunk');
  await w.cleanup();
});

test('a shared home: B sees what A saved, and the catalog names who added it', async () => {
  const w = await makeWorld();
  const welcome = await w.send(A, 'hi');
  const code = /JOIN ([A-Z]+-\d\d)/.exec(welcome.parts[0].value)[1];
  await w.send(B, `join ${code}`);
  w.brain.next = decision({ actions: [addAction('hall', ['umbrella'])] });
  await w.send(A, 'umbrella in the hall');
  w.brain.next = decision({ reply: 'In the hall.' });
  await w.send(B, 'where is the umbrella?');
  const seen = w.brain.calls.at(-1);
  assert.equal(seen.catalog.length, 1);
  assert.equal(seen.catalog[0].added_by_name, 'Member 1');
  await w.cleanup();
});

// ---- forget everything ----

test('forget_all_request asks YES/NO; YES wipes items, photo rows and files', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.brain.next = decision({ actions: [addAction('shed', ['spade'], { use_photo: true })] });
  await w.send(A, 'spade in the shed', w.photo());
  const file = w.media.saved[0].file;
  assert.equal(await exists(file), true);

  w.brain.next = decision({ reply: 'Sure!', actions: [{ type: 'forget_all_request' }] });
  const ask = await w.send(A, 'forget everything');
  assert.match(ask.parts[0].value, /Reply YES to confirm or NO to cancel/);
  assert.match(ask.parts[0].value, /1 item/);
  const member = memberByChat(w, A);
  assert.equal(getPending(w.db, member.id, w.clock.t).kind, 'confirm_forget');
  const callsBefore = w.brain.calls.length;

  const yes = await w.send(A, 'YES');
  assert.match(yes.parts[0].value, /memory is now empty/);
  assert.equal(w.brain.calls.length, callsBefore, 'YES is handled without the brain');
  assert.equal(countRows(w.db, 'items'), 0);
  assert.equal(countRows(w.db, 'photos'), 0);
  assert.equal(countRows(w.db, 'item_history'), 0);
  assert.equal(await exists(file), false, 'the photo file is deleted');
  assert.ok(memberByChat(w, A), 'the member and the home stay');
  await w.cleanup();
});

test('forget_all: NO keeps everything, any other message cancels, YES without a question goes to the brain', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  const home = memberByChat(w, A).home_id;
  w.brain.next = decision({ actions: [addAction('shed', ['spade'])] });
  await w.send(A, 'spade in the shed');

  w.brain.next = decision({ actions: [{ type: 'forget_all_request' }] });
  await w.send(A, 'forget everything');
  const no = await w.send(A, 'no');
  assert.match(no.parts[0].value, /kept everything/);
  assert.equal(countItems(w.db, home), 1);

  await w.send(A, 'forget everything');
  w.brain.next = decision({ reply: 'In the shed.' });
  const other = await w.send(A, 'where is the spade?');
  assert.equal(other.parts[0].value, 'In the shed.');
  assert.equal(getPending(w.db, memberByChat(w, A).id, w.clock.t), null);
  w.brain.next = decision({ reply: 'Yes what?' });
  const calls = w.brain.calls.length;
  const lone = await w.send(A, 'yes');
  assert.equal(lone.parts[0].value, 'Yes what?');
  assert.equal(w.brain.calls.length, calls + 1);
  assert.equal(countItems(w.db, home), 1);

  await w.cleanup();
});

test('Arabic YES wipes too, and the Arabic question is asked in Arabic', async () => {
  const w = await makeWorld();
  await w.send(A, 'مرحبا');
  w.brain.next = decision({ lang: 'ar', actions: [addAction('الكراج', ['المقص'])] });
  await w.send(A, 'المقص في الكراج');
  w.brain.next = decision({ lang: 'ar', reply: 'حسناً', actions: [{ type: 'forget_all_request' }] });
  const ask = await w.send(A, 'انس كل شيء');
  assert.match(ask.parts[0].value, /أرسل نعم للتأكيد/);
  const yes = await w.send(A, 'نعم');
  assert.match(yes.parts[0].value, /فارغة/);
  assert.equal(countRows(w.db, 'items'), 0);
  await w.cleanup();
});

// ---- the rest ----

test('group chats are ignored', async () => {
  const w = await makeWorld();
  const r = await w.send(A, 'hello everyone', { isGroup: true });
  assert.equal(r, null);
  assert.equal(w.brain.calls.length, 0);
  assert.equal(countRows(w.db, 'members'), 0);
  await w.cleanup();
});

test('brain error: a short try-again reply in English or Arabic, nothing saved', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.brain.next = new Error('timeout');
  const en = await w.send(A, 'the keys are on the hook');
  assert.equal(en.parts.length, 1);
  assert.match(en.parts[0].value, /try again/i);
  const ar = await w.send(A, 'المفاتيح على الخطاف');
  assert.match(ar.parts[0].value, /حاول مرة أخرى/);
  assert.equal(countRows(w.db, 'items'), 0);
  await w.cleanup();
});

test('a photo the model cannot read yet (NEEDS_CONVERSION): photo kept, asks for words, next text saves it with the photo', async () => {
  const w = await makeWorld({ convert: true });
  await w.send(A, 'hi');
  const r = await w.send(A, '', w.photo({ mime: 'image/heic' }));
  assert.equal(w.brain.calls.length, 0, 'no brain call without any words');
  assert.equal(r.parts.length, 1);
  assert.match(r.parts[0].value, /tell me in words/);
  assert.equal(countRows(w.db, 'photos'), 1);
  const member = memberByChat(w, A);
  const pending = getPending(w.db, member.id, w.clock.t);
  assert.equal(pending.kind, 'need_place');
  const photoId = w.db.prepare('SELECT id FROM photos').get().id;
  assert.equal(pending.payload.photoId, photoId);
  assert.deepEqual(pending.payload.items, []);

  w.brain.next = decision({ reply: 'Saved the scissors.', actions: [addAction('kitchen drawer', ['scissors'], { use_photo: true })] });
  const second = await w.send(A, 'scissors, kitchen drawer');
  assert.equal(second.parts[0].value, 'Saved the scissors.');
  assert.equal(w.brain.calls[0].pending.kind, 'need_place');
  assert.equal('image' in w.brain.calls[0], false);
  assert.equal(w.db.prepare('SELECT photo_id FROM items').get().photo_id, photoId);
  assert.equal(getPending(w.db, member.id, w.clock.t), null);
  await w.cleanup();
});

test('NEEDS_CONVERSION with a caption: the brain is called with the caption and the stored photo can still be attached', async () => {
  const w = await makeWorld({ convert: true });
  await w.send(A, 'hi');
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('hall', ['umbrella'], { use_photo: true })] });
  await w.send(A, 'umbrella in the hall', w.photo({ mime: 'image/heic' }));
  assert.equal('image' in w.brain.calls[0], false);
  assert.equal(w.brain.calls[0].pending.payload.photo_unreadable, true);
  assert.ok(w.db.prepare('SELECT photo_id FROM items').get().photo_id);
  await w.cleanup();
});

test('an attachment that is not a photo, with no text, gets the help text and no brain call', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  const r = await w.send(A, '', { media: [{ mime: 'text/vcard', url: 'u' }] });
  assert.match(r.parts[0].value, /Here's how I work/);
  assert.equal(w.brain.calls.length, 0);
  assert.equal(w.media.saved.length, 0);
  await w.cleanup();
});

test('a photo that cannot be downloaded gets a short retry reply', async () => {
  const w = await makeWorld({ failSave: true });
  await w.send(A, 'hi');
  const r = await w.send(A, 'in the drawer', w.photo());
  assert.match(r.parts[0].value, /send it again/);
  assert.equal(w.brain.calls.length, 0);
  await w.cleanup();
});

test('only the first photo is read; the reply says so', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('shed', ['spade'], { use_photo: true })] });
  const two = { media: [{ mime: 'image/jpeg', url: 'u1' }, { mime: 'image/jpeg', url: 'u2' }] };
  const r = await w.send(A, 'spade', two);
  assert.equal(w.media.saved.length, 1);
  assert.match(r.parts[0].value, /one photo per message/);
  await w.cleanup();
});

test('every reply is exactly one text part followed only by media parts', async () => {
  const w = await makeWorld();
  const replies = [];
  replies.push(await w.send(A, 'hi'));
  replies.push(await w.send(A, 'help'));
  w.brain.next = decision({ actions: [addAction('shed', ['spade'], { use_photo: true })] });
  replies.push(await w.send(A, 'spade', w.photo()));
  const id = catalog(w.db, memberByChat(w, A).home_id)[0].id;
  w.brain.next = decision({ reply: 'Shed.', show_photos: [id, id] });
  replies.push(await w.send(A, 'where?'));
  w.brain.next = new Error('boom');
  replies.push(await w.send(A, 'again'));
  for (const r of replies) assert.ok(textThenMedia(r), JSON.stringify(r.parts));
  assert.equal(replies[3].parts.length, 2, 'the same photo is never sent twice');
  await w.cleanup();
});

test('an empty brain reply still produces a text part', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.brain.next = decision({ reply: '   ', actions: [addAction('shed', ['spade'])] });
  const r = await w.send(A, 'spade in the shed');
  assert.equal(r.parts[0].value, 'Done.');
  await w.cleanup();
});

test('two quick messages from one sender are handled one after the other', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  let release;
  const gate = new Promise((resolve) => (release = resolve));
  const seen = [];
  w.brain.think = async (input) => {
    seen.push(input.pending?.kind ?? null);
    if (seen.length === 1) {
      await gate;
      return decision({ reply: 'Where?', actions: [{ type: 'need_place', items: [{ name: 'passport' }] }] });
    }
    return decision({ reply: 'Saved.', actions: [addAction('safe', ['passport'])] });
  };
  const first = w.send(A, 'a passport');
  const second = w.send(A, 'in the safe');
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(seen.length, 1, 'the second message waits for the first');
  release();
  await Promise.all([first, second]);
  assert.deepEqual(seen, [null, 'need_place']);
  assert.equal(countRows(w.db, 'items'), 1);
  await w.cleanup();
});

test('the chat id is kept up to date and the brain gets the member name only when there is one', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.db.prepare('UPDATE members SET display_name = ?').run('Sam');
  w.brain.next = decision();
  await w.send(A, 'hello there', { chatId: 'chat_new' });
  assert.equal(w.db.prepare('SELECT chat_id FROM members').get().chat_id, 'chat_new');
  assert.equal(w.brain.calls[0].memberName, 'Sam');
  await w.cleanup();
});

test('the brain language is remembered for fixed replies without letters', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.brain.next = decision({ lang: 'ar' });
  await w.send(A, 'مرحبا كيف الحال');
  assert.equal(w.db.prepare('SELECT lang FROM members').get().lang, 'ar');
  const r = await w.send(A, '', w.photo({ mime: 'application/pdf' }));
  assert.match(r.parts[0].value, /هكذا أعمل/);
  await w.cleanup();
});

test('a custom hash function decides the stored sender hash', async () => {
  const w = await makeWorld();
  w.deps.hash = (s) => `h:${s.length}`;
  await w.send(A, 'hi');
  assert.equal(w.db.prepare('SELECT sender_hash FROM members').get().sender_hash, `h:${A.length}`);
  await w.cleanup();
});

test('the default hash is a stable HMAC and the raw handle is never stored', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  await w.send(A, 'help');
  const rows = w.db.prepare('SELECT sender_hash FROM members').all();
  assert.equal(rows.length, 1);
  assert.match(rows[0].sender_hash, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(w.db.prepare('SELECT * FROM members').all()).includes(A));
  await w.cleanup();
});

// ---- attachments that are not photos ----

test('a downloaded file that is not an image is discarded: no file on disk, no photo row, text still handled', async () => {
  const w = await makeWorld({ nonImage: true });
  await w.send(A, 'hi');
  w.brain.next = decision({ reply: 'OK, noted.' });
  const r = await w.send(A, 'what is this?', w.photo({ mime: undefined }));
  assert.equal(r.parts[0].value, 'OK, noted.');
  assert.equal(w.media.saved.length, 1, 'it was downloaded to look at its type');
  assert.equal(w.media.discarded.length, 1);
  assert.equal(await exists(w.media.saved[0].file), false, 'the file is removed again');
  assert.equal(countRows(w.db, 'photos'), 0);
  assert.equal('image' in w.brain.calls[0], false);
  await w.cleanup();
});

test('a non-image attachment with no text is discarded and gets the help text', async () => {
  const w = await makeWorld({ nonImage: true });
  await w.send(A, 'hi');
  const r = await w.send(A, '', w.photo({ mime: undefined }));
  assert.match(r.parts[0].value, /Here's how I work/);
  assert.equal(w.brain.calls.length, 0);
  assert.equal(await exists(w.media.saved[0].file), false);
  assert.equal(w.media.discarded.length, 1);
  await w.cleanup();
});

test('a media module without discardSaved, or one whose discardSaved throws, does not break the reply', async () => {
  const w = await makeWorld({ nonImage: true });
  await w.send(A, 'hi');
  delete w.media.discardSaved;
  w.brain.next = decision({ reply: 'Fine.' });
  const first = await w.send(A, 'a file', w.photo({ mime: undefined }));
  assert.equal(first.parts[0].value, 'Fine.');

  w.media.discardSaved = async () => {
    throw new Error('disk error');
  };
  const second = await w.send(A, 'another file', w.photo({ mime: undefined }));
  assert.equal(second.parts[0].value, 'Fine.');
  await w.cleanup();
});

// ---- warming the outbound photo cache ----

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('uploadsEnabled: a photo saved on items starts uploading in the background, once per photo', async () => {
  const w = await makeWorld();
  w.deps.uploadsEnabled = true;
  await w.send(A, 'hi');
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('blue box', ['cables', 'charger'], { use_photo: true })] });
  const r = await w.send(A, 'in the blue box', w.photo());
  await settle();
  const photoId = w.db.prepare('SELECT id FROM photos').get().id;
  assert.deepEqual(w.media.outbound, [photoId], 'two items, one photo, one warm-up');
  assert.equal(r.parts.length, 1, 'the reply itself is unchanged');
  await w.cleanup();
});

test('no warm-up without the flag, without use_photo, or while the place is still unknown', async () => {
  const w = await makeWorld();
  await w.send(A, 'hi');
  w.brain.next = decision({ actions: [addAction('shed', ['spade'], { use_photo: true })] });
  await w.send(A, 'spade in the shed', w.photo());
  await settle();
  assert.deepEqual(w.media.outbound, [], 'flag off');

  w.deps.uploadsEnabled = true;
  w.brain.next = decision({ actions: [addAction('shed', ['rake'], { use_photo: false })] });
  await w.send(A, 'rake in the shed', w.photo());
  w.brain.next = decision({ reply: 'Where?', actions: [{ type: 'need_place', items: [{ name: 'passport' }] }] });
  await w.send(A, '', w.photo());
  await settle();
  assert.deepEqual(w.media.outbound, [], 'a photo that is not attached to an item is not uploaded');

  // the carried photo is warmed once the place arrives
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('safe', ['passport'], { use_photo: true })] });
  await w.send(A, 'in the safe');
  await settle();
  const carried = w.db.prepare('SELECT photo_id FROM items WHERE name = ?').get('passport').photo_id;
  assert.deepEqual(w.media.outbound, [carried]);
  await w.cleanup();
});

test('a failing warm-up never changes the reply and never rejects unhandled', async () => {
  const w = await makeWorld({ failOutbound: true });
  w.deps.uploadsEnabled = true;
  await w.send(A, 'hi');
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('shed', ['spade'], { use_photo: true })] });
  let unhandled = null;
  const onUnhandled = (err) => (unhandled = err);
  process.once('unhandledRejection', onUnhandled);
  const r = await w.send(A, 'spade in the shed', w.photo());
  await settle();
  await settle();
  process.off('unhandledRejection', onUnhandled);
  assert.equal(unhandled, null);
  assert.equal(r.parts[0].value, 'Saved.');
  assert.equal(countRows(w.db, 'items'), 1);
  await w.cleanup();
});
