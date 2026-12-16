// Several photos in one message: all stored and read in ONE brain call, each saved item linked to the photo it was
// seen in, a photo that fails never loses the others, and an open question (need_place) can carry several photos.
// Everything is a double: fake brain, fake media (see test/helpers.mjs). No network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getPending, setPending, catalog, insertPhoto } from '../src/core/items.js';
import { makeWorld, decision, chatIdFor, memberRowByChat, itemRowsNamed, textThenMedia } from './helpers.mjs';

import { SYSTEM } from '../src/core/secret.js';
const A = '+10000000001';

const memberOf = (w) => memberRowByChat(w.db, chatIdFor(A));
const homeOf = (w) => memberOf(w).home_id;
const countRows = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;

const addAction = (place, names, extra = {}) => ({
  type: 'add_items',
  place,
  use_photo: false,
  items: names.map((name) => ({ name })),
  ...extra,
});
const needPlace = (names, photo) => ({ type: 'need_place', ...(photo ? { photo } : {}), items: names.map((name) => ({ name })) });

/** `media` for a message: one image part per url. */
const photos = (...urls) => ({ media: urls.map((url) => ({ mime: 'image/jpeg', url, size: 16, filename: `${url}.jpg` })) });
const six = ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'];

/**
 * Patch the world's fake media so a test can say what happens to each photo (by its url): it fails to download,
 * is not a picture, cannot be read by the model, or has a given size. Returns helpers to find a photo by url.
 */
function patchMedia(w, { fail = [], notImage = [], convert = [], tooBig = [], size = {}, gate = null } = {}) {
  const media = w.deps.media;
  const urlOfPhoto = new Map();
  const bytesOf = (url) => Buffer.alloc(size[url] ?? 16, 1);
  const save = media.saveInbound.bind(media);
  media.saveInbound = async (part, opts) => {
    if (gate) await gate(part);
    if (fail.includes(part.url)) throw Object.assign(new Error('download failed'), { code: 'DOWNLOAD_FAILED' });
    const out = await save(part, opts);
    if (notImage.includes(part.url)) out.isImage = false;
    urlOfPhoto.set(out.photoId, part.url);
    return out;
  };
  media.loadForModel = async (photoId) => {
    const url = urlOfPhoto.get(photoId);
    if (convert.includes(url)) throw Object.assign(new Error('needs conversion'), { code: 'NEEDS_CONVERSION' });
    if (tooBig.includes(url)) throw Object.assign(new Error('too large for the model'), { code: 'TOO_LARGE_FOR_MODEL' });
    return { data: bytesOf(url), mime: 'image/jpeg' };
  };
  return {
    idOf: (url) => [...urlOfPhoto].find(([, u]) => u === url)?.[0] ?? null,
    urlOf: (photoId) => urlOfPhoto.get(photoId),
  };
}

const photoOfItem = (w, name) => itemRowsNamed(w.db, name)[0]?.photo_id;

async function start() {
  const w = await makeWorld();
  await w.send(A, 'START');
  return w;
}

// ---- one call, in order, numbered ----

test('three photos and one sentence: ONE brain call with all three in arrival order, each item linked to its own photo', async () => {
  const w = await start();
  const m = patchMedia(w);
  w.brain.next = decision({
    reply: 'Saved: the drill, the ladder and the paint are in the garage.',
    actions: [
      addAction('garage', ['drill'], { use_photo: true, photo: 1 }),
      addAction('garage', ['ladder'], { use_photo: true, photo: 2 }),
      addAction('garage', ['paint'], { use_photo: true, photo: 3 }),
    ],
  });
  const r = await w.send(A, 'all of this is in the garage', photos('u1', 'u2', 'u3'));

  assert.equal(w.brain.calls.length, 1, 'one brain call for the whole message');
  const call = w.brain.calls[0];
  assert.deepEqual(call.images.map((i) => i.n), [1, 2, 3]);
  assert.ok(call.images.every((i) => i.mime === 'image/jpeg' && Buffer.isBuffer(i.data)));
  assert.equal('image' in call, false);
  assert.equal('unreadablePhotos' in call, false);

  assert.equal(countRows(w.db, 'photos'), 3);
  assert.equal(photoOfItem(w, 'drill'), m.idOf('u1'));
  assert.equal(photoOfItem(w, 'ladder'), m.idOf('u2'));
  assert.equal(photoOfItem(w, 'paint'), m.idOf('u3'));
  assert.equal(r.parts.length, 1);
  assert.equal(r.parts[0].value, 'Saved: the drill, the ladder and the paint are in the garage.');
  await w.cleanup();
});

