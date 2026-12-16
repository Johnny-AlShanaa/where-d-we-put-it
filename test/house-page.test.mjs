// The house picture (public/house-picture.html, sent in iMessage) and its section on the front page: the words per
// language, how names are fitted on tags, how the sheet is shared out, the built page, and the reading of the stream.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { SEED } from '../src/demo.js';
import { CUT_OFF, fitName, frame, packRows, SHEET, underRidge, YARD } from '../web/house-picture/fit.mjs';
import { arrange, readHouse } from '../web/house-picture/home.mjs';
import { SAMPLE } from '../web/house-picture/sample.mjs';
import { isRtl, LANGS, longDate, safeLang, texts } from '../web/house-picture/texts.mjs';
import { MAX_EXTRA } from '../web/map/rooms.mjs';

const MARKER = 'window.__HOUSE__ = /*HOUSE_DATA*/null;';
const ROOM_IDS = ['attic', 'bedroom', 'bathroom', 'office', 'living', 'kitchen', 'hall', 'basement', 'garage', 'car', 'garden', 'elsewhere', 'door'];
const count = (text, part) => text.split(part).length - 1;
const sum = (list) => list.reduce((a, b) => a + b, 0);
// a ruler for tests: every letter is 0.6 of the font size wide
const measure = (text, size) => [...text].length * size * 0.6;

// ---- the words ----

test('every language has every sign and every word of the picture', () => {
  assert.deepEqual(LANGS, ['en', 'ar', 'de', 'es', 'fr']);
  for (const lang of LANGS) {
    const t = texts(lang);
    assert.equal(t.lang, lang);
    assert.deepEqual(Object.keys(t.rooms).sort(), [...ROOM_IDS].sort(), lang);
    for (const id of ROOM_IDS) assert.ok(t.rooms[id].trim().length > 1, `${lang} ${id}`);
    for (const word of [t.home, t.drawn, t.sample, t.things(1), t.things(14), t.with('Sam'), t.more(5)]) assert.ok(typeof word === 'string' && word.trim().length > 2, lang);
    assert.ok(t.things(14).includes('14') && t.more(5).includes('5') && t.with('Sam').includes('Sam'), lang);
    assert.ok(t.drawn.includes('Chrome') && t.drawn.includes('Luxor'), `${lang}: the two names stay as they are`);
    assert.ok(!/[\u2013\u2014]/.test(JSON.stringify([t.rooms, t.home, t.drawn, t.sample, t.things(2), t.with('x'), t.more(2)])), `${lang}: no long dash`);
  }
  assert.equal(texts('en').things(1), '1 thing saved');
  assert.equal(texts('en').things(14), '14 things saved');
  assert.equal(texts('en').more(5), '+5 more');
  // how many there are: a number, and words for a thing that has run out
  assert.deepEqual([texts('en').count(3), texts('en').count(0)], ['\u00D73', 'none left']);
  for (const lang of LANGS) assert.ok(/^\D{3,}$/.test(texts(lang).count(0)) && texts(lang).count(12) === '\u00D712', lang);
  assert.equal(texts('de').rooms.attic, 'Dachboden');
  assert.equal(texts('en').drawn, 'Drawn by Chrome in a Luxor sandbox');
});

test('only Arabic reads from the right, and a language we do not have is English', () => {
  assert.deepEqual(LANGS.filter(isRtl), ['ar']);
  assert.equal(texts('ar').rtl, true);
  for (const lang of ['it', 'EN', '', null, undefined, 7, {}]) {
    assert.equal(safeLang(lang), 'en');
    assert.equal(texts(lang).home, 'Our home');
    assert.equal(texts(lang).rtl, false);
  }
});

test('the date is written out in the reader\'s language, and a day that does not exist gives no date', () => {
  assert.equal(longDate('2026-12-16', 'en'), '16 December 2026');
  assert.equal(longDate('2026-12-16', 'de'), '16. Dezember 2026');
  assert.equal(longDate('2026-12-16', 'es'), '16 de diciembre de 2026');
  assert.equal(longDate('2026-12-16', 'fr'), '16 d\u00E9cembre 2026');
  assert.match(longDate('2026-12-16', 'ar'), /^16 \S+ 2026$/, 'Arabic keeps the digits everybody reads');
  assert.equal(texts('en').date('2026-01-01'), '1 January 2026');
  assert.equal(longDate('2028-02-29', 'en'), '29 February 2028');
  for (const bad of ['2026-02-30', '2026-13-01', '16.12.2026', '2026-12-16T10:00:00Z', '', null, undefined, 20261216]) assert.equal(longDate(bad, 'en'), '', String(bad));
});

// ---- names on tags ----

test('a name that fits stays as it is, on one line, at the biggest size', () => {
  assert.deepEqual(fitName('Passports', { measure, max: 200, sizes: [18, 16, 14] }), { size: 18, lines: ['Passports'], cut: false });
  assert.deepEqual(fitName('  Spare   keys ', { measure, max: 200, sizes: [18, 16, 14] }), { size: 18, lines: ['Spare keys'], cut: false });
  assert.deepEqual(fitName('', { measure, max: 200, sizes: [18, 16] }), { size: 18, lines: [''], cut: false });
  assert.deepEqual(fitName(null, { measure, max: 200, sizes: [18, 16] }), { size: 18, lines: [''], cut: false });
});

