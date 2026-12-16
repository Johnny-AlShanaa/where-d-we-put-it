// The picture of a home: "show me the house". The drawn house of the map page (public/house-picture.html) with every
// saved thing hanging in its room, taken by headless Chrome inside a fresh Luxor sandbox (src/luxor.js, renderPicture),
// never here. Three ways in, one path: the chat ("show me the house"), and the live run on the front page
// (POST /api/demo/house, src/house-api.js). This file collects the data, puts it into the page, checks what must be
// true before a sandbox is started (a Luxor key and snapshot, something saved, the limits) and has it drawn.
//
// What goes in: the home's name (or none), the date, and per thing its name, its place, who has it when it is lent
// and how many there are. What never goes in: any thing that is kept secret from somebody at home (not even for the
// member who keeps it: a picture is passed around), ids, phone numbers, the names of members (only who holds a lent
// thing), photos.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHome } from './core/homes.js';
import { EXPORT_LIMIT, listForExport } from './core/items.js';
import { SUPPORTED_LANGS } from './lang.js';
import { createDailyBudget, createReserver, parseDailyCap } from './home-export.js';
import { LuxorError, pictureConfigured, renderPictureInSandbox } from './luxor.js';

export const HOUSE_SIZE = Object.freeze({ width: 1080, height: 1350 });
export const HOUSE_PER_HOME_HOUR = 6;
export const DEMO_HOUSE_PER_SESSION_HOUR = 3;
export const DEMO_HOUSE_PER_IP_HOUR = 12;
export const DEFAULT_HOUSE_DAILY_CAP = 200;
const HOUR_MS = 60 * 60 * 1000;
const MAX_TITLE_CHARS = 80;

const PAGE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public', 'house-picture.html');
/** The place in the page where the data goes. It must be in the page exactly once. */
export const HOUSE_MARKER = '/*HOUSE_DATA*/null';

/** LUXOR_HOUSE_DAILY_CAP: a whole number of 0 or more, else the default. 0 switches the pictures off. */
export const parseHouseDailyCap = (value) => parseDailyCap(value, DEFAULT_HOUSE_DAILY_CAP);

/**
 * The data of the picture: the home's things as the page draws them. Built on listForExport, so no secret thing is in it.
 * @param {object} db
 * @param {string} homeId
 * @param {{lang?: string, now?: number}} [opts] lang: the language of the page's own words (en, ar, de, es, fr)
 * @returns {{title: string | null, lang: string, date: string, items: {name: string, place: string, held_by: string | null, count: number | null}[]}}
 */
export function collectHouse(db, homeId, { lang = 'en', now = Date.now() } = {}) {
  const name = String(getHome(db, homeId)?.name ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE_CHARS);
  return {
    title: name || null,
    lang: SUPPORTED_LANGS.includes(lang) ? lang : 'en',
    date: new Date(now).toISOString().slice(0, 10),
    items: listForExport(db, homeId, EXPORT_LIMIT, now).map((r) => ({
      name: String(r.name ?? ''),
      place: String(r.place ?? '').replace(/\s+/g, ' ').trim(),
      held_by: r.held_by ? String(r.held_by) : null,
      count: Number.isInteger(r.count) ? r.count : null,
    })),
  };
}

/** JSON that is safe inside a script element: "</script>", "<!--" and the two line separators cannot end or break it. */
export const scriptJson = (value) =>
  JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');

let pageText = null;
/** The page (read once). It has the marker exactly once, or this throws: a page that cannot take the data is never drawn. */
function housePage() {
  pageText ??= readFileSync(PAGE_FILE, 'utf8');
  return pageText;
}

/**
 * The document the sandbox draws: public/house-picture.html with the data in place of the marker.
 * @param {ReturnType<typeof collectHouse>} house
 * @param {{page?: string}} [opts] page: another page (tests)
 * @returns {string}
 */
export function buildHouseDocument(house, { page = housePage() } = {}) {
  const at = page.indexOf(HOUSE_MARKER);
  if (at < 0 || page.indexOf(HOUSE_MARKER, at + 1) >= 0) throw new Error(`the house page must have ${HOUSE_MARKER} exactly once`);
  // Cut and join, never String.replace: the data may hold "$&" and the like.
  return page.slice(0, at) + scriptJson(house) + page.slice(at + HOUSE_MARKER.length);
}

/**
 * The maker of the pictures, with its own limits (one per home, per web session and per address, and a daily cap of the
 * whole app) the way the exporter of the home list has.
 * @param {{render?: Function, configured?: () => boolean, budget?: ReturnType<typeof createDailyBudget>,
 *   limits?: Record<string, {limit: number, windowMs?: number}>, now?: () => number, page?: string}} [opts]
 *   render and configured are injected in tests. A budget of cap 0 switches the maker off (configured() is false).
 */
export function createHouseMaker({
  render = renderPictureInSandbox,
  configured = () => pictureConfigured(),
  budget = createDailyBudget({ cap: parseHouseDailyCap(process.env.LUXOR_HOUSE_DAILY_CAP) }),
  limits = { home: { limit: HOUSE_PER_HOME_HOUR, windowMs: HOUR_MS } },
  now = Date.now,
  page,
} = {}) {
  const { reserve } = createReserver({ budget, limits, now });
  const ready = () => Boolean(configured()) && budget.cap > 0;

  return {
    configured: ready,
    budget,
    /**
     * Begin a picture. Synchronous checks first; the work itself is `run()`.
     * @param {object} db the database the home lives in
     * @param {{homeId: string, lang?: string, keys?: Record<string, string>}} job
     * @returns {{ok: false, reason: 'not_configured' | 'empty'} |
     *   {ok: false, reason: 'limit', scope: string, retryAfterSec: number} |
     *   {ok: true, items: number, cancel: () => void,
     *    run: (hooks?: {onStep?: Function, onPicture?: Function, signal?: AbortSignal}) =>
     *      Promise<{image: Uint8Array, mime: string, width: number, height: number, proof: object, items: number}>}}
     *   run() throws a LuxorError (BUSY, TIMEOUT, RENDER_FAILED, NOT_CONFIGURED, ABORTED).
     */
    start(db, { homeId, lang = 'en', keys = {} }) {
      if (!ready()) return { ok: false, reason: 'not_configured' };
      const house = collectHouse(db, homeId, { lang, now: now() });
      if (house.items.length === 0) return { ok: false, reason: 'empty' };
      const slot = reserve(keys);
      if (!slot.ok) return { ok: false, reason: 'limit', scope: slot.scope, retryAfterSec: slot.retryAfterSec };
      let settled = false; // run() or cancel() happened
      return {
        ok: true,
        items: house.items.length,
        /** Give the picture back when it will not be made after all (no sandbox was started for it). */
        cancel() {
          if (settled) return;
          settled = true;
          slot.give();
        },
        async run({ onStep, onPicture, signal } = {}) {
          settled = true;
          let html;
          try {
            html = buildHouseDocument(house, { page });
          } catch (err) {
            slot.give(); // nothing was started
            throw new LuxorError('RENDER_FAILED', 'the house page could not be used', { cause: err, step: 'input' });
          }
          try {
            const out = await render({ html, ...HOUSE_SIZE, onStep, onPicture, signal });
            return { ...out, items: house.items.length };
          } catch (err) {
            // No sandbox was started: the picture is given back. Anything else used the credits.
            if (err?.code === 'BUSY' || err?.code === 'NOT_CONFIGURED') slot.give();
            throw err;
          }
        },
      };
    },
  };
}
