// The web sandbox behind POST /api/brain (only on when DEMO_API=1): the same brain and the same agent
// as iMessage, but with no phone, no Linq and no real home.
//
// Separation is physical, not a flag: demo homes live in their own in-memory database. A real
// sender can never reach one (a demo JOIN code does not exist in the real database), and a web
// visitor can never reach a real home (a real JOIN code does not exist here). Demo turns are never
// written to the public turns mirror and never counted as users: this module imports neither.
import crypto from 'node:crypto';
import { openDb, transaction } from './store.js';
import { seal } from './core/crypto.js';
import { createHomeFor, deleteHome, getMemberBySender } from './core/homes.js';
import { contactHint } from './core/invites.js';
import { insertRequest, JOIN_TTL_MS, LOCK_MS } from './core/joins.js';
import { addItems, undoGroup } from './core/items.js';
import { asksForHouseIn } from './core/house-ask.js';
import { handleInbound, HELP_RE, isDashboardCommand, parseJoin } from './agent.js';
import { seedSampleMove } from './demo-move.js';
import { hasMove } from './core/move.js';

export const SESSION_RE = /^[A-Za-z0-9_-]{8,40}$/;
export const DEMO_HOME_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DEMO_HOMES = 500;
export const MAX_DEMO_TEXT = 1000;
const PURGE_EVERY_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export const DEMO_HELP =
  `I'm your home's shared memory. Tell me where you put something ("the bike pump is on the second shelf in the garage") ` +
  `or ask where it is ("where are the Christmas lights?"). You can also number your boxes ("box 7 is in the garage, it has a tent"), ` +
  `say who has a thing ("I lent the drill to Sam"), ask what you can cook with the food you have, or ask for a list of everything. ` +
  `This sample home already has a few things saved. ` +
  `Photos and voice messages work in iMessage. ` +
  `Made a mistake? Say so in your own words and I'll undo it.`;
export const DEMO_NO_JOIN =
  "Joining a home needs the owner's approval: the owner gets a one-time code on their own phone and gives it to you. That works over iMessage, with a second phone. This web sandbox is a single home, so just ask me about it.";
export const DEMO_DASHBOARD =
  'The owner dashboard opens from a one-time link that is texted to the home owner. For this sample home, open it without a phone at /home?demo=1';
// "ok" or "thanks" gets no reply over iMessage. The web page needs something to show, so it gets a thumbs up.
export const DEMO_ACK = '\u{1F44D}';
export const DEMO_EXPORT =
  'Over iMessage I send the whole home list as a PDF, made in an isolated Luxor sandbox. For this sample home, open the sample dashboard at /home?demo=1 and press the Download button in the Things section.';

// "Show me the house" has no chat to send a picture to here: the visitor is pointed to the live run on the same page.
export const DEMO_HOUSE =
  'Over iMessage I draw your house and send you the picture. On this page, press "Draw this house" below and watch a real machine do it.';

