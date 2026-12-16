// The arithmetic of the house picture, without a browser: how a name is set on its tag, in which order tags hang, and
// how the sheet is shared out between the storeys. The page measures text with the real fonts and passes that in as
// `measure`, so everything here can be tested with a ruler of its own.

/**
 * The picture is drawn on a sheet of 720 x 900 and shown one and a half times as big: exactly 1080 x 1350.
 */
export const SHEET = { width: 720, height: 900, scale: 1.5 };
/**
 * What an iPhone never shows in the chat: it cuts a strip off the bottom of a picture there, about 20 of its own pixels
 * where the picture is 842 wide. Measured on a real one with two sizes, 1080 x 1350 and 1080 x 1320: the strip was the same,
 * so a lower picture does not help. The last line stands above it, and only the paper of that line is below.
 */
export const CUT_OFF = 17;
const ELLIPSIS = '…';

const letters = (text) => (typeof Intl !== 'undefined' && Intl.Segmenter ? Array.from(new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text), (s) => s.segment) : Array.from(text));

/** `text` as it is when it fits, else its longest beginning that fits with an ellipsis behind it (never in the middle of a letter). */
function cutTo(text, fits) {
  if (fits(text)) return text;
  const all = letters(text);
  let low = 0, high = all.length - 1;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (fits(all.slice(0, mid).join('').trimEnd() + ELLIPSIS)) low = mid;
    else high = mid - 1;
  }
  return all.slice(0, low).join('').trimEnd() + ELLIPSIS;
}

/**
 * Set a name on a tag. It breaks only between words. When it does not fit it gets a little smaller (the next of `sizes`);
 * only when the smallest is still too big is it cut, with an ellipsis at the very end.
 * @param {string} name
 * @param {{measure: (text: string, size: number) => number, max: number, sizes: number[], lines?: number}} opts
 *   max: the widest a line may be, sizes: font sizes to try, biggest first, lines: how many lines a name may take
 * @returns {{size: number, lines: string[], cut: boolean}}
 */
export function fitName(name, { measure, max, sizes, lines: most = 2 }) {
  const words = String(name ?? '').trim().split(/\s+/).filter(Boolean);
  if (!words.length) return { size: sizes[0], lines: [''], cut: false };
  for (const size of sizes) {
    const set = [];
    let line = '';
    let ok = true;
    for (const word of words) {
      const longer = line ? `${line} ${word}` : word;
      if (measure(longer, size) <= max) line = longer;
      else if (line && measure(word, size) <= max) { set.push(line); line = word; }
      else { ok = false; break; }
    }
    if (ok && set.length < most) return { size, lines: [...set, line], cut: false };
  }
  // Too long for the smallest size: whole words as long as there are lines, and the rest is cut where the last line ends.
  const size = sizes[sizes.length - 1];
  const fits = (text) => measure(text, size) <= max;
  const set = [];
  let rest = words;
  while (set.length < most - 1 && rest.length) {
    let n = 0;
    while (n < rest.length && fits(rest.slice(0, n + 1).join(' '))) n++;
    if (n === 0 || n === rest.length) break; // a word that is wider than the tag, or nothing is left for another line
    set.push(rest.slice(0, n).join(' '));
    rest = rest.slice(n);
  }
  return { size, lines: [...set, cutTo(rest.join(' '), fits)], cut: true };
}

/**
 * The order in which tags hang so that they need the fewest rows: the widest first, each in the first row that still
 * has room for it. A browser that fills rows one after the other makes exactly these rows from this order.
 * @param {number[]} widths @param {number} room the width of a row @param {number} [gap] between two tags
 * @returns {number[][]} rows of indexes into `widths`
 */
export function packRows(widths, room, gap = 0) {
  const rows = [];
  const order = widths.map((w, i) => i).sort((a, b) => widths[b] - widths[a] || a - b);
  for (const i of order) {
    const row = rows.find((r) => r.used + gap + widths[i] <= room);
    if (row) { row.used += gap + widths[i]; row.items.push(i); }
    else rows.push({ used: widths[i], items: [i] });
  }
  return rows.map((r) => r.items);
}

