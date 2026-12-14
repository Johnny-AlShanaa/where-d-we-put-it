// The web sandbox behind POST /api/brain (only on when DEMO_API=1): the same brain and the same agent
// as iMessage, but with no phone, no Linq and no real home.
//
// Separation is physical, not a flag: demo homes live in their own in-memory database. A real
// sender can never reach one (a demo JOIN code does not exist in the real database), and a web
// visitor can never reach a real home (a real JOIN code does not exist here). Demo turns are never
// written to the public turns mirror and never counted as users: this module imports neither.
import crypto from 'node:crypto';
import { openDb, transaction } from './store.js';
import { createHomeFor, deleteHome } from './core/homes.js';
import { addItems, undoGroup } from './core/items.js';
import { handleInbound, HELP_RE, parseJoin } from './agent.js';

export const SESSION_RE = /^[A-Za-z0-9_-]{8,40}$/;
export const DEMO_HOME_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DEMO_HOMES = 500;
export const MAX_DEMO_TEXT = 1000;
const PURGE_EVERY_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEMO_HELP =
  `I'm a home's shared memory. Tell me where you put something ("the bike pump is on the second shelf in the garage") ` +
  `or ask where it is ("where are the Christmas lights?"). This sandbox home already has a few things saved, in English and German. ` +
  `Made a mistake? Say so in your own words and I'll undo it.`;
export const DEMO_NO_JOIN =
  'Joining a home works over iMessage. This web sandbox is a single home, so just ask me about it.';

/** About eight realistic items, no photos, across places and languages. daysAgo spreads the dates. */
export const SEED = [
  { place: 'garage, top shelf', daysAgo: 21, items: [
    { name: 'Christmas lights', description: 'warm white string lights in a blue box', tags: ['christmas', 'lights', 'tree lights', 'decoration'], seasonal: 'christmas' },
  ] },
  { place: 'attic, box 2', daysAgo: 20, items: [
    { name: 'Advent wreath', description: '', tags: ['christmas', 'advent', 'wreath', 'decoration'], seasonal: 'christmas' },
    { name: 'Nativity set', description: 'wooden figures', tags: ['christmas', 'nativity', 'crib', 'decoration'], seasonal: 'christmas' },
  ] },
  { place: 'Dachboden, Kiste 3', daysAgo: 19, items: [
    { name: 'Weihnachtsschmuck', description: 'Kugeln und Sterne', tags: ['christmas', 'decorations', 'baubles', 'weihnachten'], seasonal: 'christmas' },
  ] },
  { place: 'desk, top drawer', daysAgo: 14, items: [
    { name: 'Passports', description: 'the whole family', tags: ['passports', 'documents', 'travel'], seasonal: null },
  ] },
  { place: 'basement, red toolbox', daysAgo: 9, items: [
    { name: 'Cordless drill', description: 'with two batteries', tags: ['drill', 'tool', 'bohrmaschine'], seasonal: null },
  ] },
  { place: 'hall closet', daysAgo: 6, items: [
    { name: 'Winter jackets', description: '', tags: ['jackets', 'coats', 'clothes', 'winter'], seasonal: 'winter' },
  ] },
  { place: 'kitchen, jar on the fridge', daysAgo: 3, items: [
    { name: 'Spare keys', description: 'front door and garage', tags: ['keys', 'spare keys'], seasonal: null },
  ] },
];

/** The agent's media dependency for a world without photos: nothing is ever stored or sent. */
const NO_PHOTOS = {
  saveInbound: async () => {
    throw new Error('the web sandbox has no photos');
  },
  loadForModel: async () => {
    throw new Error('the web sandbox has no photos');
  },
  toOutboundPart: async () => null,
};

/** The sender id behind a session: valid ids get their own home, everything else shares `demo:anon`. */
export function demoSender(session) {
  return typeof session === 'string' && SESSION_RE.test(session) ? `demo:${session}` : 'demo:anon';
}

/**
 * @param {{brain: {think: Function}, now?: () => number, db?: object, ttlMs?: number, maxHomes?: number}} opts
 *   db defaults to a fresh in-memory database, which nothing else in the process holds.
 */
export function createDemoSandbox({ brain, now = Date.now, db = openDb(':memory:'), ttlMs = DEMO_HOME_TTL_MS, maxHomes = MAX_DEMO_HOMES }) {
  const salt = crypto.randomBytes(16);
  const hash = (sender) => crypto.createHmac('sha256', salt).update(String(sender)).digest('hex');
  const deps = { db, brain, media: NO_PHOTOS, hash, now, uploadsEnabled: false };
  const busy = new Map(); // sender hash -> requests in flight: that home is not purged under them
  let lastPurge = 0;

  /** Seed one demo home (about eight items). The seed is not an action: "undo" never reverts it. */
  function seed(home, member) {
    const t = now();
    const group = undoGroup(); // never committed, so no undo step exists
    for (const entry of SEED) {
      const at = t - entry.daysAgo * DAY_MS;
      addItems(db, { home, member, place: entry.place, items: entry.items, undo: group, now: at });
    }
  }

  function ensureHome(senderHashValue) {
    const exists = db.prepare('SELECT 1 AS found FROM members WHERE sender_hash = ?').get(senderHashValue);
    if (exists) return;
    transaction(db, () => {
      const { home, member } = createHomeFor(db, { senderHash: senderHashValue, lang: 'en', now: now() });
      seed(home.id, member.id);
    });
  }

  /** Delete demo homes older than ttlMs, and the oldest ones beyond maxHomes. Cheap, throttled. */
  function purge({ force = false } = {}) {
    const t = now();
    if (!force && t - lastPurge < PURGE_EVERY_MS) return 0;
    lastPurge = t;
    const rows = db
      .prepare(
        `SELECT h.id AS id, h.created_at AS created, m.sender_hash AS sender
         FROM homes h LEFT JOIN members m ON m.home_id = h.id ORDER BY h.created_at`,
      )
      .all()
      .filter((r) => !busy.has(r.sender));
    const total = db.prepare('SELECT COUNT(*) AS n FROM homes').get().n;
    let excess = Math.max(0, total - maxHomes);
    let removed = 0;
    for (const r of rows) {
      const expired = t - r.created >= ttlMs;
      if (!expired && excess <= 0) break; // rows are oldest first
      deleteHome(db, r.id);
      removed++;
      excess--;
    }
    return removed;
  }

  return {
    db,
    purge,
    homeCount: () => db.prepare('SELECT COUNT(*) AS n FROM homes').get().n,

    /**
     * Answer one web message. Never throws for a normal brain failure: the agent turns it into its
     * "please try again" reply.
     * @returns {Promise<{reply: string, photos: []}>}
     */
    async reply({ text, session } = {}) {
      purge();
      const sender = demoSender(session);
      const senderHashValue = hash(sender);
      const clean = String(text ?? '').trim().slice(0, MAX_DEMO_TEXT);

      ensureHome(senderHashValue);
      if (!clean || HELP_RE.test(clean)) return { reply: DEMO_HELP, photos: [] };
      if (parseJoin(clean) !== null) return { reply: DEMO_NO_JOIN, photos: [] };

      busy.set(senderHashValue, (busy.get(senderHashValue) ?? 0) + 1);
      try {
        const result = await handleInbound(
          { eventId: undefined, chatId: undefined, isGroup: false, sender, service: 'web', text: clean, media: [] },
          deps,
        );
        return { reply: result ? result.summary : '', photos: [] };
      } finally {
        const left = busy.get(senderHashValue) - 1;
        if (left > 0) busy.set(senderHashValue, left);
        else busy.delete(senderHashValue);
      }
    },
  };
}