/** Realistic items, no photos, across places and languages, with some food so "what can I cook?" has an answer. daysAgo spreads the dates. */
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
  { place: 'kitchen, pantry', daysAgo: 2, items: [
    { name: 'Flour', description: '', tags: ['flour', 'baking', 'food'], seasonal: null },
    { name: 'Spaghetti', description: '', tags: ['spaghetti', 'pasta', 'food'], seasonal: null },
    { name: 'Canned tomatoes', description: '', tags: ['tomatoes', 'cans', 'food'], seasonal: null, count: 3 },
  ] },
  { place: 'kitchen, fridge', daysAgo: 1, items: [
    { name: 'Eggs', description: '', tags: ['eggs', 'food'], seasonal: null, count: 6 },
    { name: 'Cheddar cheese', description: '', tags: ['cheese', 'food'], seasonal: null },
    { name: 'Spinach', description: '', tags: ['spinach', 'vegetables', 'food'], seasonal: null },
    { name: 'Milk', description: '', tags: ['milk', 'food'], seasonal: null, count: 0 },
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
 *   voiceOn: whether voice messages work over iMessage on this server (told to the brain when a visitor asks).
 *   db defaults to a fresh in-memory database, which nothing else in the process holds.
 */
export function createDemoSandbox({ brain, now = Date.now, db = openDb(':memory:'), ttlMs = DEMO_HOME_TTL_MS, maxHomes = MAX_DEMO_HOMES, voiceOn = false }) {
  const salt = crypto.randomBytes(16);
  const hash = (sender) => crypto.createHmac('sha256', salt).update(String(sender)).digest('hex');
  // The sandbox never makes a dashboard token: when the brain reads a message as a request for the dashboard
  // (the free wording of the command word), the visitor gets the same note as for the word itself. The
  // home list PDF is not made from the chat box either (there is no chat to send it to later): the visitor
  // is pointed to the button of the sample dashboard, which has its own limits.
  const sandboxBrain = {
    think: async (input) => {
      const decision = await brain.think(input);
      const types = decision?.actions?.map?.((a) => a?.type) ?? [];
      if (types.includes('dashboard_link')) return { ...decision, actions: [{ type: 'none' }], show_photos: [], reply: DEMO_DASHBOARD };
      if (types.includes('export_list')) return { ...decision, actions: [{ type: 'none' }], show_photos: [], reply: DEMO_EXPORT };
      if (types.includes('invite_help')) return { ...decision, actions: [{ type: 'none' }], show_photos: [], reply: DEMO_NO_JOIN };
      return decision;
    },
  };
  const deps = { db, brain: sandboxBrain, media: NO_PHOTOS, hash, now, uploadsEnabled: false, voiceOn };
  const busy = new Map(); // sender hash -> requests in flight: that home is not purged under them
  let lastPurge = 0;
  const moveSeeded = new Set(); // the homes whose sample move was made

  /** Seed one demo home (about eight items). The seed is not an action: "undo" never reverts it. */
  function seed(home, member) {
    const t = now();
    const group = undoGroup(); // never committed, so no undo step exists
    for (const entry of SEED) {
      const at = t - entry.daysAgo * DAY_MS;
      addItems(db, { home, member, place: entry.place, items: entry.items, undo: group, now: at });
    }
  }

  /**
   * The people side of the sample home, so the dashboard has every state to show: a second member with
   * a default language, one invite, and join requests that are pending, expired and locked. Nobody is
   * behind them (no phone, no chat): deciding on a request only changes its state.
   */
  function seedPeople(home) {
    const t = now();
    const fake = (name) => hash(`sample:${home.id}:${name}`);
    db.prepare(
      `INSERT INTO members (id, home_id, sender_hash, chat_id, display_name, role, lang, preferred_lang, hint, joined_at, number)
       VALUES (?, ?, ?, NULL, ?, 'member', 'de', 'de', ?, ?, 2)`,
    ).run(crypto.randomUUID(), home.id, fake('member'), seal(db, 'members.display_name', 'Anna'), seal(db, 'members.hint', '***42'), t - 5 * DAY_MS);
    db.prepare('INSERT INTO invites (home_id, sender_hash, lang, name, hint, created_at) VALUES (?, ?, ?, ?, ?, ?)').run(
      home.id, fake('invite'), 'es', seal(db, 'invites.name', 'Grandpa'), seal(db, 'invites.hint', '***07'), t - 2 * DAY_MS,
    );
    const request = (name, hint, extra) => insertRequest(db, { homeId: home.id, senderHash: fake(name), hint, pin: '0000', ...extra });
    request('pending', '***31', { createdAt: t, expiresAt: t + JOIN_TTL_MS });
    request('expired', '***58', { createdAt: t - 40 * 60 * 1000, expiresAt: t - 25 * 60 * 1000, status: 'expired', resolvedAt: t - 25 * 60 * 1000 });
    request('locked', '***73', { createdAt: t - 20 * 60 * 1000, expiresAt: t - 5 * 60 * 1000, status: 'locked', attempts: 3, cooldownUntil: t + LOCK_MS - 20 * 60 * 1000, resolvedAt: t - 10 * 60 * 1000 });
  }

  function ensureHome(senderHashValue, hint = null) {
    const exists = db.prepare('SELECT 1 AS found FROM members WHERE sender_hash = ?').get(senderHashValue);
    if (exists) return;
    transaction(db, () => {
      const { home, member } = createHomeFor(db, { senderHash: senderHashValue, lang: 'en', hint, now: now() });
      seed(home.id, member.id);
      seedPeople(home);
    });
  }

  /** Delete demo homes older than ttlMs, and the oldest ones beyond maxHomes. Cheap, throttled. */
  function purge({ force = false } = {}) {
    const t = now();
    if (!force && t - lastPurge < PURGE_EVERY_MS) return 0;
    lastPurge = t;
    // A home with someone mid-request is left alone, however many members it has.
    const all = db
      .prepare(
        `SELECT h.id AS id, h.created_at AS created, m.sender_hash AS sender
         FROM homes h LEFT JOIN members m ON m.home_id = h.id ORDER BY h.created_at`,
      )
      .all();
    const inUse = new Set(all.filter((r) => busy.has(r.sender)).map((r) => r.id));
    const seen = new Set();
    const rows = all.filter((r) => !inUse.has(r.id) && !seen.has(r.id) && seen.add(r.id));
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

  /** The sample home of a web session (made on first use) and its owner: what the demo dashboard works on. */
  function homeFor(session) {
    purge();
    const sender = demoSender(session);
    const senderHashValue = hash(sender);
    ensureHome(senderHashValue, contactHint(sender));
    const member = getMemberBySender(db, senderHashValue);
    return { homeId: member.home_id, memberId: member.id };
  }

  return {
    db,
    purge,
    hash,
    now,
    homeFor,
    /** Start the session's sample home over: items, people, requests, all as new. */
    reset(session) {
      const { homeId } = homeFor(session);
      deleteHome(db, homeId);
      return homeFor(session);
    },
    /** The sample request that waits for an answer never runs out in the sandbox: it is renewed when it did. */
    renewSamples(homeId) {
      const t = now();
      db.prepare(`UPDATE join_requests SET created_at = ?, expires_at = ? WHERE home_id = ? AND status = 'pending' AND expires_at <= ?`).run(t, t + JOIN_TTL_MS, homeId, t);
    },
    homeCount: () => db.prepare('SELECT COUNT(*) AS n FROM homes').get().n,

    /**
     * The sample move (eight boxes) of a home, made the first time its move page is read and never before. Once is once: a
     * move that was ended on the page does not come back (`moveSeeded` is in memory, like the sample home itself).
     */
    seedMove(homeId, ownerId) {
      if (moveSeeded.has(homeId)) return;
      if (moveSeeded.size > 4 * maxHomes) for (const id of moveSeeded) if (!db.prepare('SELECT 1 AS found FROM homes WHERE id = ?').get(id)) moveSeeded.delete(id);
      moveSeeded.add(homeId);
      if (hasMove(db, homeId)) return;
      const people = db.prepare('SELECT id, display_name FROM members WHERE home_id = ?').all(homeId); // display_name is sealed with a data key: look in code
      transaction(db, () => seedSampleMove(db, { homeId, ownerId, annaId: people.find((m) => m.display_name === 'Anna')?.id ?? null, now: now() }));
    },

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

      ensureHome(senderHashValue, contactHint(sender));
      if (!clean || HELP_RE.test(clean)) return { reply: DEMO_HELP, photos: [] };
      if (parseJoin(clean) !== null) return { reply: DEMO_NO_JOIN, photos: [] };
      if (isDashboardCommand(clean)) return { reply: DEMO_DASHBOARD, photos: [] };
      const visitor = getMemberBySender(db, senderHashValue);
      if (visitor && asksForHouseIn(db, visitor.home_id, visitor.id, clean, now())) return { reply: DEMO_HOUSE, photos: [] };

      busy.set(senderHashValue, (busy.get(senderHashValue) ?? 0) + 1);
      try {
        const result = await handleInbound(
          { eventId: undefined, chatId: undefined, isGroup: false, sender, service: 'web', text: clean, media: [] },
          deps,
        );
        return { reply: result ? result.summary : DEMO_ACK, photos: [] };
      } finally {
        const left = busy.get(senderHashValue) - 1;
        if (left > 0) busy.set(senderHashValue, left);
        else busy.delete(senderHashValue);
      }
    },
  };
}