const clamp = (x, low, high) => Math.min(high, Math.max(low, x));
const TAG_ROW = 44; // a tag at its normal size with the string above it
const SMALL_ROW = 34; // the same for the smallest tags, which a really full room uses: about four in a row
const MOST_ROWS = 8;
// Per band: the least height for 0, 1 and 2 extra storeys, how many normal tags one row of it holds, what its sign and
// its furniture take (`own`), its share (`part`) of the height nobody needs, and how low it goes (`lean`) when nothing is in
// it while another room is too full.
const BANDS = {
  roof: { least: [158, 140, 122], lean: 130, own: 72, part: 1 },
  storey: { least: [150, 118, 100], lean: 112, perRow: 1.5, own: 70, part: 1.2 },
  base: { least: [108, 98, 88], lean: 94, perRow: 4.5, own: 60, part: 0.5 },
  yard: { least: [120, 108, 96], lean: 106, perRow: 1.2, own: 58, part: 0.7 },
};
const WALLS = { top: 16, foot: 39 + CUT_OFF, floors: 11, storey: 5, soil: 10 }; // what no band can have: margins, walls and floors
const EAGER = 0.85; // how much of what a full room is short of it really gets: the house keeps its shape
const YARD_LEAST = { garage: 128, car: 116, garden: 126, elsewhere: 104, door: 98 };
export const YARD = Object.keys(YARD_LEAST);
const SIGN_AIR = 22; // what a sign needs around it so that it does not run into the sign of the next part
const ROOF = { ridge: 16, side: 24, floor: 6 }; // the room under the roof as House.css cuts it: --h-rt, eave and wall, the floor

/**
 * Where the sign of the attic and the string of its tags sit: the sign as high under the ridge as its width allows (a
 * long word needs the roof to be wider, so it sits lower), the string right below it.
 * @param {{roof: number, width?: number, sign: number}} sizes height and width of the roof, width of the sign
 * @returns {{sign: number, string: number}} px from the top of the roof
 */
export function underRidge({ roof, width = SHEET.width, sign }) {
  const perPx = Math.max(1, width / 2 - ROOF.side) / Math.max(1, roof - ROOF.ridge - ROOF.floor); // each side, per px further down
  const top = Math.round(ROOF.ridge + (Math.max(0, sign) / 2 + 10) / perPx);
  return { sign: top, string: top + 20 };
}

/** How many rows of tags a part needs, never counted beyond `most`: more than that is told as "+3 more". */
const rowsFor = (things, perRow, most = 4) => Math.min(most, Math.ceil(things / perRow));
/** What the tags of one room need in height: rows of normal tags, and more but lower rows of small ones when there are many. */
function tagsHeight(things, perRow) {
  const rows = Math.ceil(things / perRow);
  return rows <= 4 ? rows * TAG_ROW : Math.max(4 * TAG_ROW, Math.min(MOST_ROWS, Math.ceil(things / 4)) * SMALL_ROW);
}
/** The attic is a triangle: its first row holds one tag, every row below holds more. */
const atticRows = (things) => (things > 4 ? 3 : things > 1 ? 2 : things > 0 ? 1 : 0);

/**
 * Share out the sheet: every band (roof, storeys, basement, yard) gets at least what its drawing needs, a band whose
 * rooms hold many things gets more, and what is left is spread over all of them. Columns do the same sideways.
 * The house is always whole: the heights add up to the sheet, whatever the home looks like.
 * @param {{storeys?: number, perStorey?: number[], counts?: Record<string, number>, titleHeight?: number, signs?: Record<string, number>}} [home]
 *   storeys: extra storeys (0 to 2), perStorey: the most things in one room of each extra storey,
 *   counts: things per room id, titleHeight: what the title at the top takes,
 *   signs: how wide the sign of a part of the yard is in this language ("En otro lugar" needs more than "Car")
 * @returns {{top: number, roof: number, extra: number[], floors: number[], base: number, yard: number, foot: number,
 *   cols: number[], yardCols: number[]}} all in px of the sheet; cols are shares of the width of the house
 */
