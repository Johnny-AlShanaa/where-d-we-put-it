// The home list document (src/home-list.js): what goes in, what never does, and that user text cannot break out.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { COPY } from '../src/agent.js';
import { addItems, deleteItem, insertPhoto } from '../src/core/items.js';
import { createHomeFor, setMemberName } from '../src/core/homes.js';
import { buildListHtml, collectHomeList, listFileName, MAX_PHOTOS } from '../src/home-list.js';
import { SUPPORTED_LANGS } from '../src/lang.js';
import { openDb } from '../src/store.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('rest')]);
const HEIC = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheic'), Buffer.alloc(16)]);
const DAY = 86_400_000;
const T = Date.UTC(2026, 11, 10);

/** Two homes in one database, the first with an owner and a second member, a data folder for photos. */
async function world(t) {
  const db = openDb(':memory:');
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'home-list-test-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const a = createHomeFor(db, { senderHash: 'hash-owner-aaaa', chatId: 'chat-owner-1', hint: '***14', now: T - 90 * DAY });
  const b = createHomeFor(db, { senderHash: 'hash-other-bbbb', chatId: 'chat-other-1', now: T - 90 * DAY });
  setMemberName(db, a.member.id, 'Sara');
  db.prepare('INSERT INTO members (id, home_id, sender_hash, chat_id, display_name, role, joined_at, hint) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run('member-tom', a.home.id, 'hash-tom-cccc', 'chat-tom-1', 'Tom', 'member', T - 80 * DAY, '***32');
  const photo = async (home, bytes, name = crypto.randomUUID()) => {
    const dir = path.join(dataDir, 'photos', home.id);
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, `${name}.jpg`);
    await writeFile(file, bytes);
    const id = crypto.randomUUID();
    insertPhoto(db, { id, homeId: home.id, path: file, mime: 'image/jpeg', size: bytes.length, now: T });
    return id;
  };
  const add = (home, member, place, names, { photoId = null, days = 1 } = {}) =>
    addItems(db, { home: home.id, member: member.id ?? member, place, items: names.map((name) => (typeof name === 'string' ? { name } : name)), photoId, now: T - days * DAY });
  return { db, dataDir, a, b, photo, add, tom: { id: 'member-tom' } };
}

test('collectHomeList: only this home, no deleted things, grouped counts, real names, newest photos read from the home folder', async (t) => {
  const w = await world(t);
  const p1 = await w.photo(w.a.home, JPEG);
  w.add(w.a.home, w.a.member, 'Garage', ['Camping stove', 'Gas bottle'], { photoId: p1, days: 3 });
  const gone = w.add(w.a.home, w.tom, 'garage', [{ name: 'Old tent', description: 'torn' }], { days: 2 });
  deleteItem(w.db, { home: w.a.home.id, member: w.tom.id, itemId: gone.items[0].id });
  w.add(w.a.home, w.tom, 'Office', [{ name: 'Passports', description: 'whole family' }], { days: 5 });
  w.add(w.b.home, w.b.member, 'Elsewhere', ['Someone else\'s thing']);

  const list = await collectHomeList(w.db, w.a.home.id, { dataDir: w.dataDir });
  assert.deepEqual(list.items.map((i) => i.name).sort(), ['Camping stove', 'Gas bottle', 'Passports']);
  assert.deepEqual(list.counts, { items: 3, places: 2, photos: 1 }, 'places are counted without letter case; the shared photo is one file');
  assert.equal(list.files.length, 1);
  assert.equal(list.files[0].path, 'photos/p001.jpg');
  assert.deepEqual([...list.files[0].data], [...JPEG]);
  const stove = list.items.find((i) => i.name === 'Camping stove');
  assert.equal(stove.photo, 'photos/p001.jpg');
  assert.equal(stove.savedBy, 'Sara');
  assert.equal(stove.savedAt, T - 3 * DAY);
  assert.equal(list.items.find((i) => i.name === 'Passports').savedBy, 'Tom');
  assert.equal(list.items.find((i) => i.name === 'Passports').photo, null);
  assert.equal(list.omittedPhotos, 0);
  assert.ok(list.brand && 'logo' in list.brand && 'font' in list.brand);
  assert.equal(JSON.stringify(list.items).includes('Someone else'), false);
});

