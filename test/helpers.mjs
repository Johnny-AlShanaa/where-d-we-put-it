// Shared test helpers: in-memory database, fake brain, fake media. No network, no real data.
import crypto from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { openDb } from '../src/store.js';
import { handleInbound } from '../src/agent.js';

/** A brain double: `next` is a Decision, a function(input) -> Decision, or an Error to throw. */
export function fakeBrain() {
  const brain = {
    calls: [],
    next: { lang: 'en', reply: 'OK', actions: [], show_photos: [] },
    async think(input) {
      brain.calls.push(input);
      const d = typeof brain.next === 'function' ? brain.next(input) : brain.next;
      if (d instanceof Error) throw d;
      return d;
    },
  };
  return brain;
}

/** A media double that writes a tiny file under dataDir/photos/<homeId>/ like the real module will. */
export function fakeMedia({ convert = false, failSave = false, failOutbound = false, nonImage = false, failDocument = false } = {}) {
  const media = {
    convert,
    failSave,
    failOutbound,
    nonImage,
    failDocument,
    documents: [],
    saved: [],
    discarded: [],
    outbound: [],
    async saveInbound(part, { db, homeId, dataDir }) {
      if (media.failSave) throw new Error('download failed');
      const photoId = crypto.randomUUID();
      const dir = path.join(dataDir, 'photos', homeId);
      await mkdir(dir, { recursive: true });
      const file = path.join(dir, `${photoId}.jpg`);
      await writeFile(file, 'fake image bytes');
      media.saved.push({ part, homeId, dataDir, hasDb: Boolean(db), file });
      return { photoId, path: file, mime: part.mime || 'image/jpeg', size: 16, isImage: !media.nonImage };
    },
    async discardSaved(saved) {
      media.discarded.push(saved.photoId);
      await rm(saved.path, { force: true });
    },
    async loadForModel(photoId) {
      if (media.convert) throw Object.assign(new Error('needs conversion'), { code: 'NEEDS_CONVERSION' });
      return { data: Buffer.from('fake image bytes'), mime: 'image/jpeg', photoId };
    },
    async toOutboundPart(photoId) {
      if (media.failOutbound) throw new Error('upload failed');
      media.outbound.push(photoId);
      return { type: 'media', attachment_id: `att_${photoId}` };
    },
    async documentToOutboundPart({ filename, contentType, data }) {
      if (media.failDocument) throw new Error('upload failed');
      media.documents.push({ filename, contentType, data });
      return { type: 'media', attachment_id: `att_doc_${media.documents.length}` };
    },
  };
  return media;
}

/** Fake Linq chat id for a fake sender (never contains the handle itself). */
export const chatIdFor = (sender) => `chat_${String(sender).slice(-1)}`;

/** A whole agent test world: db, brain, media, clock and a `send` helper. */
export async function makeWorld(mediaOptions, { askNames = false } = {}) {
  const db = openDb(':memory:');
  const brain = fakeBrain();
  const media = fakeMedia(mediaOptions);
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'home-memory-test-'));
  const clock = { t: 1_800_000_000_000 };
  // askNames: false keeps the one-line question for a member's name out of the replies the other tests compare exactly.
  const deps = { db, brain, media, dataDir, askNames, now: () => clock.t };
  let n = 0;

  /** send(sender, text, extra) -> reply. Senders are fake handles like '+10000000001'. */
  const send = (sender, text, extra = {}) =>
    handleInbound(
      {
        eventId: `evt_${++n}`,
        chatId: chatIdFor(sender),
        isGroup: false,
        sender,
        service: 'iMessage',
        text,
        media: [],
        ...extra,
      },
      deps,
    );
  const photo = (extra = {}) => ({ media: [{ id: 'm1', url: 'https://cdn.example/p.jpg', mime: 'image/jpeg', size: 16, filename: 'p.jpg', ...extra }] });
  const cleanup = () => rm(dataDir, { recursive: true, force: true });
  return { db, brain, media, deps, dataDir, clock, send, photo, cleanup };
}

// With DATA_KEY (npm run test:encrypted) the chat id, names and places are stored sealed, so SQL cannot filter on
// them. These helpers read the rows (the database hands them back decrypted) and filter here.

/** The member row whose chat id is `chatId`, or undefined. */
export const memberRowByChat = (db, chatId) => db.prepare('SELECT * FROM members').all().find((m) => m.chat_id === chatId);

/** The invite code of the home of the member with this chat id. */
export const homeCodeOfChat = (db, chatId) =>
  db.prepare('SELECT invite_code FROM homes WHERE id = ?').get(memberRowByChat(db, chatId).home_id).invite_code;

/** The item rows named `name` (every column, newest last). */
export const itemRowsNamed = (db, ...names) => db.prepare('SELECT * FROM items ORDER BY rowid').all().filter((i) => names.includes(i.name));

/**
 * Put `joiner` into the home of `owner` the way a person does: JOIN <code>, then the one-time code the
 * owner is sent. Returns the joiner's last reply (the "you're in" text). The owner must already have a home.
 */
export async function joinWithApproval(world, owner, joiner) {
  const code = homeCodeOfChat(world.db, chatIdFor(owner));
  const asked = await world.send(joiner, `JOIN ${code}`);
  const pin = /\b(\d{4})\b/.exec(asked.notify?.[0]?.parts?.[0]?.value ?? '')?.[1];
  if (!pin) throw new Error('the owner was not sent a one-time code');
  return world.send(joiner, pin);
}

/** Linq rule: exactly one text part first, then only media parts. */
export function textThenMedia(reply) {
  const types = reply.parts.map((p) => p.type);
  if (types[0] !== 'text') return false;
  return types.slice(1).every((t) => t === 'media');
}

export const decision = (partial = {}) => ({ lang: 'en', reply: 'OK', actions: [], show_photos: [], ...partial });