test('three photos and three places in the same order: each photo goes with its own place', async () => {
  const w = await start();
  const m = patchMedia(w);
  w.brain.next = decision({
    reply: 'Saved all three.',
    actions: [
      addAction('desk, drawer', ['passport'], { use_photo: true, photo: 1 }),
      addAction('living room, shelf', ['camera'], { use_photo: true, photo: 2 }),
      addAction('box 7', ['cables'], { use_photo: true, photo: 3 }),
    ],
  });
  await w.send(A, 'drawer, shelf, box 7', photos('u1', 'u2', 'u3'));
  const rows = catalog(w.db, homeOf(w), SYSTEM);
  const place = (name) => rows.find((c) => c.name === name).place;
  assert.deepEqual([place('passport'), place('camera'), place('cables')], ['desk, drawer', 'living room, shelf', 'box 7']);
  assert.equal(photoOfItem(w, 'passport'), m.idOf('u1'));
  assert.equal(photoOfItem(w, 'camera'), m.idOf('u2'));
  assert.equal(photoOfItem(w, 'cables'), m.idOf('u3'));
  await w.cleanup();
});

test('photos of the same box from different angles: the items the model lists once are linked to the photo it names, and asking later returns that picture', async () => {
  const w = await start();
  const m = patchMedia(w);
  w.brain.next = decision({
    reply: 'Saved the cables and the charger in the blue box.',
    actions: [
      addAction('blue box, hall closet', ['cables'], { use_photo: true, photo: 1 }),
      addAction('blue box, hall closet', ['charger'], { use_photo: true, photo: 3 }),
    ],
  });
  await w.send(A, 'the blue box in the hall closet', photos('u1', 'u2', 'u3'));
  assert.equal(countRows(w.db, 'items'), 2, 'no duplicates');
  assert.equal(photoOfItem(w, 'cables'), m.idOf('u1'));
  assert.equal(photoOfItem(w, 'charger'), m.idOf('u3'));

  const charger = catalog(w.db, homeOf(w), SYSTEM).find((c) => c.name === 'charger');
  w.brain.next = decision({ reply: 'The charger is in the blue box.', show_photos: [charger.id] });
  const later = await w.send(A, 'where is the charger?');
  assert.ok(textThenMedia(later));
  assert.deepEqual(later.parts.slice(1).map((p) => p.attachment_id), [`att_${m.idOf('u3')}`], 'the picture the charger was seen in');
  await w.cleanup();
});

test('one add_items for items of the same photo, and a text-only decision, still work next to several photos', async () => {
  const w = await start();
  const m = patchMedia(w);
  w.brain.next = decision({
    actions: [addAction('shed', ['spade', 'rake'], { use_photo: true, photo: 2 }), addAction('attic', ['lamp'])],
  });
  await w.send(A, 'spade and rake in the shed, lamp in the attic', photos('u1', 'u2'));
  assert.equal(photoOfItem(w, 'spade'), m.idOf('u2'));
  assert.equal(photoOfItem(w, 'rake'), m.idOf('u2'));
  assert.equal(photoOfItem(w, 'lamp'), null);
  await w.cleanup();
});

test('a save from several photos is one undo step', async () => {
  const w = await start();
  patchMedia(w);
  w.brain.next = decision({
    actions: [addAction('garage', ['drill'], { use_photo: true, photo: 1 }), addAction('garage', ['ladder'], { use_photo: true, photo: 2 })],
  });
  await w.send(A, 'garage', photos('u1', 'u2'));
  assert.equal(catalog(w.db, homeOf(w), SYSTEM).length, 2);
  w.brain.next = decision({ reply: 'Undone.', actions: [{ type: 'undo' }] });
  await w.send(A, 'undo');
  assert.equal(catalog(w.db, homeOf(w), SYSTEM).length, 0, 'both groups were undone together');
  await w.cleanup();
});