test('collectHomeList: a photo is read only from this home folder, only when the bytes are a picture Chrome can show', async (t) => {
  const w = await world(t);
  const png = await w.photo(w.a.home, PNG);
  const heic = await w.photo(w.a.home, HEIC);
  const text = await w.photo(w.a.home, Buffer.from('this is not a picture at all'));
  const foreign = await w.photo(w.b.home, JPEG); // a photo of the other home
  // a database row pointing outside the home folder (a bad row must not read another file)
  const outside = path.join(w.dataDir, 'secret.jpg');
  await writeFile(outside, JPEG);
  const strayId = crypto.randomUUID();
  insertPhoto(w.db, { id: strayId, homeId: w.a.home.id, path: outside, mime: 'image/jpeg', size: 12, now: T });
  const missingId = crypto.randomUUID();
  insertPhoto(w.db, { id: missingId, homeId: w.a.home.id, path: path.join(w.dataDir, 'photos', w.a.home.id, 'gone.jpg'), mime: 'image/jpeg', size: 1, now: T });

  w.add(w.a.home, w.a.member, 'Shelf', ['png thing'], { photoId: png, days: 1 });
  w.add(w.a.home, w.a.member, 'Shelf', ['heic thing'], { photoId: heic, days: 2 });
  w.add(w.a.home, w.a.member, 'Shelf', ['text thing'], { photoId: text, days: 3 });
  w.add(w.a.home, w.a.member, 'Shelf', ['stray thing'], { photoId: strayId, days: 4 });
  w.add(w.a.home, w.a.member, 'Shelf', ['missing thing'], { photoId: missingId, days: 5 });
  // a photo of the other home cannot be attached to an item of this one: addItems ignores it
  w.add(w.a.home, w.a.member, 'Shelf', ['foreign thing'], { photoId: foreign, days: 6 });

  const list = await collectHomeList(w.db, w.a.home.id, { dataDir: w.dataDir });
  assert.equal(list.items.length, 6, 'every thing is listed, with or without a photo');
  assert.deepEqual(list.files.map((f) => f.path), ['photos/p001.jpg']);
  assert.deepEqual([...list.files[0].data], [...PNG]);
  assert.equal(list.items.find((i) => i.name === 'png thing').photo, 'photos/p001.jpg');
  for (const name of ['heic thing', 'text thing', 'stray thing', 'missing thing', 'foreign thing']) {
    assert.equal(list.items.find((i) => i.name === name).photo, null, name);
  }

  const noFolder = await collectHomeList(w.db, w.a.home.id, {});
  assert.equal(noFolder.files.length, 0, 'without a data folder no photo is read');
  assert.equal(noFolder.items.length, 6);
});

test('collectHomeList: at most MAX_PHOTOS photos are sent, the rest are counted', async (t) => {
  const w = await world(t);
  for (let i = 0; i < MAX_PHOTOS + 2; i++) {
    const id = await w.photo(w.a.home, JPEG);
    w.add(w.a.home, w.a.member, `Place ${i % 5}`, [`Thing ${i}`], { photoId: id, days: 1 });
  }
  const list = await collectHomeList(w.db, w.a.home.id, { dataDir: w.dataDir });
  assert.equal(list.files.length, MAX_PHOTOS);
  assert.equal(list.omittedPhotos, 2);
  assert.equal(list.items.length, MAX_PHOTOS + 2);
  assert.equal(new Set(list.files.map((f) => f.path)).size, MAX_PHOTOS, 'every file has its own name');
  const html = buildListHtml(list, { lang: 'en' });
  assert.match(html, /2 photos are left out to keep this file small\./);
});