test('a name breaks only between words, and gets a little smaller before it is cut', () => {
  // two words that do not fit on one line: one word per line, still at the biggest size
  assert.deepEqual(fitName('Christmas lights', { measure, max: 110, sizes: [18, 16, 14] }), { size: 18, lines: ['Christmas', 'lights'], cut: false });
  // one long word: it cannot break, so it shrinks (17 letters: 183.6 wide at 18, 163.2 at 16, 142.8 at 14)
  assert.deepEqual(fitName('Weihnachtsschmuck', { measure, max: 150, sizes: [18, 16, 14] }), { size: 14, lines: ['Weihnachtsschmuck'], cut: false });
  assert.deepEqual(fitName('Weihnachtsschmuck', { measure, max: 170, sizes: [18, 16, 14] }), { size: 16, lines: ['Weihnachtsschmuck'], cut: false });
  // with one line only, the two words shrink instead of breaking
  assert.deepEqual(fitName('Christmas lights', { measure, max: 140, sizes: [18, 16, 14], lines: 1 }), { size: 14, lines: ['Christmas lights'], cut: false });
});

test('the word that once broke as "Weihnachtsschmuc / k" is never split: whole, smaller, or cut at its very end', () => {
  for (let max = 20; max <= 220; max += 7) {
    const fit = fitName('Weihnachtsschmuck', { measure, max, sizes: [18, 16, 14] });
    assert.equal(fit.lines.length, 1, `one line at ${max}`);
    const [line] = fit.lines;
    if (fit.cut) {
      assert.equal(fit.size, 14, 'cut only at the smallest size');
      assert.ok(line.endsWith('\u2026') && 'Weihnachtsschmuck'.startsWith(line.slice(0, -1)), line);
      assert.ok(line === '\u2026' || measure(line, fit.size) <= max, `${line} fits ${max}`);
    } else {
      assert.equal(line, 'Weihnachtsschmuck');
      assert.ok(measure(line, fit.size) <= max);
    }
  }
});

test('a name too long for its tag keeps whole words and ends in an ellipsis, never in the middle of a line', () => {
  const name = 'Box with old winter clothes for the kids and the grandparents';
  const fit = fitName(name, { measure, max: 150, sizes: [16, 14, 12] });
  assert.equal(fit.cut, true);
  assert.equal(fit.size, 12);
  assert.equal(fit.lines.length, 2);
  assert.ok(!fit.lines[0].includes('\u2026'), 'the first line is whole words');
  assert.ok(name.startsWith(fit.lines[0] + ' '), fit.lines[0]);
  assert.ok(fit.lines[1].endsWith('\u2026') && count(fit.lines[1], '\u2026') === 1, fit.lines[1]);
  assert.ok(name.startsWith(`${fit.lines[0]} ${fit.lines[1].slice(0, -1)}`), 'nothing is left out before the cut');
  for (const line of fit.lines) assert.ok(measure(line, fit.size) <= 150, line);
  // every width: no line is ever wider than the tag, and a line that is not the last holds whole words only
  const words = new Set(name.split(' '));
  for (let max = 30; max <= 400; max += 11) {
    const f = fitName(name, { measure, max, sizes: [16, 14, 12] });
    assert.ok(f.lines.length <= 2);
    for (const line of f.lines.slice(0, -1)) for (const word of line.split(' ')) assert.ok(words.has(word), `${word} at ${max}`);
    for (const line of f.lines) assert.ok(line === '\u2026' || measure(line, f.size) <= max, `${line} at ${max}`);
    assert.equal(f.cut, f.lines.at(-1).endsWith('\u2026'));
  }
});

test('a cut never falls inside a letter that is made of several code points', () => {
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
  const fit = fitName(family.repeat(8), { measure: (text, size) => [...new Intl.Segmenter().segment(text)].length * size, max: 50, sizes: [10], lines: 1 });
  assert.equal(fit.cut, true);
  assert.equal(fit.lines[0], `${family.repeat(4)}\u2026`);
});

test('tags are packed widest first into the fewest rows, and every tag hangs exactly once', () => {
  assert.deepEqual(packRows([], 200), []);
  assert.deepEqual(packRows([50], 200), [[0]]);
  assert.deepEqual(packRows([60, 150, 40, 140, 50], 200), [[1, 4], [3, 0], [2]]);
  assert.deepEqual(packRows([100, 100], 200, 6), [[0], [1]], 'the gap between two tags counts');
  assert.deepEqual(packRows([97, 97], 200, 6), [[0, 1]]);
  assert.deepEqual(packRows([300, 20], 200), [[0], [1]], 'a tag wider than the room gets a row of its own');
  const widths = [143, 103, 96, 77, 71, 120, 64, 88, 55, 131];
  const rows = packRows(widths, 250, 6);
  assert.deepEqual(rows.flat().sort((a, b) => a - b), widths.map((_, i) => i));
  for (const row of rows) assert.ok(sum(row.map((i) => widths[i])) + 6 * (row.length - 1) <= 250, JSON.stringify(row));
  assert.ok(rows.length <= 5);
});