test('the photos stored on items are uploaded ahead of time, one upload per photo', async () => {
  const w = await start();
  w.deps.uploadsEnabled = true;
  const m = patchMedia(w);
  w.brain.next = decision({
    actions: [addAction('garage', ['drill'], { use_photo: true, photo: 1 }), addAction('garage', ['ladder'], { use_photo: true, photo: 2 })],
  });
  await w.send(A, 'garage', photos('u1', 'u2', 'u3'));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([...w.media.outbound].sort(), [m.idOf('u1'), m.idOf('u2')].sort(), 'the unused third photo is not uploaded');
  await w.cleanup();
});

test('photos sent back with an answer stay at most 3', async () => {
  const w = await start();
  patchMedia(w);
  w.brain.next = decision({
    actions: ['a', 'b', 'c', 'd', 'e'].map((name, i) => addAction('garage', [name], { use_photo: true, photo: i + 1 })),
  });
  await w.send(A, 'garage', photos('u1', 'u2', 'u3', 'u4', 'u5'));
  const ids = ['a', 'b', 'c', 'd', 'e'].map((name) => catalog(w.db, homeOf(w), SYSTEM).find((c) => c.name === name).id);
  w.brain.next = decision({ reply: 'All five are in the garage.', show_photos: ids });
  const r = await w.send(A, 'what is in the garage?');
  assert.equal(r.parts.length, 4, 'one text and three photos');
  await w.cleanup();
});

// ---- the photo number is checked in code ----

test('a photo number the message does not have never links a photo, never crashes, and the items are still saved', async () => {
  for (const photo of [9, 0, -1, 1.5, '2', NaN, Infinity, 7, 4]) {
    const w = await start();
    patchMedia(w);
    w.brain.next = decision({ reply: 'Saved.', actions: [addAction('garage', ['drill'], { use_photo: true, photo })] });
    const r = await w.send(A, 'garage', photos('u1', 'u2', 'u3'));
    assert.equal(r.parts[0].value, 'Saved.', `photo ${String(photo)}`);
    assert.equal(itemRowsNamed(w.db, 'drill').length, 1, `photo ${String(photo)} still saves the item`);
    assert.equal(photoOfItem(w, 'drill'), null, `photo ${String(photo)} links nothing`);
    await w.cleanup();
  }
});

test('use_photo true with several photos and no number is ambiguous: nothing is linked. With one photo it is that photo', async () => {
  const w = await start();
  const m = patchMedia(w);
  w.brain.next = decision({ actions: [addAction('garage', ['drill'], { use_photo: true })] });
  await w.send(A, 'garage', photos('u1', 'u2'));
  assert.equal(photoOfItem(w, 'drill'), null, 'two photos, no number: no guess');

  w.brain.next = decision({ actions: [addAction('garage', ['saw'], { use_photo: true })] });
  await w.send(A, 'garage', photos('u3'));
  assert.equal(photoOfItem(w, 'saw'), m.idOf('u3'), 'the old single photo decision still works');
  await w.cleanup();
});

test('use_photo false wins over a photo number', async () => {
  const w = await start();
  patchMedia(w);
  w.brain.next = decision({ actions: [addAction('garage', ['drill'], { use_photo: false, photo: 1 })] });
  await w.send(A, 'garage', photos('u1', 'u2'));
  assert.equal(photoOfItem(w, 'drill'), null);
  assert.equal(countRows(w.db, 'photos'), 0, 'nothing points to the photos, so they are not kept');
  await w.cleanup();
});

// ---- no text: the question, then the answer ----

test('several photos and no words: one question, the pending row carries every photo and each item knows its photo', async () => {
  const w = await start();
  const m = patchMedia(w);
  w.brain.next = decision({
    reply: 'I can see a drill, a ladder and paint. Where are they?',
    actions: [needPlace(['drill'], 1), needPlace(['ladder'], 2), needPlace(['paint'], 3)],
  });
  const r = await w.send(A, '', photos('u1', 'u2', 'u3'));
  assert.equal(r.parts.length, 1);
  assert.equal(r.parts[0].value, 'I can see a drill, a ladder and paint. Where are they?');
  assert.equal(countRows(w.db, 'items'), 0);

  const pending = getPending(w.db, memberOf(w).id, w.clock.t);
  assert.equal(pending.kind, 'need_place');
  assert.deepEqual(pending.payload.photos, [
    { n: 1, photoId: m.idOf('u1') },
    { n: 2, photoId: m.idOf('u2') },
    { n: 3, photoId: m.idOf('u3') },
  ]);
  assert.equal(pending.payload.photoId, null, 'no single photo to point at');
  assert.deepEqual(pending.payload.items.map((i) => [i.name, i.photo]), [['drill', 1], ['ladder', 2], ['paint', 3]]);
  await w.cleanup();
});