export function frame({ storeys = 0, perStorey = [], counts = {}, titleHeight = 40, signs = {} } = {}) {
  const s = clamp(Math.trunc(storeys) || 0, 0, 2);
  const n = (id) => Math.max(0, counts[id] ?? 0);
  const most = (...ids) => Math.max(...ids.map(n));
  const top = WALLS.top + Math.round(titleHeight) + 6;
  const storey = (key, things) => ({ key, ...BANDS.storey, rows: rowsFor(things, BANDS.storey.perRow), tags: tagsHeight(things, BANDS.storey.perRow) });
  const bands = [
    { key: 'roof', ...BANDS.roof, rows: atticRows(n('attic')) },
    ...Array.from({ length: s }, (_, i) => storey('extra', perStorey[i] ?? 0)),
    storey('floors', most('bedroom', 'bathroom', 'office')),
    storey('floors', most('living', 'kitchen', 'hall')),
    { key: 'base', ...BANDS.base, rows: rowsFor(n('basement'), BANDS.base.perRow, 3) },
    { key: 'yard', ...BANDS.yard, rows: rowsFor(most(...YARD), BANDS.yard.perRow, 3) },
  ];
  const fixed = top + WALLS.foot + WALLS.floors + WALLS.storey * s + WALLS.soil;
  const room = SHEET.height - fixed;
  const least = bands.map((b) => b.least[s]);
  let spare = room - least.reduce((a, b) => a + b, 0);
  // 1. what a band is short of for its tags
  const short = bands.map((b, i) => Math.max(0, b.own + (b.tags ?? b.rows * TAG_ROW) - least[i]) * EAGER);
  const asked = short.reduce((a, b) => a + b, 0);
  // ... and when the sheet has not that much to give, the bands with nothing in them get lower for it
  const slack = bands.map((b, i) => (b.rows ? 0 : Math.max(0, least[i] - b.lean)));
  const free = slack.reduce((a, b) => a + b, 0);
  const taken = Math.min(1, Math.max(0, asked - spare) / Math.max(1, free));
  slack.forEach((x, i) => {
    const less = Math.floor(x * taken);
    least[i] -= less;
    spare += less;
  });
  const given = short.map((x) => Math.floor(asked > spare ? (x * spare) / asked : x));
  spare -= given.reduce((a, b) => a + b, 0);
  // 2. the rest goes to every band by its part
  const parts = bands.reduce((sum, b) => sum + b.part, 0);
  const heights = bands.map((b, i) => least[i] + given[i] + Math.floor((spare * b.part) / parts));
  heights[bands.findLastIndex((b) => b.key === 'floors')] += room - heights.reduce((a, b) => a + b, 0); // what rounding left over

  // Sideways: a column with a full room is up to a third wider than its neighbours, one with a really full room (a kitchen after
  // a photo of the fridge) up to twice as wide; a part of the yard grows with its things.
  const cols = [most('bedroom', 'living'), most('bathroom', 'kitchen'), most('office', 'hall')].map((x) => 1 + 0.07 * clamp(x - 2, 0, 5) + 0.05 * clamp(x - 8, 0, 12));
  // Every part is at least as wide as its drawing and its sign; what is left goes mostly to the parts that hold things.
  const sum = (list) => list.reduce((a, b) => a + b, 0);
  const signed = YARD.map((id) => Math.max(YARD_LEAST[id], Math.ceil((Number(signs[id]) || 0) + SIGN_AIR)));
  const parted = sum(signed) <= SHEET.width ? signed : YARD.map((id) => YARD_LEAST[id]); // signs nobody can make room for
  const yardSpare = SHEET.width - sum(parted);
  const weight = YARD.map((id) => (n(id) ? 1 + Math.min(n(id), 5) : 0.5));
  const total = sum(weight);
  const yardCols = parted.map((x, i) => x + Math.floor((yardSpare * weight[i]) / total));
  yardCols[YARD.indexOf('garden')] += SHEET.width - yardCols.reduce((a, b) => a + b, 0);

  const of = (key) => heights.filter((_, i) => bands[i].key === key);
  return { top, roof: of('roof')[0], extra: of('extra'), floors: of('floors'), base: of('base')[0], yard: of('yard')[0], foot: WALLS.foot, cols, yardCols };
}