// ---- the sheet ----

test('the sheet is exactly 1080 x 1350, and the whole house is on it whatever the home looks like', () => {
  assert.equal(SHEET.width * SHEET.scale, 1080);
  assert.equal(SHEET.height * SHEET.scale, 1350);
  // an iPhone cuts about 20 of 842 px off the bottom in the chat, whatever the size: that strip holds nothing but paper
  assert.ok(CUT_OFF >= (20 / 842) * SHEET.width - 0.5, `the strip is ${CUT_OFF}`);
  assert.ok(frame().foot >= 36 + CUT_OFF, 'and the last line has its room above it');
  const homes = [{}, { counts: { kitchen: 8 } }, { counts: { attic: 9, kitchen: 20, basement: 12, garage: 7, door: 3 } }, { titleHeight: 64, counts: { living: 8 } }];
  for (const storeys of [0, 1, 2]) {
    for (const home of homes) {
      for (const perStorey of [[], [1, 1], [9, 9]]) {
        const f = frame({ ...home, storeys, perStorey });
        const heights = [f.roof, ...f.extra, ...f.floors, f.base, f.yard];
        const walls = SHEET.height - f.top - f.foot - sum(heights);
        assert.equal(walls, 21 + 5 * storeys, `walls and floors of ${storeys} extra storeys: the heights add up to the sheet`);
        assert.equal(f.extra.length, storeys);
        assert.equal(f.floors.length, 2);
        for (const h of heights) assert.ok(Number.isInteger(h) && h >= 88, `every band has room for its drawing: ${h}`);
        assert.equal(sum(f.yardCols), SHEET.width);
        assert.equal(f.yardCols.length, YARD.length);
        assert.equal(f.cols.length, 3);
      }
    }
  }
  assert.deepEqual(frame({ storeys: 7 }), frame({ storeys: 2 }), 'the house grows by two storeys at most');
  assert.deepEqual(frame({ storeys: -1 }), frame());
});

test('a full room gets more of the sheet, and more things never make its band smaller', () => {
  const empty = frame();
  const full = frame({ counts: { kitchen: 8 } });
  assert.ok(full.floors[1] > empty.floors[1] + 20, `${full.floors[1]} > ${empty.floors[1]}`);
  assert.ok(full.cols[1] > full.cols[0] && full.cols[0] === full.cols[2], 'the column of the full room is wider');
  assert.ok(full.cols[1] / full.cols[0] <= 1.36, 'but never much wider: the house keeps its shape');
  for (const room of ['kitchen', 'attic', 'basement', 'garage']) {
    const band = (f) => ({ kitchen: f.floors[1], attic: f.roof, basement: f.base, garage: f.yard })[room];
    let before = 0;
    for (let n = 0; n <= 14; n++) {
      const now = band(frame({ counts: { [room]: n } }));
      assert.ok(now >= before, `${room}: ${n} things give ${now}, ${n - 1} gave ${before}`);
      before = now;
    }
  }
  const garage = frame({ counts: { garage: 5 } });
  assert.ok(garage.yardCols[YARD.indexOf('garage')] > empty.yardCols[YARD.indexOf('garage')], 'a part of the yard grows with its things');
});

test('a really full kitchen takes height from the bands with nothing in them, and width from its neighbours', () => {
  const empty = frame();
  const fridge = frame({ counts: { kitchen: 28, hall: 1, elsewhere: 3 } });
  assert.ok(fridge.floors[1] >= 250, `six rows of small tags: ${fridge.floors[1]}`);
  for (const [now, was, what] of [[fridge.roof, empty.roof, 'roof'], [fridge.floors[0], empty.floors[0], 'upper storey'], [fridge.base, empty.base, 'basement']]) assert.ok(now < was && now >= 94, `${what}: ${now}, ${was} before`);
  assert.ok(fridge.cols[1] / fridge.cols[0] > 1.8 && fridge.cols[1] / fridge.cols[0] <= 2, 'up to twice as wide as a room next to it');
  // a band that holds something keeps its height
  const both = frame({ counts: { kitchen: 28, attic: 1, office: 1, basement: 1, car: 1 } });
  assert.ok(both.roof >= 158 && both.floors[0] >= 150 && both.base >= 108 && both.yard >= 120, JSON.stringify(both));
  // nothing gets lower as long as there is enough for everybody
  assert.ok(frame({ counts: { kitchen: 3 } }).roof >= 158);
});

test('a long sign of a part of the yard gets the room it needs, and an impossible one changes nothing', () => {
  const at = YARD.indexOf('elsewhere');
  const plain = frame();
  const wide = frame({ signs: { elsewhere: 150 } });
  assert.ok(plain.yardCols[at] < 150);
  assert.ok(wide.yardCols[at] >= 150 + 20, `${wide.yardCols[at]}`);
  assert.equal(sum(wide.yardCols), SHEET.width);
  assert.deepEqual(frame({ signs: { elsewhere: 5000 } }).yardCols, plain.yardCols);
  assert.deepEqual(frame({ signs: { elsewhere: 'wide', car: null, nothing: 400 } }).yardCols, plain.yardCols);
});