test('the next text answer saves all of them, each linked to its own photo, and the model sees only photo numbers', async () => {
  const w = await start();
  const m = patchMedia(w);
  w.brain.next = decision({
    reply: 'Where are they?',
    actions: [needPlace(['drill'], 1), needPlace(['ladder'], 2), needPlace(['paint'], 3)],
  });
  await w.send(A, '', photos('u1', 'u2', 'u3'));

  w.brain.next = decision({
    reply: 'Saved all three in the garage.',
    actions: [
      addAction('garage', ['drill'], { use_photo: true, photo: 1 }),
      addAction('garage', ['ladder'], { use_photo: true, photo: 2 }),
      addAction('garage', ['paint'], { use_photo: true, photo: 3 }),
    ],
  });
  w.clock.t += 60_000;
  const r = await w.send(A, 'in the garage');
  assert.equal(r.parts[0].value, 'Saved all three in the garage.');

  const seen = w.brain.calls[1];
  assert.equal(seen.pending.kind, 'need_place');
  assert.deepEqual(seen.pending.payload.photos, [1, 2, 3], 'numbers only, no file ids');
  assert.ok(!JSON.stringify(seen.pending).includes(m.idOf('u1')), 'a photo id never goes to the model');
  assert.deepEqual(seen.pending.payload.items.map((i) => i.photo), [1, 2, 3]);
  assert.equal('images' in seen, false, 'the photos are sent to the model once');

  assert.equal(photoOfItem(w, 'drill'), m.idOf('u1'));
  assert.equal(photoOfItem(w, 'ladder'), m.idOf('u2'));
  assert.equal(photoOfItem(w, 'paint'), m.idOf('u3'));
  assert.equal(getPending(w.db, memberOf(w).id, w.clock.t), null, 'the question is closed');
  await w.cleanup();
});

test('the places can differ per photo in the answer too', async () => {
  const w = await start();
  const m = patchMedia(w);
  w.brain.next = decision({ reply: 'Where?', actions: [needPlace(['drill'], 1), needPlace(['passport'], 2)] });
  await w.send(A, '', photos('u1', 'u2'));
  w.brain.next = decision({
    actions: [addAction('garage', ['drill'], { use_photo: true, photo: 1 }), addAction('office safe', ['passport'], { use_photo: true, photo: 2 })],
  });
  await w.send(A, 'garage and the office safe');
  const rows = catalog(w.db, homeOf(w), SYSTEM);
  assert.equal(rows.find((c) => c.name === 'passport').place, 'office safe');
  assert.equal(photoOfItem(w, 'passport'), m.idOf('u2'));
  assert.equal(photoOfItem(w, 'drill'), m.idOf('u1'));
  await w.cleanup();
});

test('several need_place actions in one decision make one question with all the items', async () => {
  const w = await start();
  patchMedia(w);
  w.brain.next = decision({ reply: 'Where?', actions: [needPlace(['a', 'b'], 1), needPlace(['c'], 2)] });
  await w.send(A, '', photos('u1', 'u2'));
  const pending = getPending(w.db, memberOf(w).id, w.clock.t);
  assert.deepEqual(pending.payload.items.map((i) => i.name), ['a', 'b', 'c']);
  await w.cleanup();
});

test('need_place with no photo number and one photo keeps the old shape: the items are not annotated and photoId is set', async () => {
  const w = await start();
  const m = patchMedia(w);
  w.brain.next = decision({ reply: 'Where?', actions: [needPlace(['passport'])] });
  await w.send(A, '', photos('u1'));
  const pending = getPending(w.db, memberOf(w).id, w.clock.t);
  assert.deepEqual(pending.payload.items, [{ name: 'passport' }]);
  assert.equal(pending.payload.photoId, m.idOf('u1'));
  assert.deepEqual(pending.payload.photos, [{ n: 1, photoId: m.idOf('u1') }]);
  await w.cleanup();
});

