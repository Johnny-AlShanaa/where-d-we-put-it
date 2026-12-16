// The picture of a home that arrives in iMessage ("show me the house"): the house of the live map with every saved thing in
// its room, as one still sheet. Chrome in a Luxor sandbox opens this page and photographs it at 1080 x 1350; the server puts
// the home into window.__HOUSE__ before (src/house-picture.js). No network, no controls, nothing that moves.
import React from 'react';
import { createRoot } from 'react-dom/client';
import House from '../map/House.jsx';
import logo from '../../public/brand/logo/lockup-horizontal.svg';
import { CUT_OFF, fitName, frame, packRows, SHEET, underRidge, YARD } from './fit.mjs';
import { arrange, readHouse } from './home.mjs';
import { SAMPLE } from './sample.mjs';
import { texts } from './texts.mjs';
import './picture.css';

// How a room is tried: the size of its tags and whether they stay above the furniture. The first that holds every tag wins:
// big and clear of the furniture, else big over the furniture, else smaller.
const SIZES = [20, 18, 16, 14, 12.5, 11.5];
const STEPS = [...SIZES.slice(0, 3).map((size) => [size, true]), ...SIZES.map((size) => [size, false])];
const SMALL = [16, 14, 12.5, 11.5, 10.5]; // what one long name may go down to on its own, before it is cut
const px = (list) => list.map((x) => `${x}px`).join(' ');
const el = (tag, className, ...children) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  node.append(...children.filter((c) => c !== null && c !== ''));
  return node;
};

/** Measures text with the real letters of the page: a hidden span outside the scaled sheet, one answer per text and size. */
function ruler(kind) {
  const span = document.body.appendChild(el('span', `ruler ${kind}`));
  const seen = new Map();
  return (text, size) => {
    const key = `${size} ${text}`;
    if (!seen.has(key)) {
      span.style.fontSize = `${size}px`;
      span.textContent = text;
      seen.set(key, span.getBoundingClientRect().width + 0.5); // half a pixel of air: a name is never set to the last hair
    }
    return seen.get(key);
  };
}

/** One paper tag. `room`: the width it may take in its room. */
function tagOf(item, size, room, t, measure) {
  const qty = item.count === null ? null : el('span', 'qty', t.count(item.count));
  const side = 2 * 0.56 * size + 1;
  const beside = qty ? measure(qty.textContent, size * 0.7) + (0.88 * 0.7 + 0.36) * size : 0;
  // One line and a little smaller is calmer than two lines; a whole name on a smaller tag is better than a cut name on a big one.
  const near = [size, Math.round(size * 9.2) / 10, Math.round(size * 8.5) / 10].map((x) => Math.max(x, SMALL[SMALL.length - 1]));
  const max = room - side - beside;
  const line = fitName(item.name, { measure, max, sizes: near, lines: 1 });
  const name = line.cut ? fitName(item.name, { measure, max, sizes: [...new Set([...near, ...SMALL.filter((x) => x < near[2])])] }) : line;
  const word = el('span', 'word', ...name.lines.map((line) => el('span', '', line)));
  word.dir = 'auto';
  const tag = el('span', 'tag', el('span', 'paper', el('span', 'hole'), el('span', 'name', word, qty)));
  tag.dataset.tag = '';
  tag.style.fontSize = `${name.size}px`;
  if (item.held_by) {
    const who = fitName(t.with(item.held_by), { measure, max: (room - side) / 0.74, sizes: [name.size], lines: 1 }).lines[0];
    const small = tag.firstChild.appendChild(el('small', '', who));
    small.dir = 'auto';
  }
  return tag;
}

/** Hang the things of one room: as big as they all fit, the fewest rows, and "+3 more" only when the room is really full. */
function hang(room, items, t, measure) {
  const content = room.querySelector('.h-content');
  const attic = room.dataset.room === 'attic';
  const wide = attic ? Math.min(230, content.clientWidth * 0.36) : content.clientWidth;
  const floor = room.getBoundingClientRect().bottom - 7 * SHEET.scale;
  const art = room.querySelector('.h-art')?.getBoundingClientRect().height ?? 0;
  const widthOf = (node) => node.getBoundingClientRect().width / SHEET.scale + 0.5;
  const fits = (limit) => [...content.children].every((node) => node.getBoundingClientRect().bottom <= limit);
  /** Under the roof the narrow ones go first, where the roof is narrow; in a room the rows are packed. */
  const put = (tags, pill) => {
    content.replaceChildren(...tags);
    const widths = tags.map(widthOf);
    const order = attic ? tags.map((_, i) => i).sort((a, b) => widths[a] - widths[b] || a - b) : packRows(widths, content.clientWidth, 6).flat();
    content.replaceChildren(...order.map((i) => tags[i]), ...(pill ? [pill] : [])); // the number of the others comes last
  };
  let tags = [];
  // Under the roof the boxes stand at the sides: there is nothing to keep clear of.
  for (const [size, keep] of attic ? SIZES.map((x) => [x, false]) : STEPS) {
    tags = items.map((item) => tagOf(item, size, wide, t, measure));
    put(tags);
    if (fits(floor - (keep ? art * 0.5 : 0))) return;
  }
  // Too many even for the smallest tags: the most that fit, narrow ones first, and the number of the others.
  const size = SIZES[SIZES.length - 1];
  const narrow = tags.map((tag) => [widthOf(tag), tag]).sort((a, b) => a[0] - b[0]).map(([, tag]) => tag);
  for (let n = narrow.length - 1; n >= 0; n--) {
    const pill = el('span', 'more', t.more(narrow.length - n));
    pill.style.fontSize = `${size * 0.8}px`;
    pill.dir = 'auto';
    put(narrow.slice(0, n), pill);
    if (n === 0 || fits(floor)) return;
  }
}

