// The label maker (GET /labels): which boxes it finds in a home, the link in the QR code, and the built page.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { boxesFromItems, boxLink } from '../web/labels/boxes.mjs';
import { qrPath } from '../public/qr.mjs';

const BASE = 'https://where-d-we-put-it-production.up.railway.app';
const at = (place, ...names) => names.map((name) => ({ name, place }));
const brief = (items) => boxesFromItems(items).map((b) => [b.name, b.place, b.contents.join('; ')]);

test('a box is the last part of a place; shelves, drawers and rooms are not boxes', () => {
  assert.deepEqual(
    brief([
      ...at('garage, Christmas box', 'tree stand', 'baubles'),
      ...at('attic, box 2', 'tent'),
      ...at('basement, red toolbox', 'hammer'),
      ...at('Dachboden, Kiste 3', 'Lametta'),
      ...at('\u0627\u0644\u0639\u0644\u064A\u0629\u060C \u0635\u0646\u062F\u0648\u0642 \u0663', 'x'), // "the attic, box 3" with the Arabic comma
      ...at('garage, top shelf', 'drill'),
      ...at('desk, top drawer', 'stapler'),
      ...at('hall closet', 'umbrella'),
    ]).map((b) => b.slice(0, 2)),
    [['Box 2', 'attic'], ['Christmas box', 'garage'], ['Kiste 3', 'Dachboden'], ['Red toolbox', 'basement'], ['\u0635\u0646\u062F\u0648\u0642 \u0663', '\u0627\u0644\u0639\u0644\u064A\u0629']],
  );
});

test('contents: once each, in order, however the place was written; numbers sort as numbers', () => {
  assert.deepEqual(brief([...at('garage, Box 10', 'rope'), ...at('garage,  box 9', 'hooks', 'Hooks', 'bolts'), ...at('Garage, Box 9', 'anchors')]), [
    ['Box 9', 'garage', 'anchors; bolts; hooks'],
    ['Box 10', 'garage', 'rope'],
  ]);
});

test('the same box name in two places is two boxes', () => {
  assert.deepEqual(brief([...at('attic, box 2', 'tent'), ...at('garage, box 2', 'rope')]), [['Box 2', 'attic', 'tent'], ['Box 2', 'garage', 'rope']]);
});

test('a box that is a saved thing itself: an empty label, and one box together with its contents', () => {
  assert.deepEqual(brief(at('garage, left corner', 'Box 7')), [['Box 7', 'garage, left corner', '']]);
  assert.equal(boxesFromItems(at('garage', 'Box 7'))[0].printList, false, 'no empty list on the label');
  assert.deepEqual(brief([...at('garage', 'Christmas box'), ...at('garage, Christmas box', 'star')]), [['Christmas box', 'garage', 'star']]);
  // No word for a box in the name, but the thing and its contents show that it is one.
  assert.deepEqual(brief([...at('cellar', 'Blue Betty'), ...at('cellar, Blue Betty', 'sleeping bag')]).at(0), ['Blue Betty', 'cellar', 'sleeping bag']);
});

test('a thing somebody has with them is not printed as being in the box', () => {
  assert.deepEqual(brief([{ name: 'drill', place: 'garage, Tool box', held_by: 'Sam' }, { name: 'saw', place: 'garage, Tool box' }]), [['Tool box', 'garage', 'saw']]);
});

test('a box with no location yet, and answers that are not a list', () => {
  assert.deepEqual(brief(at('Box 4', 'cables')), [['Box 4', '', 'cables']]);
  for (const odd of [null, undefined, {}, [null, 3, { name: 'x' }, { place: 'garage, box 1' }]]) assert.deepEqual(boxesFromItems(odd), []);
});

test('the link: the name sits after the #, and every name fits into a QR code', () => {
  assert.equal(boxLink(BASE, 'Box 7'), `${BASE}/box#n=Box%207`);
  assert.equal(boxLink(BASE, '  Christmas \n box '), `${BASE}/box#n=Christmas%20box`);
  for (const name of ['\u0635'.repeat(60), '\u{1F384}'.repeat(60), 'x'.repeat(500), 'a & b #7 ?', '\uD83C', '']) {
    const link = boxLink(BASE, name);
    assert.ok(qrPath(link).d, name);
    const back = new URLSearchParams(new URL(link).hash.slice(1)).get('n');
    assert.ok(name.toWellFormed().startsWith(back), 'whole letters only');
  }
});

test('public/labels.html is the built page: one file, nothing from outside, in step with web/labels/', async (t) => {
  const html = (await readFile(new URL('../public/labels.html', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  assert.match(html, /<meta name="linq-number" content="\{\{LINQ_NUMBER\}\}">/);
  assert.ok(!/<script[^>]+src=|<link[^>]+stylesheet|@import|https?:\/\/(?!where-d-we-put-it-production|www\.w3\.org)/.test(html), 'nothing is loaded from another site');
  let build;
  try {
    build = await import('../scripts/build-pages.mjs');
  } catch (err) {
    if (err.code === 'ERR_MODULE_NOT_FOUND') return t.skip('esbuild is not installed (npm install --omit=dev)');
    throw err;
  }
  assert.ok((await build.buildPage('labels')) === html, 'out of date: run npm run build:pages');
});