test('need_place with a photo number the message does not have: the items are kept without a number', async () => {
  const w = await start();
  patchMedia(w);
  w.brain.next = decision({ reply: 'Where?', actions: [needPlace(['a'], 9)] });
  await w.send(A, '', photos('u1', 'u2'));
  const pending = getPending(w.db, memberOf(w).id, w.clock.t);
  assert.deepEqual(pending.payload.items, [{ name: 'a' }]);
  await w.cleanup();
});

// ---- the pending rows the live version wrote ----

test('a pending row with one photoId (the old format) still works: the next answer links that photo, by use_photo or by number 1', async () => {
  for (const photo of [undefined, 1]) {
    const w = await start();
    const member = memberOf(w);
    insertPhoto(w.db, { id: 'photo-old', homeId: member.home_id, path: '/p/photo-old.jpg', mime: 'image/jpeg', size: 10, now: w.clock.t });
    setPending(w.db, member.id, 'need_place', { items: [{ name: 'passport' }], photoId: 'photo-old' }, w.clock.t);

    w.brain.next = decision({
      reply: 'Saved the passport.',
      actions: [addAction('bedroom safe', ['passport'], { use_photo: true, ...(photo ? { photo } : {}) })],
    });
    w.clock.t += 60_000;
    await w.send(A, 'in the bedroom safe');

    const seen = w.brain.calls.at(-1).pending;
    assert.equal(seen.kind, 'need_place');
    assert.deepEqual(seen.payload.items, [{ name: 'passport' }]);
    assert.deepEqual(seen.payload.photos, [1], 'the old photo has the number 1');
    assert.equal(photoOfItem(w, 'passport'), 'photo-old', `photo ${photo ?? 'unnamed'}`);
    assert.equal(getPending(w.db, member.id, w.clock.t), null);
    await w.cleanup();
  }
});

test('the old pending row never links a photo for a number it does not have', async () => {
  const w = await start();
  const member = memberOf(w);
  insertPhoto(w.db, { id: 'photo-old', homeId: member.home_id, path: '/p/photo-old.jpg', mime: 'image/jpeg', size: 10, now: w.clock.t });
  setPending(w.db, member.id, 'need_place', { items: [{ name: 'passport' }], photoId: 'photo-old' }, w.clock.t);
  w.brain.next = decision({ actions: [addAction('safe', ['passport'], { use_photo: true, photo: 2 })] });
  await w.send(A, 'in the safe');
  assert.equal(itemRowsNamed(w.db, 'passport').length, 1);
  assert.equal(photoOfItem(w, 'passport'), null);
  await w.cleanup();
});

test('old pending rows with no photo at all, or with photoId null, still work', async () => {
  for (const payload of [{ items: [{ name: 'key' }] }, { items: [{ name: 'key' }], photoId: null }, {}]) {
    const w = await start();
    setPending(w.db, memberOf(w).id, 'need_place', payload, w.clock.t);
    w.brain.next = decision({ actions: [addAction('hook', ['key'], { use_photo: true })] });
    await w.send(A, 'on the hook');
    assert.equal(photoOfItem(w, 'key'), null);
    assert.equal('photos' in w.brain.calls[0].pending.payload, false);
    await w.cleanup();
  }
});

test('an old unreadable-photo row (photo_unreadable) still works', async () => {
  const w = await start();
  const member = memberOf(w);
  insertPhoto(w.db, { id: 'photo-heic', homeId: member.home_id, path: '/p/photo-heic.heic', mime: 'image/heic', size: 10, now: w.clock.t });
  setPending(w.db, member.id, 'need_place', { items: [], photoId: 'photo-heic', photo_unreadable: true }, w.clock.t);
  w.brain.next = decision({ actions: [addAction('kitchen drawer', ['scissors'], { use_photo: true })] });
  await w.send(A, 'scissors, kitchen drawer');
  assert.equal(w.brain.calls[0].pending.payload.photo_unreadable, true);
  assert.equal(photoOfItem(w, 'scissors'), 'photo-heic');
  await w.cleanup();
});

