// Shared by the data protection tests: two throwaway keys, one household story that touches every encrypted
// column and a photo, and a scan of the raw bytes on disk. No network, no real data. The keys protect nothing real.
import crypto from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { handleInbound } from '../src/agent.js';
import * as realMedia from '../src/media.js';
import { addInvite } from '../src/core/invites.js';
import { setMemberName } from '../src/core/homes.js';
import { insertTurn, openDb } from '../src/store.js';
import { decision, fakeBrain } from './helpers.mjs';
import { makeJpeg } from './image-fixtures.mjs';

export const KEY_A = 'Twfsmw--pN0ICmlyiqsH89pfKy6AVJE-jLai70Gwjm4';
export const KEY_B = 'daScjuOnG8U-RhDrrLZ8p2tqQlMrcqV8aZoGPHXBFAc';

export const OWNER = { sender: '+4915112345678', chatId: 'chat_secret_4711' };
export const GUEST = { sender: '+4915600000001', chatId: 'chat_guest_hidden' };

/** Every one of these is stored somewhere in the story below, and none may be readable in a protected database. */
export const SEEDS = {
  item: 'Passport',
  place: 'bedroom drawer',
  newPlace: 'kitchen shelf',
  pendingItem: 'Warranty card',
  phoneInText: '+49 151 98765432',
  displayName: 'Fatima Zahra',
  chatId: OWNER.chatId,
  guestChatId: GUEST.chatId,
  inviteName: 'Opa Hans',
  hint: '***78',
  turnText: 'passport in the bedroom drawer',
};
/** A sender number is only ever hashed: it is never in the database, with or without a key. */
export const NEVER_STORED = [OWNER.sender, GUEST.sender];

/** A real (tiny) JPEG with a marker in its comment that stands for the picture itself: the bytes on disk must not show it. */
export const PHOTO_MARKER = 'PHOTO-MARKER-9f3a-private-pixels';
export const JPEG = await makeJpeg({ width: 40, height: 30, comment: PHOTO_MARKER });
export const CDN_URL = 'https://cdn.linqapp.com/attachments/partners/p1/a1/photo.jpg';

/** A fresh temporary folder, removed when the test ends. */
export async function tempDir(t, prefix = 'protect-test-') {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/** Serve the test photo for the CDN address and answer the Linq upload endpoints. Restored by the returned function. */
export function mockNetwork({ uploads = [] } = {}) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    if (u === CDN_URL) return new Response(JPEG, { status: 200 });
    if (u.endsWith('/attachments')) {
      const body = JSON.parse(init.body);
      return Response.json({
        attachment_id: 'att-1',
        upload_url: 'https://uploads.linqapp.com/attachments/att-1?X-Amz-Signature=abc',
        http_method: 'PUT',
        required_headers: { 'Content-Type': body.content_type, 'Content-Length': String(body.size_bytes) },
      });
    }
    if (u.startsWith('https://uploads.linqapp.com/')) {
      uploads.push(Buffer.from(init.body));
      return new Response(null, { status: 200 });
    }
    throw new Error(`unexpected request in a test: ${u}`);
  };
  const realKey = process.env.LINQ_API_KEY;
  process.env.LINQ_API_KEY = 'test-key';
  return () => {
    globalThis.fetch = real;
    if (realKey === undefined) delete process.env.LINQ_API_KEY;
    else process.env.LINQ_API_KEY = realKey;
  };
}

/**
 * Open a database in `dir` with `key` (null: no key), and run one household story through the real agent and
 * core code: an owner with a photo of a passport, a move, an open question, a named member, an invite, a join
 * request from a stranger and one public turn. Returns what a test needs to look at the result.
 */
export async function runStory({ dir, key, uploads }) {
  const file = path.join(dir, 'app.db');
  const db = openDb(file, { dataKey: key });
  const brain = fakeBrain();
  const clock = { t: Date.now() - 60_000 };
  const deps = { db, brain, media: realMedia, dataDir: dir, now: () => clock.t };
  const restore = mockNetwork({ uploads });
  try {
    const send = async (who, text, media = []) => {
      clock.t += 1000;
      return handleInbound({ chatId: who.chatId, sender: who.sender, text, media, isGroup: false }, deps);
    };

    await send(OWNER, 'START');
    const owner = db.prepare("SELECT * FROM members WHERE role = 'owner'").get();
    const home = db.prepare('SELECT * FROM homes WHERE id = ?').get(owner.home_id);
    setMemberName(db, owner.id, SEEDS.displayName);

    brain.next = decision({
      reply: 'Saved.',
      actions: [{ type: 'add_items', place: SEEDS.place, use_photo: true, items: [{ name: SEEDS.item, description: `call Anna on ${SEEDS.phoneInText}`, tags: ['documents'], seasonal: null }] }],
    });
    await send(OWNER, 'passport in the bedroom drawer', [{ url: CDN_URL, mime: 'image/jpeg', size: JPEG.length }]);
    const item = db.prepare('SELECT * FROM items').get();
    const photo = db.prepare('SELECT * FROM photos').get();

    brain.next = decision({ reply: 'Moved.', actions: [{ type: 'move_item', item_id: item.id, new_place: SEEDS.newPlace }] });
    await send(OWNER, 'the passport is on the kitchen shelf now');

    brain.next = decision({ reply: 'Where does it go?', actions: [{ type: 'need_place', items: [{ name: SEEDS.pendingItem }] }] });
    await send(OWNER, 'a warranty card');

    addInvite(db, { homeId: home.id, contact: '+4915555555555', lang: 'de', name: SEEDS.inviteName });
    await send(GUEST, `JOIN ${home.invite_code}`);
    insertTurn(db, { who: 'u_0123456789', direction: 'in', text: SEEDS.turnText, media: 0, public: true });

    return { file, db, dir, owner, home, item, photo, send, brain, deps };
  } finally {
    restore();
  }
}

/** Every file under `dir` (the database, its WAL and the photo folders) with its bytes. */
export async function readAllFiles(dir) {
  const out = [];
  const walk = async (d) => {
    for (const entry of await readdir(d, { withFileTypes: true })) {
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) await walk(full);
      else out.push({ file: full, name: path.relative(dir, full).replaceAll('\\', '/'), bytes: await readFile(full) });
    }
  };
  await walk(dir);
  return out;
}

/** Which of `needles` (strings) appear in any file under `dir`: `[{needle, name}]`. */
export async function findInFiles(dir, needles) {
  const found = [];
  for (const { name, bytes } of await readAllFiles(dir)) {
    for (const needle of needles) if (bytes.includes(Buffer.from(needle, 'utf8'))) found.push({ needle, name });
  }
  return found;
}

export const sha256 = async (file) => crypto.createHash('sha256').update(await readFile(file)).digest('hex');
export const sizeOf = async (file) => (await stat(file)).size;