function draw() {
  const house = readHouse(window.__HOUSE__, SAMPLE);
  const t = texts(house.lang);
  const home = arrange(house.items);
  document.documentElement.lang = t.lang;

  const measure = ruler('for-tag');
  const titled = ruler('for-title');
  const name = house.title || t.home;
  const one = fitName(name, { measure: titled, max: 330, sizes: [38, 34, 30], lines: 1 });
  const title = one.cut ? fitName(name, { measure: titled, max: 350, sizes: [28, 25, 22], lines: 2 }) : one;
  const facts = [t.things(house.items.length), house.given ? t.drawn : t.sample, house.given ? t.date(house.date) : ''].filter(Boolean);

  createRoot(document.getElementById('root')).render(
    <div className="pic">
      <House extra={home.extra} names={t.rooms} stateOf={(id) => ({ lit: Boolean(home.counts[id]) })} />
      <h1 className="title" dir="auto" style={{ fontSize: `${title.size}px` }}>{title.lines.map((line, i) => <span key={i}>{line}</span>)}</h1>
      <div className="foot" dir={t.rtl ? 'rtl' : 'ltr'}>
        <img src={logo} alt="Where'd We Put It?" />
        <p>{facts.map((fact, i) => (i ? <React.Fragment key={fact}><i>{'·'}</i>{fact}</React.Fragment> : <b key={fact}>{fact}</b>))}</p>
      </div>
    </div>,
  );
  // The signs are up now, in the letters of this language: the sheet is shared out around them, then the tags are hung.
  const pic = document.querySelector('.pic');
  const wide = (node) => (node?.getBoundingClientRect().width ?? 0) / SHEET.scale;
  const sign = (id) => wide(pic.querySelector(`[data-room="${id}"] .h-label`));
  const f = frame({
    storeys: home.storeys, perStorey: home.perStorey, counts: home.counts, titleHeight: title.lines.length * title.size * 1.08,
    signs: Object.fromEntries(YARD.map((id) => [id, sign(id)])),
  });
  const art = Math.min(132, Math.round(Math.min(...f.floors, ...f.extra) * 0.72));
  const halves = f.cols.flatMap((c) => [c / 2, c / 2]);
  const set = (vars) => Object.entries(vars).forEach(([key, value]) => pic.style.setProperty(key, value));
  set({
    '--p-top': `${f.top}px`, '--p-roof': `${f.roof}px`, '--p-art': `${art}px`, '--p-base': `${f.base + 10}px`, '--p-yard': `${f.yard}px`, '--p-foot': `${f.foot}px`, '--p-cut': `${CUT_OFF}px`,
    '--p-cols': f.cols.map((c) => `minmax(0, ${c}fr)`).join(' '), '--p-cols6': halves.map((c) => `minmax(0, ${c}fr)`).join(' '),
    '--p-floors': px(f.floors), '--p-extra': f.extra.length ? px(f.extra) : 'none', '--p-yard-cols': px(f.yardCols),
  });
  const ridge = underRidge({ roof: f.roof, width: wide(pic.querySelector('[data-room="attic"]')), sign: sign('attic') });
  set({ '--p-sign': `${ridge.sign}px`, '--p-string': `${ridge.string}px` });
  for (const room of pic.querySelectorAll('[data-room]')) {
    const items = home.spots[room.dataset.room];
    if (items) hang(room, items, t, measure);
  }
  document.querySelectorAll('.ruler').forEach((node) => node.remove());
  document.documentElement.dataset.ready = '1';
}

// The title is set in the font that travels inside this page: it is measured only once that font is there.
(document.fonts?.load ? document.fonts.load('700 38px "Bricolage Grotesque"').catch(() => {}) : Promise.resolve()).then(draw);