test('a new photo in the answer wins over the photos of the open question (the numbers mean the new message)', async () => {
  const w = await start();
  const m = patchMedia(w);
  w.brain.next = decision({ reply: 'Where?', actions: [needPlace(['drill'], 1), needPlace(['ladder'], 2)] });
  await w.send(A, '', photos('u1', 'u2'));
  w.brain.next = decision({ actions: [addAction('garage', ['drill'], { use_photo: true, photo: 1 })] });
  await w.send(A, 'the drill is in the garage, here is a better photo', photos('u3'));
  assert.equal(photoOfItem(w, 'drill'), m.idOf('u3'), 'photo 1 of the new message, not photo 1 of the old question');
  await w.cleanup();
});

// ---- one photo fails, the others are kept ----

test('one photo that cannot be downloaded: the others are saved and the reply says which number', async () => {
  const w = await start();
  const m = patchMedia(w, { fail: ['u2'] });
  w.brain.next = decision({
    reply: 'Saved.',
    actions: [addAction('garage', ['drill'], { use_photo: true, photo: 1 }), addAction('garage', ['paint'], { use_photo: true, photo: 3 })],
  });
  const r = await w.send(A, 'all in the garage', photos('u1', 'u2', 'u3'));

  assert.deepEqual(w.brain.calls[0].images.map((i) => i.n), [1, 3], 'the numbers of the photos that arrived are kept');
  assert.deepEqual(w.brain.calls[0].unreadablePhotos, [2], 'the model is told which number is missing');
  assert.equal(photoOfItem(w, 'drill'), m.idOf('u1'));
  assert.equal(photoOfItem(w, 'paint'), m.idOf('u3'));
  assert.equal(countRows(w.db, 'photos'), 2);
  assert.match(r.parts[0].value, /^Saved\./);
  assert.match(r.parts[0].value, /Photo 2 didn't reach me, so I left it out\. Please send it again\./);
  assert.ok(textThenMedia(r));
  await w.cleanup();
});

test('a photo the model cannot read (HEIC) is stored, left out of the call and named in the reply; the others are saved', async () => {
  const w = await start();
  const m = patchMedia(w, { convert: ['u2'] });
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('garage', ['drill'], { use_photo: true, photo: 1 })] });
  const r = await w.send(A, 'garage', photos('u1', 'u2'));
  assert.deepEqual(w.brain.calls[0].images.map((i) => i.n), [1]);
  assert.deepEqual(w.brain.calls[0].unreadablePhotos, [2]);
  assert.equal(countRows(w.db, 'photos'), 1, 'the HEIC photo is stored while the message is handled, and removed again: nothing points to it');
  assert.ok(m.idOf('u2'));
  assert.match(r.parts[0].value, /Photo 2 is in the HEIC format, which I can't read yet\. Tell me in words what it shows\./);
  await w.cleanup();
});

test('a photo too large for the model, and a file that is not a picture, are named too (several numbers, in order)', async () => {
  const w = await start();
  patchMedia(w, { tooBig: ['u2'], notImage: ['u4'] });
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('garage', ['drill'], { use_photo: true, photo: 1 })] });
  const r = await w.send(A, 'garage', photos('u1', 'u2', 'u3', 'u4'));
  assert.deepEqual(w.brain.calls[0].images.map((i) => i.n), [1, 3]);
  assert.deepEqual(w.brain.calls[0].unreadablePhotos, [2, 4]);
  assert.equal(countRows(w.db, 'photos'), 1, 'only the photo an item points to is kept');
  assert.equal(w.media.discarded.length, 1, 'the file that is not a picture is discarded at once');
  assert.match(r.parts[0].value, /Photo 2 is too large for me to accept\. Please send a smaller copy\./);
  assert.match(r.parts[0].value, /Photo 4 isn't a photo I can read/);
  await w.cleanup();
});

test('the "did not arrive" sentence follows the language of the message', async () => {
  const w = await start();
  patchMedia(w, { fail: ['u2'] });
  w.brain.next = decision({ lang: 'de', reply: 'Gespeichert.', actions: [addAction('Garage', ['Bohrer'], { use_photo: true, photo: 1 })] });
  const r = await w.send(A, 'Alles ist in der Garage, das sind meine Sachen', photos('u1', 'u2'));
  assert.match(r.parts[0].value, /Foto 2 ist nicht bei mir angekommen, deshalb habe ich es weggelassen\./);
  await w.cleanup();
});

