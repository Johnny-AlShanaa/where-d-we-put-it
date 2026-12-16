// The home list as a PDF: one path for the iMessage request and the two web buttons (the owner's dashboard
// and the sample home). It checks what must be true before a sandbox is started (a Luxor key, something
// saved, the limits), then collects the home's data, builds the document and has it rendered in a Luxor
// sandbox (src/luxor.js). Nothing is rendered or faked here.
//
// Limits protect the sandbox credits: each caller has its own windows (the real home: 3 lists per hour;
// the sample home: 2 per web session and a few per address), and the whole app has a daily cap
// (LUXOR_DAILY_CAP, default 100 lists per UTC day). A list counts when it is accepted, and is given back
// only when no sandbox was started for it (all places taken, or no key).
import { countItems } from './core/items.js';
import { buildListHtml, collectHomeList, listFileName } from './home-list.js';
import { luxorConfigured, renderPdfInSandbox } from './luxor.js';

export const HOME_LISTS_PER_HOUR = 3;
export const DEMO_LISTS_PER_SESSION_HOUR = 2;
export const DEMO_LISTS_PER_IP_HOUR = 6;
export const DEFAULT_DAILY_CAP = 100;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/** LUXOR_DAILY_CAP: a whole number of 0 or more, else the default. */
export function parseDailyCap(value, fallback = DEFAULT_DAILY_CAP) {
  const text = String(value ?? '').trim();
  return /^\d{1,6}$/.test(text) ? Number(text) : fallback;
}

/** `cap` lists per UTC day for the whole app. */
export function createDailyBudget({ cap = DEFAULT_DAILY_CAP, now = Date.now } = {}) {
  let day = utcDay(now());
  let used = 0;
  const roll = () => {
    const today = utcDay(now());
    if (today !== day) {
      day = today;
      used = 0;
    }
  };
  return {
    cap,
    get used() {
      roll();
      return used;
    },
    /** @returns {{ok: true} | {ok: false, retryAfterSec: number}} */
    take() {
      roll();
      if (used >= cap) {
        const t = now();
        return { ok: false, retryAfterSec: Math.max(1, Math.ceil((Date.parse(`${day}T00:00:00Z`) + DAY_MS - t) / 1000)) };
      }
      used++;
      return { ok: true };
    },
    give() {
      roll();
      if (used > 0) used--;
    },
  };
}

/**
 * The limits of one kind of job: a window per caller key ("home", "session", "ip") and the daily budget of the whole
 * app. `reserve(keys)` checks every limit that has a key in `keys`, then counts the job on all of them (nothing is
 * counted when one says no); `give()` hands it back. The home list and the picture of the house each have their own.
 * @param {{budget?: ReturnType<typeof createDailyBudget>, limits?: Record<string, {limit: number, windowMs?: number}>,
 *   now?: () => number}} [opts]
 * @returns {{reserve: (keys?: Record<string, string>) =>
 *   {ok: false, scope: string, retryAfterSec: number} | {ok: true, give: () => void}}}
 */
export function createReserver({ budget = createDailyBudget(), limits = { home: { limit: HOME_LISTS_PER_HOUR, windowMs: HOUR_MS } }, now = Date.now } = {}) {
  const hits = new Map(); // "scope:key" -> times (ms) of accepted jobs

  const slotKey = (scope, key) => `${scope}:${String(key).slice(0, 80)}`;
  const recent = (id, windowMs, t) => (hits.get(id) ?? []).filter((x) => t - x < windowMs);

  return {
    reserve(keys) {
      const t = now();
      const ids = [];
      for (const [scope, rule] of Object.entries(limits)) {
        const key = keys?.[scope];
        if (key === undefined || key === null || key === '') continue;
        const id = slotKey(scope, key);
        const windowMs = rule.windowMs ?? HOUR_MS;
        const times = recent(id, windowMs, t);
        if (times.length >= rule.limit) {
          return { ok: false, scope, retryAfterSec: Math.max(1, Math.ceil((times[0] + windowMs - t) / 1000)) };
        }
        ids.push([id, windowMs]);
      }
      const day = budget.take();
      if (!day.ok) return { ok: false, scope: 'day', retryAfterSec: day.retryAfterSec };
      for (const [id, windowMs] of ids) hits.set(id, [...recent(id, windowMs, t), t]);
      if (hits.size > 2000) for (const [id, times] of hits) if (times.every((x) => t - x >= HOUR_MS)) hits.delete(id);
      return {
        ok: true,
        give() {
          for (const [id] of ids) {
            const times = hits.get(id) ?? [];
            times.pop();
            hits.set(id, times);
          }
          budget.give();
        },
      };
    },
  };
}

/**
 * @param {{render?: Function, configured?: () => boolean, budget?: ReturnType<typeof createDailyBudget>,
 *   limits?: Record<string, {limit: number, windowMs?: number}>, now?: () => number}} [opts]
 *   limits: one entry per kind of caller key ("home", "session", "ip"); start() is given the keys of
 *   this call and every one that has a limit here is checked. render and configured are injected in tests.
 */
export function createHomeExporter({
  render = renderPdfInSandbox,
  configured = () => luxorConfigured(),
  budget = createDailyBudget(),
  limits = { home: { limit: HOME_LISTS_PER_HOUR, windowMs: HOUR_MS } },
  now = Date.now,
} = {}) {
  const { reserve } = createReserver({ budget, limits, now });

  return {
    configured: () => Boolean(configured()),
    budget,
    /**
     * Begin a list. Synchronous checks first; the work itself is `run()`.
     * @param {object} db the database the home lives in
     * @param {{homeId: string, lang?: string, dataDir?: string, keys?: Record<string, string>}} job
     * @returns {{ok: false, reason: 'not_configured' | 'empty'} |
     *   {ok: false, reason: 'limit', scope: string, retryAfterSec: number} |
     *   {ok: true, items: number, run: () => Promise<{pdf: Uint8Array, proof: object, filename: string, counts: object}>}}
     *   run() throws a LuxorError (BUSY, TIMEOUT, RENDER_FAILED, NOT_CONFIGURED).
     */
    start(db, { homeId, lang = 'en', dataDir, keys = {} }) {
      if (!configured()) return { ok: false, reason: 'not_configured' };
      // null viewer: what is counted is what the list will hold, which has no secret in it (a printed list is passed around)
      const items = countItems(db, homeId, null);
      if (items === 0) return { ok: false, reason: 'empty' };
      const slot = reserve(keys);
      if (!slot.ok) return { ok: false, reason: 'limit', scope: slot.scope, retryAfterSec: slot.retryAfterSec };
      let settled = false; // run() or cancel() happened
      return {
        ok: true,
        items,
        /** Give the list back when it will not be made after all (no sandbox was started for it). */
        cancel() {
          if (settled) return;
          settled = true;
          slot.give();
        },
        async run() {
          settled = true;
          try {
            const list = await collectHomeList(db, homeId, { dataDir });
            const at = now();
            const out = await render({
              html: (proof) => buildListHtml(list, { lang, proof, now: at }),
              files: list.files,
              optimizeImages: list.files.length > 0,
            });
            return { pdf: out.pdf, proof: out.proof, filename: listFileName(at), counts: list.counts };
          } catch (err) {
            // No sandbox was started: the list is given back. Anything else used the credits.
            if (err?.code === 'BUSY' || err?.code === 'NOT_CONFIGURED') slot.give();
            throw err;
          }
        },
      };
    },
  };
}