test('the sign of the attic sits where the roof is wide enough for it, with the string right below', () => {
  const short = underRidge({ roof: 160, width: 668, sign: 40 });
  const long = underRidge({ roof: 160, width: 668, sign: 95 });
  assert.ok(short.sign >= 16 && long.sign > short.sign, 'a longer word sits lower');
  assert.equal(short.string, short.sign + 20);
  // at the top of the sign the room under the roof is at least as wide as the sign
  for (const [roof, sign] of [[160, 40], [160, 95], [122, 60], [172, 93], [140, 120]]) {
    const y = underRidge({ roof, width: 668, sign }).sign;
    const room = ((y - 16) / (roof - 22)) * (668 - 48);
    assert.ok(room >= sign, `${sign} wide under a roof of ${roof}: ${room}`);
  }
  assert.ok(Number.isFinite(underRidge({ roof: 0, width: 0, sign: 0 }).sign));
});

// ---- the home ----

test('the page draws what the server put in, and the built-in sample when it put in nothing', () => {
  for (const nothing of [null, undefined, '', 0, 'house', [], {}, { items: 'many' }]) {
    const house = readHouse(nothing, SAMPLE);
    assert.equal(house.given, false);
    assert.equal(house.items.length, SAMPLE.items.length);
    assert.equal(house.lang, 'en');
  }
  const house = readHouse({
    title: '  The  Hoffmann family ', lang: 'de', date: '2026-12-16',
    items: [
      { name: 'Drill', place: 'basement', held_by: ' Sam ', count: null },
      { name: ' Eggs ', place: 'fridge', held_by: null, count: 6 },
      { name: 'Milk', place: 'fridge', count: 0 },
      { name: 'Rice', place: 'pantry', held_by: 7, count: -2 },
      { name: 'Salt', place: null, count: 1.5 },
      { name: '   ', place: 'kitchen' }, { place: 'kitchen' }, null, 'tent', 5,
    ],
  }, SAMPLE);
  assert.equal(house.given, true);
  assert.equal(house.title, 'The Hoffmann family');
  assert.equal(house.lang, 'de');
  assert.equal(house.date, '2026-12-16');
  assert.deepEqual(house.items, [
    { name: 'Drill', place: 'basement', held_by: 'Sam', count: null },
    { name: 'Eggs', place: 'fridge', held_by: null, count: 6 },
    { name: 'Milk', place: 'fridge', held_by: null, count: 0 },
    { name: 'Rice', place: 'pantry', held_by: null, count: null },
    { name: 'Salt', place: '', held_by: null, count: null },
  ]);
  const empty = readHouse({ title: null, lang: 'xx', date: 5, items: [] }, SAMPLE);
  assert.deepEqual(empty, { given: true, title: '', lang: 'en', date: null, items: [] });
  assert.equal(readHouse({ items: [{ name: 'x'.repeat(500), place: 'y'.repeat(500) }] }, SAMPLE).items[0].name.length, 120);
});

test('every thing hangs in its room: a lent one at the door, one without a known room elsewhere', () => {
  const things = (list) => list.map(([name, place, held_by = null]) => ({ name, place, held_by, count: null }));
  const home = arrange(things([
    ['Drill', 'basement, red toolbox'], ['Ladder', 'garage', 'Sam'], ['Tent', 'attic, box 2'], ['Keys', 'kitchen, jar'], ['Flour', 'pantry'],
    ['Rackets', 'box 7'], ['Scissors', ''], ['Blanket', 'car, trunk'], ['Hose', 'garden shed'],
  ]));
  assert.deepEqual(Object.fromEntries(Object.entries(home.spots).map(([id, list]) => [id, list.map((x) => x.name)])), {
    basement: ['Drill'], door: ['Ladder'], attic: ['Tent'], kitchen: ['Keys', 'Flour'], elsewhere: ['Rackets', 'Scissors'], car: ['Blanket'], garden: ['Hose'],
  });
  assert.deepEqual(home.counts, { basement: 1, door: 1, attic: 1, kitchen: 2, elsewhere: 2, car: 1, garden: 1 });
  assert.deepEqual([home.extra, home.storeys, home.perStorey], [[], 0, []]);
  assert.deepEqual(arrange([]), { extra: [], spots: {}, counts: {}, storeys: 0, perStorey: [] });
});

test('the house grows by the rooms a home has: one storey up to three, two storeys up to six, the rest is elsewhere', () => {
  const things = (...places) => places.map((place, i) => ({ name: `Thing ${i + 1}`, place, held_by: null, count: null }));
  const one = arrange(things("kids' room", "kids' room, toy box", 'guest room'));
  assert.deepEqual(one.extra.map((r) => r.id).sort(), ['x:guest', 'x:kids']);
  assert.deepEqual([one.storeys, one.perStorey], [1, [2]]);
  assert.deepEqual(one.counts, { 'x:kids': 2, 'x:guest': 1 });
  const rooms = ["kids' room", 'guest room', 'gym', 'dining room', 'laundry room', 'storage room', 'hobby room'];
  const two = arrange(things(...rooms, 'dining room', 'dining room'));
  assert.equal(two.extra.length, MAX_EXTRA);
  assert.equal(two.storeys, 2);
  assert.deepEqual([...two.perStorey].sort(), [1, 3], 'the fullest room of each storey');
  assert.equal(two.spots.elsewhere.length, 1, 'the room the house has no space left for: its thing is elsewhere, not lost');
  assert.equal(sum(Object.values(two.counts)), rooms.length + 2);
  assert.ok(two.extra.every((room) => two.counts[room.id] > 0));
  assert.equal(arrange(things(...rooms.slice(0, 4))).storeys, 2);
  assert.equal(arrange(things(...rooms.slice(0, 3))).storeys, 1);
});

