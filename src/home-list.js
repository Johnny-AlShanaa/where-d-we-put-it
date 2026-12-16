// The home list: everything saved in a home, as one printable A4 document (HTML) plus the photos it shows.
// The HTML is built here, on our server, from the home's own data; the PDF is made from it by Chrome inside
// a Luxor sandbox (src/luxor.js), never here. Nothing in this file renders anything.
//
// What goes in: the home's name (or a generic one), the date, counts, then the things grouped by place, each
// with its photo (when it has one we can show), the member's display name who saved it and the date.
// What never goes in: phone numbers, e-mail addresses, sender hashes, the invite code, member ids, file paths.
// Every piece of user text is escaped. The words around it come from COPY in src/agent.js (en, ar, de, es,
// fr); Arabic is laid out right to left. The footer carries the proof of the real run (session id, Chrome
// version, time until the sandbox was ready), and only when the caller has that proof.
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fixedReply } from './agent.js';
import { detectType } from './media.js';
import { readPhotoBytes } from './core/photo-files.js';
import { getHome, memberNames } from './core/homes.js';
import { listForExport } from './core/items.js';
import { shortDate, SUPPORTED_LANGS } from './lang.js';

export const MAX_PHOTOS = 150;
export const MAX_PHOTO_BYTES = 100 * 1024 * 1024; // all photos together, before the sandbox shrinks them
const CHROME_IMAGES = new Set(['image/jpeg', 'image/png', 'image/gif', 'image/webp']);
const BRAND_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'brand');
const LOCALES = { en: 'en-GB', de: 'de-DE', es: 'es-ES', fr: 'fr-FR', ar: 'ar-u-nu-latn' };

// The brand tag colours of public/brand/tokens.css, light set (the list is printed, so light only).
const INK = '#14232B';
const INK_SOFT = '#4C5B62';
const LINE = '#DCD5C6';
const TAG = '#F2B134';
const TAG_SOFT = '#FBE7BC';
const SPRUCE = '#0B5754';
const SURFACE = '#FFFDF8';
const PAPER = '#F5F2EA';

const PIN_PATH = 'M6.5 3.5h11a1 1 0 0 1 1 1v6.6a1 1 0 0 1-.33.74L12 17.5l-6.17-5.66a1 1 0 0 1-.33-.74V4.5a1 1 0 0 1 1-1z';