test('every photo fails to download: each is named, the words were not saved either, no brain call', async () => {
  const w = await start();
  patchMedia(w, { fail: ['u1', 'u2', 'u3'] });
  const r = await w.send(A, 'garage', photos('u1', 'u2', 'u3'));
  assert.match(r.parts[0].value, /^Photos 1, 2, 3 didn't reach me, so I left them out\. Please send them again\. Your message wasn't saved either, so please send it all again\.$/);
  assert.equal(w.brain.calls.length, 0);
  assert.equal(countRows(w.db, 'photos'), 0);
  await w.cleanup();
});

test('every photo is HEIC and there are no words: today\'s answer, and the pending row keeps all the photos', async () => {
  const w = await start();
  const m = patchMedia(w, { convert: ['u1', 'u2'] });
  const r = await w.send(A, '', photos('u1', 'u2'));
  assert.match(r.parts[0].value, /tell me in words/);
  assert.equal(w.brain.calls.length, 0);
  const pending = getPending(w.db, memberOf(w).id, w.clock.t);
  assert.equal(pending.payload.photo_unreadable, true);
  assert.deepEqual(pending.payload.photos.map((p) => p.photoId), [m.idOf('u1'), m.idOf('u2')]);

  w.brain.next = decision({ actions: [addAction('kitchen', ['scissors'], { use_photo: true, photo: 2 })] });
  await w.send(A, 'the scissors are in the kitchen, photo 2');
  assert.equal(w.brain.calls[0].pending.payload.photo_unreadable, true);
  assert.deepEqual(w.brain.calls[0].pending.payload.photos, [1, 2]);
  assert.equal(photoOfItem(w, 'scissors'), m.idOf('u2'));
  await w.cleanup();
});

test('every photo is HEIC and there are words: the brain is called without images, with the unreadable flag', async () => {
  const w = await start();
  patchMedia(w, { convert: ['u1', 'u2'] });
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('hall', ['umbrella'])] });
  await w.send(A, 'umbrella in the hall', photos('u1', 'u2'));
  assert.equal('images' in w.brain.calls[0], false);
  assert.equal(w.brain.calls[0].pending.payload.photo_unreadable, true);
  await w.cleanup();
});

test('files that are not pictures and no words: they are named, no brain call; with words: the brain without photos', async () => {
  const w = await start();
  patchMedia(w, { notImage: ['u1', 'u2'] });
  const said = await w.send(A, '', photos('u1', 'u2'));
  assert.match(said.parts[0].value, /^Photos 1, 2 aren't photos I can read \(a PDF, a text file or a video, for example\), so I left them out\./);
  assert.equal(w.brain.calls.length, 0);
  w.brain.next = decision({ reply: 'OK.' });
  const answered = await w.send(A, 'what are these?', photos('u1', 'u2'));
  assert.match(answered.parts[0].value, /^OK\.\n\nPhotos 1, 2 aren't photos I can read/, 'the words are answered, and the reason is added');
  assert.equal('images' in w.brain.calls[0], false);
  assert.equal(countRows(w.db, 'photos'), 0);
  await w.cleanup();
});

// ---- the limit of 6 ----

test('more than 6 photos: the first 6 are stored and sent, the reply says the rest goes in a second message', async () => {
  const w = await start();
  patchMedia(w);
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('garage', ['drill'], { use_photo: true, photo: 1 })] });
  const r = await w.send(A, 'garage', photos(...six, 'u7', 'u8'));
  assert.equal(w.media.saved.length, 6, 'only six are downloaded');
  assert.deepEqual(w.media.saved.map((s) => s.part.url).sort(), six, 'the downloads run in parallel, so they may finish in any order');
  assert.deepEqual(w.brain.calls[0].images.map((i) => i.n), [1, 2, 3, 4, 5, 6]);
  assert.match(r.parts[0].value, /^Saved\.\n\nI used the first 6 photos, please send the rest in a second message\.$/);
  await w.cleanup();
});

