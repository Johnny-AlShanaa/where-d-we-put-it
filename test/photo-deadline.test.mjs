// The time a reply may take: the photo step ends at its deadline (also when a download never finishes), a photo that
// finishes late is thrown away, the brain gets what is left of the 15 s after the waiting, and photos nothing points
// to are let go after every message. Fake brain, fake media, no network (test/helpers.mjs).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { COPY } from '../src/agent.js';
import { makeWorld, decision } from './helpers.mjs';

const A = '+10000000001';
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const exists = (file) =>
  access(file).then(
    () => true,
    () => false,
  );
const photoRows = (db) => db.prepare('SELECT id, path FROM photos').all();
const addAction = (place, names, extra = {}) => ({ type: 'add_items', place, use_photo: false, items: names.map((name) => ({ name })), ...extra });
const images = (...urls) => ({ media: urls.map((url) => ({ mime: 'image/jpeg', url, size: 16, filename: `${url}.jpg` })) });

/** Make the download of the photos named in `slow` take `ms` (the file is only written after that time). */
function slowDownloads(w, slow, ms) {
  const real = w.media.saveInbound.bind(w.media);
  w.media.saveInbound = async (part, opts) => {
    if (slow.includes(part.url)) await wait(ms);
    return real(part, opts);
  };
}

async function start(extra = {}) {
  const w = await makeWorld();
  Object.assign(w.deps, extra);
  await w.send(A, 'START');
  return w;
}

test('a download that is not done at the deadline ends the step: the member gets an answer at once, nothing is saved', async () => {
  const w = await start({ photoStepMs: 120 });
  slowDownloads(w, ['u1'], 600);
  w.brain.next = decision({ actions: [addAction('shed', ['spade'], { use_photo: true })] });
  const started = Date.now();
  const r = await w.send(A, 'spade in the shed', images('u1'));
  assert.ok(Date.now() - started < 450, 'the answer does not wait for the download');
  assert.match(r.parts[0].value, /That photo/);
  assert.match(r.parts[0].value, /wasn't saved either/);
  assert.equal(w.brain.calls.length, 0, 'nothing to read, so the model is not asked');
  assert.equal(w.db.prepare('SELECT COUNT(*) AS n FROM items').get().n, 0);

  await wait(700); // the late download finishes now
  assert.equal(photoRows(w.db).length, 0, 'it writes no row after the deadline');
  assert.equal(w.media.discarded.length, 1, 'its file is thrown away');
  assert.equal(await exists(w.media.saved[0].file), false);
  await w.cleanup();
});

test('one slow photo among fast ones is named by its number and the others are read and saved', async () => {
  const w = await start({ photoStepMs: 120 });
  slowDownloads(w, ['u2'], 600);
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('attic', ['tent'], { use_photo: true, photo: 1 })] });
  const r = await w.send(A, 'tent in the attic', images('u1', 'u2', 'u3'));
  assert.equal(w.brain.calls.length, 1);
  assert.deepEqual(
    w.brain.calls[0].images.map((i) => i.n),
    [1, 3],
    'the photos that came are read, under their own numbers',
  );
  assert.match(r.parts[0].value, /Photo 2/);
  await wait(700);
  const ids = photoRows(w.db).map((p) => p.id);
  assert.equal(ids.length, 1, 'only the photo the item points to is kept');
  assert.equal(w.db.prepare('SELECT photo_id FROM items').get().photo_id, ids[0]);
  await w.cleanup();
});

test('what the member waited for before the answer is taken from the brain budget', async () => {
  const w = await start();
  w.brain.next = decision({ reply: 'OK' });
  await w.send(A, 'what is in the shed?', { waitedMs: 6000 });
  const budget = w.brain.calls.at(-1).budgetMs;
  assert.ok(budget > 7000 && budget <= 7500, `15 s, less 1.5 s to send, less 6 s waited: ${budget}`);

  await w.send(A, 'and the attic?', { waitedMs: 0 });
  const full = w.brain.calls.at(-1).budgetMs;
  assert.ok(full > 13000 && full <= 13500, String(full));

  await w.send(A, 'and the garage?', { waitedMs: 40_000 });
  assert.equal(w.brain.calls.at(-1).budgetMs, 0, 'nothing left: the brain raises it to its own floor of 2.5 s');

  await w.send(A, 'and the cellar?');
  assert.equal('budgetMs' in w.brain.calls.at(-1), false, 'no waiting information, no budget: the brain keeps its own');
  await w.cleanup();
});

test('the photo step is part of the budget: the brain gets what the step left', async () => {
  const w = await start({ photoStepMs: 500 });
  slowDownloads(w, ['u1'], 200);
  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('shed', ['spade'], { use_photo: true })] });
  await w.send(A, 'spade in the shed', { ...images('u1'), waitedMs: 2000 });
  const budget = w.brain.calls[0].budgetMs;
  assert.ok(budget > 9000 && budget < 11500 - 190, `13.5 s less 2 s waited less about 200 ms of photo: ${budget}`);
  await w.cleanup();
});

test('a failed brain call leaves no photo behind: row and file are removed, and the member is told nothing was saved', async () => {
  const w = await start();
  w.brain.next = new Error('model down');
  const r = await w.send(A, 'spade in the shed', images('u1'));
  assert.equal(r.parts[0].value, COPY.tryAgain.en);
  assert.equal(photoRows(w.db).length, 0);
  assert.equal(await exists(w.media.saved[0].file), false);
  await w.cleanup();
});

test('a photo an open question carries is kept after the message, and a photo of a saved item too', async () => {
  const w = await start();
  w.brain.next = decision({ reply: 'Where does it go?', actions: [{ type: 'need_place', photo: 1, items: [{ name: 'lamp' }] }] });
  await w.send(A, 'a lamp', images('u1'));
  const asked = photoRows(w.db);
  assert.equal(asked.length, 1, 'the answer may still come');
  assert.equal(await exists(asked[0].path), true);

  w.brain.next = decision({ reply: 'Saved.', actions: [addAction('hall', ['lamp'], { use_photo: true })] });
  await w.send(A, 'in the hall');
  assert.equal(photoRows(w.db).length, 1);
  assert.equal(w.db.prepare('SELECT photo_id FROM items').get().photo_id, asked[0].id);
  assert.equal(await exists(asked[0].path), true);
  await w.cleanup();
});

test('a file that turns out not to be a picture leaves nothing on the disk', async () => {
  const w = await start();
  w.media.nonImage = true;
  w.brain.next = decision({ reply: 'OK' });
  await w.send(A, 'look at this', images('u1'));
  assert.equal(photoRows(w.db).length, 0);
  assert.equal(await exists(w.media.saved[0].file), false);
  await w.cleanup();
});