test('buildListHtml: everything a member typed is escaped, nothing can add a tag, a script or an address', async (t) => {
  const w = await world(t);
  const evil = '<script>alert(1)</script>';
  // A name with a tag in it is refused on the way in (src/core/names.js); what stays is escaped like everything else.
  assert.deepEqual(setMemberName(w.db, w.a.member.id, '<b>Eve</b>'), { ok: false, reason: 'invalid_name' });
  setMemberName(w.db, w.a.member.id, "Eve & O'Co");
  w.db.prepare('UPDATE homes SET name = ? WHERE id = ?').run(`Mi'ller <u>home</u>`, w.a.home.id);
  w.add(w.a.home, w.a.member, 'Garage & <i>shelf</i>', [{ name: evil, description: '"><img src=x onerror=alert(1)>' }, { name: 'Tom & Jerry\'s </li></ul><h1>x</h1>' }]);
  const list = await collectHomeList(w.db, w.a.home.id, { dataDir: w.dataDir });
  list.brand = { logo: null, font: null };
  const html = buildListHtml(list, { lang: 'en', proof: { sessionId: 'sbx_1', chromeVersion: '131.0.1.2', readyMs: 1500 } });

  assert.doesNotMatch(html, /<script/i);
  assert.doesNotMatch(html, /<img/i, 'no picture tag at all when there is no photo and no logo');
  assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  assert.ok(html.includes('&quot;&gt;&lt;img src=x onerror=alert(1)&gt;'));
  assert.ok(html.includes('Garage &amp; &lt;i&gt;shelf&lt;/i&gt;'));
  assert.ok(html.includes('Tom &amp; Jerry&#39;s &lt;/li&gt;&lt;/ul&gt;&lt;h1&gt;x&lt;/h1&gt;'));
  assert.ok(html.includes('Eve &amp; O&#39;Co'), 'the member name is escaped');
  assert.ok(html.includes('Mi&#39;ller &lt;u&gt;home&lt;/u&gt;'), 'the home name is escaped');
  assert.doesNotMatch(html, /<h1>x<\/h1>/);
  assert.doesNotMatch(html, /https?:\/\/|javascript:/i, 'no address of any kind');
  // the structure is the one we wrote: a table, one header, one h1, one h2 (one place)
  assert.equal((html.match(/<h1[ >]/g) ?? []).length, 1);
  assert.equal((html.match(/<h2[ >]/g) ?? []).length, 1);
  assert.equal((html.match(/<li class="card">/g) ?? []).length, 2);
});

test('buildListHtml: a control character or a closing style tag in a name stays text', () => {
  const list = {
    homeName: null,
    items: [{ name: 'a\u0000b\u0007c</style><p>x', description: '', place: 'p', savedBy: null, savedAt: T, photo: 'photos/p001.jpg"onload="x' }],
    files: [], counts: { items: 1, places: 1, photos: 0 }, omittedPhotos: 0, brand: { logo: null, font: null },
  };
  const html = buildListHtml(list, { lang: 'de', now: T });
  assert.ok(html.includes('abc&lt;/style&gt;&lt;p&gt;x'));
  assert.equal((html.match(/<\/style>/g) ?? []).length, 1, 'only our own style tag closes');
  assert.ok(html.includes('src="photos/p001.jpg&quot;onload=&quot;x"'), 'even a photo name is escaped');
  assert.ok(html.includes(COPY.listHomeName.de), 'a home without a name gets the generic one');
  assert.ok(html.includes(COPY.listSomeone.de), 'an unknown member is "someone"');
});

test('buildListHtml: no phone number, hash, chat id, invite code or member id is in the document', async (t) => {
  const w = await world(t);
  w.add(w.a.home, w.a.member, 'Garage', ['Camping stove'], { days: 3 });
  w.add(w.a.home, w.tom, 'Garage', ['Tent'], { days: 4 });
  const list = await collectHomeList(w.db, w.a.home.id, { dataDir: w.dataDir });
  const html = buildListHtml(list, { lang: 'en', proof: { sessionId: 'sbx_1', chromeVersion: '131.0.1.2', readyMs: 900 } });
  const secrets = [w.a.home.invite_code, 'hash-owner-aaaa', 'hash-tom-cccc', 'chat-owner-1', 'chat-tom-1', '***14', '***32', w.a.member.id, 'member-tom', w.a.home.id];
  for (const secret of secrets) assert.equal(html.includes(secret), false, `the document holds ${secret}`);
  assert.doesNotMatch(html, /\+\d{6,}/);
  assert.match(html, /Saved by \u2068Sara\u2069, /);
  assert.match(html, /Saved by \u2068Tom\u2069, /);
});