test('exactly 6 photos need no extra sentence', async () => {
  const w = await start();
  patchMedia(w);
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('garage', ['drill'], { use_photo: true, photo: 6 })] });
  const r = await w.send(A, 'garage', photos(...six));
  assert.equal(r.parts[0].value, 'Saved.');
  assert.equal(w.brain.calls[0].images.length, 6);
  await w.cleanup();
});

test('the "send the rest in a second message" sentence exists in every language', async () => {
  const cases = [
    ['Todo esto está en el garaje, son mis cosas del taller', /Usé las primeras 6 fotos/],
    ['Alles ist in der Garage, das sind meine Sachen', /Ich habe die ersten 6 Fotos verwendet/],
    ['Tout ça est dans le garage, ce sont mes affaires', /J'ai utilisé les 6 premières photos/],
    ['كل هذا في المرآب وهذه أغراضي', /استخدمت أول 6 صور/],
  ];
  for (const [text, expected] of cases) {
    const w = await start();
    patchMedia(w);
    w.brain.next = decision({ reply: 'Ok.', actions: [{ type: 'none' }] });
    const r = await w.send(A, text, photos(...six, 'u7'));
    assert.match(r.parts[0].value, expected, text);
    await w.cleanup();
  }
});

// ---- the request budget ----

test('photos that do not fit the request budget are kept out of the call and named: 40 MB of base64 in total', async () => {
  const w = await start();
  // 7.4 MB of file is 9.87 MB of base64: four fit under 40 MB, the fifth and sixth do not
  patchMedia(w, { size: Object.fromEntries(six.map((u) => [u, 7_400_000])) });
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('garage', ['drill'], { use_photo: true, photo: 1 })] });
  const r = await w.send(A, 'garage', photos(...six));
  assert.deepEqual(w.brain.calls[0].images.map((i) => i.n), [1, 2, 3, 4]);
  assert.deepEqual(w.brain.calls[0].unreadablePhotos, [5, 6]);
  assert.match(r.parts[0].value, /Photos 5, 6 are too large for me to accept/);
  assert.equal(countRows(w.db, 'photos'), 1, 'all six were stored while the message was handled, only the photo an item points to is kept');
  await w.cleanup();
});

test('one photo over the per-image limit (10 MB of base64) is left out even when the total would fit', async () => {
  const w = await start();
  patchMedia(w, { size: { u2: 7_600_000 } });
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('garage', ['drill'], { use_photo: true, photo: 1 })] });
  const r = await w.send(A, 'garage', photos('u1', 'u2'));
  assert.deepEqual(w.brain.calls[0].images.map((i) => i.n), [1]);
  assert.match(r.parts[0].value, /Photo 2 is too large for me to accept/);
  await w.cleanup();
});

// ---- speed and privacy ----

test('the photos are downloaded in parallel, not one after the other', async () => {
  const w = await start();
  let started = 0;
  let release;
  const everyoneStarted = new Promise((resolve) => (release = resolve));
  patchMedia(w, {
    gate: async () => {
      started++;
      if (started === 6) release();
      await everyoneStarted; // a sequential download would wait here for ever
    },
  });
  w.brain.next = decision({ reply: 'Saved.', actions: [{ type: 'none' }] });
  const done = w.send(A, 'garage', photos(...six));
  const result = await Promise.race([done, new Promise((resolve) => setTimeout(() => resolve('stuck'), 3000))]);
  assert.notEqual(result, 'stuck', 'all six downloads were started together');
  assert.equal(w.brain.calls[0].images.length, 6);
  await w.cleanup();
});

test('logs name a photo by number and error code only: no message text, no phone number', async () => {
  const w = await start();
  patchMedia(w, { fail: ['u2'] });
  w.brain.next = decision({ reply: 'Saved.', actions: [{ type: 'none' }] });
  const lines = [];
  const real = { error: console.error, warn: console.warn, log: console.log };
  console.error = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  console.log = (...a) => lines.push(a.join(' '));
  try {
    await w.send(A, 'my secret saffron jar is in the cellar', photos('u1', 'u2'));
  } finally {
    Object.assign(console, real);
  }
  const text = lines.join('\n');
  assert.match(text, /photo 2 failed: DOWNLOAD_FAILED/);
  assert.doesNotMatch(text, /saffron|cellar|\+1000|u1|u2/);
  await w.cleanup();
});