test('the sample that is built into the page is the sample home of the try-out (src/demo.js)', () => {
  const seed = SEED.flatMap((entry) => entry.items.map((item) => ({ name: item.name, place: entry.place, held_by: null, count: item.count ?? null })));
  assert.deepEqual(SAMPLE.items, seed);
  assert.equal(SAMPLE.title, null);
  assert.equal(SAMPLE.date, null, 'a picture nobody drew today has no date');
  assert.equal(readHouse(null, SAMPLE).items.length, 15);
});

// ---- the built page ----

test('public/house-picture.html is the built page: one file, nothing from outside, in step with web/house-picture/', async (t) => {
  const html = (await readFile(new URL('../public/house-picture.html', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  assert.ok(!/<script[^>]+src=|<link[^>]+(?:stylesheet|href=)|<img[^>]+src="(?!data:)|@import|https?:\/\/(?!www\.w3\.org)|url\((?!["']?data:|#)/.test(html), 'nothing is loaded from anywhere: the machine that draws it has no network for it');
  assert.ok(html.includes('url(data:font/woff2;base64,'), 'the font of the title travels inside the page');
  assert.ok(!/[\u2013\u2014]/.test(html), 'no long dash');
  assert.ok(!new RegExp(['cl', 'aude'].join(''), 'i').test(html));
  assert.match(html, /<meta name="viewport" content="width=1080">/);
  assert.match(html, /\.dataset\.ready\s*=\s*"1"/, 'the page says when everything is drawn');
  assert.ok(html.length < 400_000, `${html.length} bytes`);
  let build;
  try {
    build = await import('../scripts/build-pages.mjs');
  } catch (err) {
    if (err.code === 'ERR_MODULE_NOT_FOUND') return t.skip('esbuild is not installed (npm install --omit=dev)');
    throw err;
  }
  assert.ok(build.PAGES.includes('house-picture'));
  assert.ok((await build.buildPage('house-picture')) === html, 'out of date: run npm run build:pages');
});

test('the place where the server puts the home is in the page exactly once, comment and all', async () => {
  for (const [file, uses] of [['../public/house-picture.html', 2], ['../web/house-picture/page.html', 1]]) {
    const html = await readFile(new URL(file, import.meta.url), 'utf8');
    assert.equal(count(html, MARKER), 1, file);
    assert.equal(count(html, '/*HOUSE_DATA*/null'), 1, file);
    assert.equal(count(html, 'HOUSE_DATA'), 1, file);
    assert.equal(count(html, '__HOUSE__'), uses, `${file}: set once, and read once by the built script`);
  }
  const html = await readFile(new URL('../public/house-picture.html', import.meta.url), 'utf8');
  assert.ok(html.indexOf(MARKER) < html.lastIndexOf('<script>'), 'the home is there before the page starts to draw');
  // what the server does: the JSON of a home goes in for the null, and the page stays one valid document
  const home = { title: 'A </script> home', lang: 'en', date: '2026-12-16', items: [{ name: 'Drill', place: 'basement', held_by: null, count: null }] };
  const filled = html.replace('/*HOUSE_DATA*/null', JSON.stringify(home).replace(/</g, '\\u003c'));
  const line = /window\.__HOUSE__ = (.*);<\/script>/.exec(filled)?.[1];
  assert.deepEqual(JSON.parse(line), home);
});

// ---- the section on the front page ----

const page = readFile(new URL('../public/index.html', import.meta.url), 'utf8');
/** The pure part of the page's script, run on its own. Its answers are copied over, so they compare as plain data. */
async function houseRun() {
  const block = /\/\/ house-run:start[^\n]*\n([\s\S]*?)\/\/ house-run:end/.exec(await page)?.[1];
  assert.ok(block, 'the page has its marked block');
  const fns = vm.runInNewContext(`${block}; ({ jsonLines, learn, lineOf, receiptOf, trouble, secs })`);
  const data = (x) => JSON.parse(JSON.stringify(x));
  /** Everything the page would show for these steps of the stream. */
  const play = (events) => {
    let facts = {};
    const lines = [];
    for (const e of events) {
      facts = fns.learn(facts, e);
      const line = fns.lineOf(e, facts);
      if (line) lines.push(data(line));
    }
    return { facts: data(facts), lines, receipt: data(fns.receiptOf(facts)) };
  };
  return { ...fns, data, play };
}
const PICTURE = 'QUJD'.repeat(40);
const STREAM = [
  { step: 'start', items: 14 },
  { step: 'ready', ms: 980, session: 'sbx_3f9a61c2', kernel: 'Linux 6.18.67', cores: 2, memory_mb: 1964 },
  { step: 'chrome', version: '159.0.8154.58' },
  { step: 'drawn', ms: 1610 },
  { step: 'picture', type: 'image/jpeg', width: 1080, height: 1350, data: PICTURE },
  { step: 'closed', ms: 300, total_ms: 4900 },
];

test('the stream is read line by line however it is cut: in the middle of a line, of a word, of a letter', async () => {
  const { jsonLines, data } = await houseRun();
  const events = [...STREAM.slice(0, 2), { step: 'ready', kernel: 'K\u00FChl \u{1F3E0}' }, ...STREAM.slice(2)];
  const text = events.map((e) => `${JSON.stringify(e)}\n`).join('');
  const read = (pieces, end = true) => {
    const got = [];
    const lines = jsonLines((e) => got.push(e));
    pieces.forEach((piece) => lines.push(piece));
    if (end) lines.end();
    return data(got);
  };
  assert.deepEqual(read([text]), events);
  for (let at = 0; at <= text.length; at++) assert.deepEqual(read([text.slice(0, at), text.slice(at)]), events, `cut at ${at}`);
  assert.deepEqual(read([...text]), events, 'one character at a time');
  assert.deepEqual(read(text.match(/[\s\S]{1,7}/g)), events);
  // a last line without a line end counts when the stream is over, and not before
  assert.deepEqual(read([text.trimEnd()], false), events.slice(0, -1));
  assert.deepEqual(read([text.trimEnd()]), events);
  // half a line at the end, an empty line, a line that is no object: they say nothing, and nothing breaks
  assert.deepEqual(read(['{"step":"start","items":14}\n\n  \nnot json\n[1,2]\n"start"\nnull\n7\n{"step":"drawn","ms":16']), [{ step: 'start', items: 14 }]);
  assert.deepEqual(read(['\r\n{"step":"chrome","version":"1.2"}\r\n']), [{ step: 'chrome', version: '1.2' }], 'line ends of either kind');
});

test('every step of the stream becomes one line with the numbers the machine gave', async () => {
  const { play } = await houseRun();
  const run = play(STREAM);
  assert.deepEqual(run.lines, [
    { state: 'run', text: 'Starting a Linux machine' },
    { state: 'ok', text: 'Machine ready: Linux 6.18.67', value: '0.98 s' },
    { state: 'run', text: 'Chrome 159.0.8154.58 is drawing' },
    { state: 'ok', text: 'House drawn', value: '1.61 s' },
    { state: 'ok', text: 'Picture arrived', value: '1080 \u00D7 1350' },
    { state: 'ok', text: 'Machine deleted', value: '0.30 s' },
  ]);
  assert.deepEqual(run.receipt, [
    ['Sandbox', 'sbx_3f9a61c2'],
    ['Kernel', 'Linux 6.18.67'],
    ['Machine', '2 cores, 1964 MB memory'],
    ['Chrome', '159.0.8154.58'],
    ['Picture', '1080 \u00D7 1350 JPEG, 14 things'],
    ['Steps', 'start 0.98 s, drawing 1.61 s, delete 0.30 s'],
    ['Total', '4.90 s'],
  ]);
  assert.equal(run.facts.picture, `data:image/jpeg;base64,${PICTURE}`);
  assert.equal(run.facts.gone, true);
  assert.equal(play([{ step: 'start', items: 1 }, STREAM[4]]).receipt[0][1], '1080 \u00D7 1350 JPEG, 1 thing');
  assert.deepEqual(play([{ step: 'hello' }, { nothing: 1 }, {}]), { facts: {}, lines: [], receipt: [] }, 'a step we do not know shows nothing');
});

test('"machine deleted" is on the page only when the machine said so', async () => {
  const { play } = await houseRun();
  const open = play(STREAM.slice(0, 5));
  assert.equal(open.facts.gone, undefined);
  assert.ok(!open.lines.some((line) => /deleted/i.test(line.text)));
  assert.ok(!JSON.stringify(open.receipt).includes('delete'));
  assert.deepEqual(open.receipt.at(-1), ['Steps', 'start 0.98 s, drawing 1.61 s']);
  // closed after an error is still told: the machine is gone, the picture is not there
  const failed = play([...STREAM.slice(0, 3), { step: 'error', code: 'timeout' }, { step: 'closed', ms: 310 }]);
  assert.deepEqual(failed.lines.slice(-2).map((line) => [line.state, line.text, line.value]), [
    ['bad', 'The machine took too long, so this run was given up. Please try again.', undefined],
    ['ok', 'Machine deleted', '0.31 s'],
  ]);
  assert.equal(failed.facts.picture, undefined);
  assert.equal(failed.facts.total, undefined);
});

test('nothing is made up: a value that is missing or of the wrong kind leaves its words out', async () => {
  const { play } = await houseRun();
  const bare = play([{ step: 'start' }, { step: 'ready' }, { step: 'chrome' }, { step: 'drawn' }, { step: 'closed' }]);
  assert.deepEqual(bare.lines, [
    { state: 'run', text: 'Starting a Linux machine' },
    { state: 'ok', text: 'Machine ready' },
    { state: 'run', text: 'Chrome is drawing' },
    { state: 'ok', text: 'House drawn' },
    { state: 'ok', text: 'Machine deleted' },
  ]);
  assert.deepEqual(bare.receipt, []);
  assert.deepEqual(bare.facts, { gone: true });
  const odd = play([
    { step: 'start', items: '14' },
    { step: 'ready', ms: '980', session: '<img src=x onerror=alert(1)>\n', kernel: 'Linux\u00A06', cores: 2.5, memory_mb: -1 },
    { step: 'ready', ms: -5, session: 'x'.repeat(81), kernel: ['Linux'], cores: '2', memory_mb: null },
    { step: 'chrome', version: { major: 159 } },
    { step: 'drawn', ms: 1e9 },
    { step: 'closed', ms: NaN, total_ms: Infinity },
  ]);
  assert.deepEqual(odd.facts, { gone: true });
  assert.deepEqual(odd.receipt, []);
  // a sandbox name is shown as it is, as text: it has no spaces at its ends and only letters a keyboard has
  assert.deepEqual(play([{ step: 'ready', session: 'sbx 1', cores: 1, memory_mb: 512 }]).receipt, [['Sandbox', 'sbx 1'], ['Machine', '1 core, 512 MB memory']]);
  assert.deepEqual(play([{ step: 'ready', session: ' sbx' }]).receipt, []);
});

test('only a real picture is shown: the three kinds a browser draws, as base64 and nothing else', async () => {
  const { play } = await houseRun();
  for (const [type, kind] of [['image/jpeg', 'JPEG'], ['image/png', 'PNG'], ['image/webp', 'WebP']]) {
    const run = play([{ step: 'picture', type, width: 1080, height: 1350, data: PICTURE }]);
    assert.equal(run.facts.picture, `data:${type};base64,${PICTURE}`);
    assert.deepEqual(run.receipt, [['Picture', `1080 \u00D7 1350 ${kind}`]]);
  }
  assert.deepEqual(play([{ step: 'picture', type: 'image/jpeg', data: `${PICTURE}==` }]).lines, [{ state: 'ok', text: 'Picture arrived' }]);
  const bad = [
    { type: 'image/svg+xml', data: PICTURE }, { type: 'text/html', data: PICTURE }, { data: PICTURE }, { type: 'image/jpeg' },
    { type: 'image/jpeg', data: '' }, { type: 'image/jpeg', data: 'QUJD' }, { type: 'image/jpeg', data: `${PICTURE}"><script>` },
    { type: 'image/jpeg', data: `data:image/jpeg;base64,${PICTURE}` }, { type: 'image/jpeg', data: [PICTURE] }, { type: 'constructor', data: PICTURE },
  ];
  for (const picture of bad) {
    const run = play([{ step: 'picture', width: 1080, height: 1350, ...picture }]);
    assert.equal(run.facts.picture, undefined, JSON.stringify(picture).slice(0, 60));
    assert.deepEqual(run.lines, [{ state: 'bad', text: 'The picture did not arrive in one piece. Please try again.' }]);
    assert.deepEqual(run.receipt, []);
  }
});

test('whatever keeps the picture from coming has one calm, honest sentence', async () => {
  const { trouble, play } = await houseRun();
  const kinds = ['session', 'ip', 'day', 'limit', 'not_configured', 'off', 'offline', 'busy', 'timeout', 'cut', 'picture', 'failed'];
  const said = kinds.map((kind) => trouble(kind, 720));
  assert.equal(new Set(said).size, kinds.length, 'each has its own');
  for (const line of said) {
    assert.match(line, /^[A-Z][^!]{20,140}\.$/, line);
    assert.ok(!/[\u2013\u2014]|sorry|oops|error|\bfatal\b/i.test(line), line);
  }
  assert.equal(trouble('session', 720), 'This sample home has had its pictures for now. Try again in about 12 minutes.');
  assert.equal(trouble('ip', 45), 'A lot of pictures were drawn from your network just now. Try again in about a minute.');
  assert.equal(trouble('limit', 7200), 'That is a lot of pictures for now. Try again in about 2 hours.');
  assert.equal(trouble('limit', 3600 * 1.6), 'That is a lot of pictures for now. Try again in about 2 hours.');
  assert.equal(trouble('limit', 5400), 'That is a lot of pictures for now. Try again in about 2 hours.');
  assert.equal(trouble('limit', 3700), 'That is a lot of pictures for now. Try again in about 62 minutes.');
  for (const none of [undefined, null, NaN, 0, -5, 'soon']) assert.equal(trouble('session', none), 'This sample home has had its pictures for now. Please try again later.', String(none));
  assert.equal(trouble('day', 720), 'Every picture planned for today has been drawn. Please come back tomorrow.');
  assert.equal(trouble('not_configured'), 'The picture machine is not connected here right now, so nothing ran.');
  assert.equal(trouble('something new'), trouble('failed'));
  // the three codes of the stream
  const told = (code) => play([{ step: 'error', code }]).lines[0];
  assert.deepEqual(told('busy'), { state: 'bad', text: 'All machines are busy with other pictures right now, so nothing was drawn. Please try again in a moment.' });
  assert.equal(told('timeout').text, trouble('timeout'));
  assert.equal(told('failed').text, 'This run failed before the picture was done. Please try again.');
  for (const code of ['day', 'off', 'constructor', undefined, 5]) assert.equal(told(code).text, trouble('failed'), String(code));
});

test('times are told in seconds with two places, and only real times', async () => {
  const { secs } = await houseRun();
  assert.deepEqual([980, 1610, 300, 4900, 0, 59999, 12].map(secs), ['0.98 s', '1.61 s', '0.30 s', '4.90 s', '0.00 s', '60.00 s', '0.01 s']);
  for (const bad of [-1, NaN, Infinity, 6e5, '980', null, undefined, {}]) assert.equal(secs(bad), '', String(bad));
});

test('the section on the front page: the button, the words, and the way it asks the server', async () => {
  const html = (await page).replace(/\r\n/g, '\n');
  const section = /<section class="sec draw" id="draw"[\s\S]*?<\/section>/.exec(html)?.[0];
  assert.ok(section, 'the section is there');
  assert.ok(html.indexOf('id="try"') < html.indexOf('id="draw"') && html.indexOf('id="draw"') < html.indexOf('id="privacy"'), 'below the try-out: what a visitor moved there is "above"');
  assert.match(section, /<button type="button" class="send dr-go" id="draw-go">Draw this house<\/button>/);
  assert.equal(count(html, 'Draw this house'), 1);
  assert.ok(section.includes('Moved something above? It is in the picture.'));
  assert.ok(section.includes('&ldquo;show me the house&rdquo;') && section.includes('It exists only for that one picture.'));
  assert.ok(section.includes('The PDF home list and voice messages run the same way.'));
  // until the server says the picture machine is on, there is the text and a still picture, and no button
  assert.match(section, /<div class="dr-run" id="draw-run" hidden>/);
  assert.match(section, /<div class="dr still rv" id="draw-box">/);
  assert.match(html, /if \(!d \|\| d\.house_ready !== true\) return;\n\s+\$\('draw-run'\)\.hidden = false;/);
  assert.match(section, /<img id="draw-img" src="\/brand\/house-picture\.webp" alt="[^"]{40,}" width="1080" height="1350" loading="lazy">/, 'the place of the picture is kept from the start');
  assert.match(html, /\.dr-open \{[^}]*aspect-ratio: 4 \/ 5;/);
  // one line per step for a screen reader, a real button for the picture, a real dialog for the large one
  assert.match(section, /<ol class="dr-steps" id="draw-steps" aria-live="polite" aria-relevant="additions" aria-label="[^"]+"><\/ol>/);
  assert.match(section, /<button type="button" class="dr-open" id="draw-open" aria-label="Open the picture large">/);
  assert.match(section, /<dialog class="dr-big" id="draw-big" aria-label="[^"]+">/);
  // the request of the contract, and a reader that takes the answer as it comes
  assert.match(html, /fetch\('\/api\/demo\/house', \{ method: 'POST', headers: \{ 'X-Demo-Session': session, 'Content-Type': 'application\/json' \}, body: '\{\}', cache: 'no-store', signal: ctl\.signal \}\)/, 'the server takes JSON only (415 for anything else)');
  assert.match(html, /fetch\('\/api\/demo\/home', \{ headers: \{ 'X-Demo-Session': session \}, cache: 'no-store' \}\)/);
  assert.ok(html.includes('res.body.getReader()') && html.includes("decoder.decode(value, { stream: true })"));
  assert.ok(html.includes("res.headers.get('Retry-After')"));
  for (const status of ['429', '503', '404']) assert.ok(html.includes(`res.status === ${status}`), status);
  // nothing from the stream is ever put in as HTML
  const script = /<script>([\s\S]*)<\/script>/.exec(html)[1];
  const mine = script.slice(script.indexOf('// house-run:start'));
  assert.ok(!/innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\(/.test(mine));
});

test('a running step moves only for people who want motion', async () => {
  const html = (await page).replace(/\r\n/g, '\n');
  const motion = /@media \(prefers-reduced-motion: no-preference\) \{\n([\s\S]*?)\n\}\n/.exec(html)?.[1] ?? '';
  assert.ok(motion.includes('.dr-steps li.run::before { animation:'), 'the dot pulses inside the motion block');
  assert.ok(motion.includes('.dr-open img { transition:'));
  const rest = html.replace(motion, '');
  assert.ok(!/\.dr[^{}]*\{[^}]*(?:animation|transition)\s*:/.test(rest), 'and nowhere else');
  assert.match(rest, /\.dr-steps li\.run \.v::after \{ content: "running";/, 'without motion the word says it');
});

test('the still picture of the section is a real picture of the page, small enough for a front page', async () => {
  const still = await readFile(new URL('../public/brand/house-picture.webp', import.meta.url));
  assert.equal(still.subarray(0, 4).toString('latin1'), 'RIFF');
  assert.equal(still.subarray(8, 12).toString('latin1'), 'WEBP');
  assert.ok(still.length > 20_000 && still.length < 200_000, `${still.length} bytes`);
});