const esc = (value) =>
  String(value ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

let brandAssets;
/** The logo and the headline font from public/brand as data, read once. A missing file is simply left out. */
async function loadBrand() {
  brandAssets ??= (async () => {
    const read = (...p) => readFile(path.join(BRAND_DIR, ...p)).catch(() => null);
    const [logo, font] = await Promise.all([read('logo', 'lockup-horizontal.svg'), read('fonts', 'BricolageGrotesque-Bold-subset.woff2')]);
    return {
      logo: logo ? `data:image/svg+xml;base64,${logo.toString('base64')}` : null,
      font: font ? `data:font/woff2;base64,${font.toString('base64')}` : null,
    };
  })();
  return brandAssets;
}

const safeLang = (lang) => (SUPPORTED_LANGS.includes(lang) ? lang : 'en');
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

function formatDate(ms, lang) {
  try {
    return new Intl.DateTimeFormat(LOCALES[lang] ?? 'en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(ms));
  } catch {
    return dayOf(ms);
  }
}

/** home-list-2026-12-15.pdf */
export const listFileName = (ms = Date.now()) => `home-list-${dayOf(ms)}.pdf`;

const fold = (s) => String(s ?? '').normalize('NFKC').trim().toLocaleLowerCase();

/**
 * Read the home's things and photos. Photos are read only from this home's own folder under dataDir, only
 * when the bytes really are an image Chrome can show, and only up to MAX_PHOTOS and MAX_PHOTO_BYTES (the
 * newest things first); the rest are counted in `omittedPhotos`.
 * @param {object} db
 * @param {string} homeId
 * @param {{dataDir?: string}} [opts] without dataDir (the web sandbox) no photo is read
 * @returns {Promise<{homeName: string | null, items: object[], files: {path: string, data: Uint8Array}[],
 *   counts: {items: number, places: number, photos: number}, omittedPhotos: number, brand: {logo: string | null, font: string | null}}>}
 */
export async function collectHomeList(db, homeId, { dataDir } = {}) {
  const home = getHome(db, homeId);
  const names = memberNames(db, homeId);
  const rows = listForExport(db, homeId);

  const files = [];
  const named = new Map(); // photo id -> its name in the document, or null when it is left out
  let bytes = 0;
  let omitted = 0;
  const root = dataDir ? path.resolve(dataDir, 'photos', homeId) + path.sep : null;
  for (const row of rows) {
    if (!row.photo_id || named.has(row.photo_id)) continue;
    named.set(row.photo_id, null);
    if (!root || !row.photo_path) continue;
    const file = path.resolve(row.photo_path);
    if (!file.startsWith(root)) continue; // whatever the database says, only this home's folder
    let data;
    try {
      data = await readPhotoBytes(db, { id: row.photo_id, path: file }); // decrypted in memory only
    } catch {
      continue; // the file is gone (or cannot be opened): the thing is listed without a photo
    }
    if (!CHROME_IMAGES.has(detectType(data).mime)) continue; // HEIC and other formats Chrome cannot show
    if (files.length >= MAX_PHOTOS || bytes + data.length > MAX_PHOTO_BYTES) {
      omitted++;
      continue;
    }
    bytes += data.length;
    const name = `photos/p${String(files.length + 1).padStart(3, '0')}.jpg`;
    files.push({ path: name, data });
    named.set(row.photo_id, name);
  }

  const items = rows.map((r) => ({
    name: r.name,
    description: r.description || '',
    place: r.place || '',
    savedBy: names.get(r.added_by) ?? null,
    savedAt: r.created_at,
    heldBy: r.held_by || null,
    heldSince: r.held_by ? (r.held_since ?? r.updated_at) : null,
    count: r.count ?? null,
    photo: r.photo_id ? (named.get(r.photo_id) ?? null) : null,
  }));
  const places = new Set(items.map((i) => fold(i.place)).filter(Boolean)); // a thing with no place yet is no place
  return {
    homeName: home?.name ?? null,
    items,
    files,
    counts: { items: items.length, places: places.size, photos: files.length },
    omittedPhotos: omitted,
    brand: await loadBrand(),
  };
}

/** Things grouped by place (letter case ignored), places and things in alphabetical order, a place with no name last. */
function groupByPlace(items, lang) {
  const locale = LOCALES[lang] ?? 'en-GB';
  const groups = new Map();
  for (const item of items) {
    const key = fold(item.place);
    if (!groups.has(key)) groups.set(key, { key, place: item.place.replace(/\s+/g, ' ').trim(), items: [] });
    groups.get(key).items.push(item);
  }
  const sorted = [...groups.values()].sort((a, b) => !a.key - !b.key || a.key.localeCompare(b.key, locale));
  for (const g of sorted) {
    g.items.sort((a, b) => a.name.localeCompare(b.name, locale));
    // Things saved from one photo (an open box) share one picture: one card, several entries.
    g.cards = [];
    const byPhoto = new Map();
    for (const item of g.items) {
      const card = item.photo ? byPhoto.get(item.photo) : null;
      if (card) card.entries.push(item);
      else {
        const fresh = { photo: item.photo, entries: [item] };
        g.cards.push(fresh);
        if (item.photo) byPhoto.set(item.photo, fresh);
      }
    }
  }
  return sorted;
}

const CSS = (font) => `
${font ? `@font-face { font-family: "Bricolage Grotesque"; font-style: normal; font-weight: 700; src: url(${font}) format("woff2"); }` : ''}
@page { size: A4; margin: 16mm 14mm 14mm; }
* { box-sizing: border-box; }
html { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
body { margin: 0; color: ${INK}; background: #fff; font: 10pt/1.45 "Noto Sans", "Noto Sans Arabic", "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; }
h1, h2, p, ul { margin: 0; padding: 0; }
ul { list-style: none; }
bdi { unicode-bidi: isolate; }
.top { display: flex; align-items: center; justify-content: space-between; gap: 6mm; padding-bottom: 4mm; border-bottom: 0.6mm solid ${TAG}; }
.logo { display: block; height: 9mm; width: auto; }
.kicker { font: 700 8pt/1.2 "DejaVu Sans Mono", "Noto Sans Mono", ui-monospace, Menlo, Consolas, monospace; letter-spacing: 0.08em; text-transform: uppercase; color: ${SPRUCE}; }
html[dir="rtl"] .kicker { letter-spacing: 0; font-family: "Noto Sans Arabic", "Noto Sans", sans-serif; }
h1 { margin-top: 7mm; font: 700 24pt/1.15 "Bricolage Grotesque", "Noto Sans Arabic", "Noto Sans", "Segoe UI", Arial, sans-serif; letter-spacing: -0.01em; overflow-wrap: anywhere; }
html[dir="rtl"] h1 { letter-spacing: 0; }
.sub { margin-top: 2mm; color: ${INK_SOFT}; font-size: 10.5pt; }
.place { margin-top: 8mm; }
h2 { display: flex; align-items: center; gap: 2mm; width: fit-content; max-width: 100%; margin-bottom: 3mm; padding: 1.4mm 4mm 1.4mm 2.4mm; border-radius: 4mm; background: ${TAG_SOFT}; color: ${INK}; font: 700 11pt/1.3 "Bricolage Grotesque", "Noto Sans Arabic", "Noto Sans", "Segoe UI", Arial, sans-serif; break-after: avoid; overflow-wrap: anywhere; }
h2 svg { flex: none; width: 4.4mm; height: 4.4mm; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
.card { display: flex; gap: 4mm; margin: 0 0 3mm; padding: 3mm; border: 0.3mm solid ${LINE}; border-radius: 3mm; background: ${SURFACE}; break-inside: avoid; }
.pic { flex: none; display: flex; align-items: center; justify-content: center; width: 36mm; height: 36mm; overflow: hidden; border-radius: 2mm; background: ${PAPER}; }
.pic img { display: block; max-width: 100%; max-height: 100%; }
.body { flex: 1; min-width: 0; }
.entry + .entry { margin-top: 2.4mm; padding-top: 2.4mm; border-top: 0.3mm solid ${LINE}; }
.name { font-weight: 700; font-size: 11pt; overflow-wrap: anywhere; }
.desc { color: ${INK_SOFT}; overflow-wrap: anywhere; }
.meta { margin-top: 0.6mm; color: ${INK_SOFT}; font-size: 8.5pt; }
.track { color: ${SPRUCE}; font-weight: 700; }
.note { margin-top: 6mm; color: ${INK_SOFT}; font-size: 9pt; }
/* The footer is the table footer: the browser repeats it at the bottom of every page and keeps the content clear of it. */
.sheet { width: 100%; border-collapse: collapse; }
.sheet > tbody > tr > td, .sheet > tfoot > tr > td { padding: 0; vertical-align: top; }
.sheet > tfoot { display: table-footer-group; }
.proof { margin-top: 4mm; padding-top: 2mm; border-top: 0.3mm solid ${LINE}; color: ${INK_SOFT}; font-size: 7.5pt; line-height: 1.35; text-align: center; }
.proof b { color: ${SPRUCE}; }
`;

const isolate = (s) => `\u2068${s}\u2069`; // first-strong isolate: a Latin name inside an Arabic line stays in place

/** "With Maria since 3 Dec" and "Count: 4", for a thing someone has or that is counted (empty when neither). */
function trackingHtml(item, lang, now) {
  const lines = [];
  if (item.heldBy) lines.push(fixedReply('listHeldBy', lang, isolate(item.heldBy), shortDate(item.heldSince ?? item.savedAt, lang, now)));
  if (Number.isInteger(item.count)) lines.push(fixedReply('listCount', lang, item.count));
  return lines.map((line) => `<p class="meta track">${esc(line)}</p>`).join('');
}

function entryHtml(item, lang, names, now) {
  const when = formatDate(item.savedAt, lang);
  const who = isolate(item.savedBy ?? names.someone);
  return `<div class="entry"><p class="name" dir="auto"><bdi>${esc(item.name)}</bdi></p>${
    item.description ? `<p class="desc" dir="auto"><bdi>${esc(item.description)}</bdi></p>` : ''
  }${trackingHtml(item, lang, now)}<p class="meta">${esc(fixedReply('listSavedBy', lang, who, when))}</p></div>`;
}

/**
 * The document. `proof` is what the sandbox reported ({sessionId, chromeVersion, readyMs}); without it the
 * footer line about the sandbox is left out (this function never makes one up).
 * @param {Awaited<ReturnType<typeof collectHomeList>>} list
 * @param {{lang?: string, proof?: {sessionId: string, chromeVersion: string, readyMs: number}, now?: number}} [opts]
 * @returns {string}
 */
export function buildListHtml(list, { lang = 'en', proof, now = Date.now() } = {}) {
  const l = safeLang(lang);
  const rtl = l === 'ar';
  const brand = list.brand ?? { logo: null, font: null };
  const names = { someone: fixedReply('listSomeone', l) };
  const heading = fixedReply('listHeading', l);
  const title = (list.homeName ?? '').trim() || fixedReply('listHomeName', l);
  const noPlace = fixedReply('listNoPlace', l);

  const sections = groupByPlace(list.items, l)
    .map((g) => {
      const cards = g.cards
        .map((card) => {
          const pic = card.photo ? `<div class="pic"><img src="${esc(card.photo)}" alt=""></div>` : '';
          return `<li class="card">${pic}<div class="body">${card.entries.map((e) => entryHtml(e, l, names, now)).join('')}</div></li>`;
        })
        .join('');
      return `<section class="place"><h2 dir="auto"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="${PIN_PATH}"/><circle cx="12" cy="8.7" r="1.6"/><path d="M4 21h16"/></svg><bdi>${esc(g.place || noPlace)}</bdi></h2><ul>${cards}</ul></section>`;
    })
    .join('\n');

  const secs = proof ? (Math.max(0, Number(proof.readyMs) || 0) / 1000).toFixed(1) : '';
  // Letters, digits and . _ - only; a left-to-right isolate keeps the id readable inside an Arabic line.
  const clean = (v) => `\u2066${String(v ?? '').replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80)}\u2069`;
  const footer = proof
    ? `<tfoot><tr><td><div class="proof"><b>${esc(fixedReply('listFooter', l))}</b><br><bdi dir="auto">${esc(fixedReply('listFooterProof', l, clean(proof.sessionId), clean(proof.chromeVersion), secs))}</bdi></div></td></tr></tfoot>`
    : '';
  const omitted = list.omittedPhotos > 0 ? `<p class="note">${esc(fixedReply('listPhotosOmitted', l, list.omittedPhotos))}</p>` : '';
  const counts = fixedReply('listCounts', l, list.counts.items, list.counts.places, list.counts.photos);

  return `<!DOCTYPE html>
<html lang="${l}" dir="${rtl ? 'rtl' : 'ltr'}">
<head>
<meta charset="utf-8">
<title>${esc(`${heading} - ${title}`)}</title>
<style>${CSS(brand.font)}</style>
</head>
<body>
<table class="sheet">
<tbody><tr><td>
<header class="top">${brand.logo ? `<img class="logo" src="${brand.logo}" alt="Where'd We Put It?">` : `<span class="kicker">Where'd We Put It?</span>`}<span class="kicker">${esc(heading)}</span></header>
<h1 dir="auto"><bdi>${esc(title)}</bdi></h1>
<p class="sub">${esc(formatDate(now, l))} &middot; ${esc(counts)}</p>
${sections}
${omitted}
</td></tr></tbody>
${footer}
</table>
</body>
</html>
`;
}