test('buildListHtml: groups by place without letter case, a thing with no place goes last, things from one photo share one card', () => {
  const item = (name, place, photo = null, savedBy = 'Sara') => ({ name, description: '', place, savedBy, savedAt: T, photo });
  const list = {
    homeName: 'Home',
    items: [
      item('Zebra toy', ''),
      item('Stove', 'Garage', 'photos/p001.jpg'),
      item('Gas', 'garage ', 'photos/p001.jpg'),
      item('Axe', 'GARAGE'),
      item('Passports', 'Attic'),
    ],
    files: [], counts: { items: 5, places: 3, photos: 1 }, omittedPhotos: 0, brand: { logo: null, font: null },
  };
  const html = buildListHtml(list, { lang: 'en', now: T });
  const places = [...html.matchAll(/<h2[^>]*>.*?<bdi>(.*?)<\/bdi><\/h2>/g)].map((m) => m[1]);
  assert.deepEqual(places, ['Attic', 'Garage', 'No place given'], 'Attic, Garage, then the things with no place');
  assert.equal((html.match(/<img /g) ?? []).length, 1, 'the shared photo is shown once');
  const garage = html.slice(html.indexOf('Garage'), html.indexOf('No place given'));
  assert.equal((garage.match(/<li class="card">/g) ?? []).length, 2, 'one card for the two things of the photo, one for the axe');
  assert.match(html, /5 things in 3 places, 1 photo/);
});

test('buildListHtml: the words are in the language of the asker, Arabic reads right to left, an unknown language is English', () => {
  const list = {
    homeName: 'Home',
    items: [{ name: 'Item', description: '', place: 'Place', savedBy: 'Sara', savedAt: T, photo: null }],
    files: [], counts: { items: 1, places: 1, photos: 0 }, omittedPhotos: 0, brand: { logo: null, font: null },
  };
  const proof = { sessionId: 'sbx_abc-1.2', chromeVersion: '131.0.6778.85', readyMs: 4210 };
  for (const lang of SUPPORTED_LANGS) {
    const html = buildListHtml(list, { lang, proof, now: T });
    assert.match(html, new RegExp(`<html lang="${lang}" dir="${lang === 'ar' ? 'rtl' : 'ltr'}">`), lang);
    assert.ok(html.includes(COPY.listHeading[lang]), `${lang} heading`);
    assert.ok(html.includes(COPY.listFooter[lang]), `${lang} footer`);
    for (const piece of ['sbx_abc-1.2', '131.0.6778.85', '4.2']) assert.ok(html.includes(piece), `${lang} footer shows ${piece}`);
    assert.ok(html.includes(COPY.listSavedBy[lang]('Sara', 'x').split('Sara')[0].trim()), `${lang} saved by`);
  }
  assert.match(buildListHtml(list, { lang: 'xx', proof, now: T }), /<html lang="en" dir="ltr">/);
  assert.match(buildListHtml(list, { lang: 'en', proof, now: T }), /Rendered in an isolated Luxor sandbox/);
});

test('buildListHtml: the sandbox line is only there with a real proof, and the ids in it are plain characters', () => {
  const list = { homeName: 'Home', items: [], files: [], counts: { items: 0, places: 0, photos: 0 }, omittedPhotos: 0, brand: { logo: null, font: null } };
  const without = buildListHtml(list, { lang: 'en', now: T });
  assert.doesNotMatch(without, /Luxor|Session|Chrome/, 'nothing about a sandbox is claimed without a proof');
  const dirty = buildListHtml(list, { lang: 'en', now: T, proof: { sessionId: 'x"><script>y', chromeVersion: '1.2.3.4<b>', readyMs: 1000 } });
  assert.doesNotMatch(dirty, /<script/);
  assert.match(dirty, /Session \u2066xscripty\u2069, Chrome \u20661\.2\.3\.4b\u2069, sandbox ready in 1\.0 s/);
});

test('listFileName is a plain dated name', () => {
  assert.equal(listFileName(Date.UTC(2026, 11, 15, 23, 59)), 'home-list-2026-12-15.pdf');
  assert.match(listFileName(), /^home-list-\d{4}-\d{2}-\d{2}\.pdf$/);
});

test('src/home-list.js holds no Arabic letters, no long dashes and nothing about the coding assistant', async () => {
  const source = await readFile(new URL('../src/home-list.js', import.meta.url), 'utf8');
  assert.equal(/[\u0600-\u06FF\u0750-\u077F\uFB50-\uFDFF\uFE70-\uFEFF]/.test(source), false, 'the Arabic words live in COPY in src/agent.js');
  assert.equal(/[\u2012-\u2015]/.test(source), false);
  assert.equal(source.toLowerCase().includes(['cl', 'aude'].join('')), false);
});
