// Orchestrator (docs/ARCHITECTURE.md, "Flow"): one inbound message in, one reply out.
// Fixed commands (welcome, JOIN, HELP, YES/NO) never reach the AI. Everything else goes to
// deps.brain.think() once, and the Decision it returns is executed here, in order.
import crypto from 'node:crypto';
import { rm, rmdir } from 'node:fs/promises';
import path from 'node:path';
import { getSecret, transaction } from './store.js';
import {
  createHomeFor,
  getHome,
  getMemberBySender,
  joinHome,
  setMemberChat,
  setMemberLang,
} from './core/homes.js';
import {
  addItems,
  catalog,
  clearPending,
  commitUndo,
  countItems,
  deleteItem,
  forgetAll,
  getPending,
  insertPhoto,
  lastAction,
  moveItem,
  photosForItems,
  places,
  renameItem,
  setPending,
  undoGroup,
  undoLast,
} from './core/items.js';

const ARABIC = /[؀-ۿݐ-ݿ]/;
const LATIN = /[A-Za-z]/;
const MAX_ACTIONS = 20;
const MAX_PHOTOS_BACK = 3;
const MAX_REPLY_CHARS = 2000;

// ---- fixed replies (English and Arabic) ----

const COPY = {
  welcome: {
    en: (code) =>
      `Hi! I'm your home's shared memory. Tell me where you put things, in a sentence or with a photo, and anyone in your home can ask me later: "where are the scissors?"\n\nTo add someone from your home, ask them to text me:\nJOIN ${code}\n\nSend HELP any time.`,
    ar: (code) =>
      `أهلاً! أنا ذاكرة البيت المشتركة. أخبرني أين وضعت أغراضك، بجملة أو بصورة، ويستطيع أي شخص من بيتك أن يسألني لاحقاً: "أين المقص؟"\n\nلإضافة شخص من بيتك، اطلب منه أن يرسل لي:\nJOIN ${code}\n\nأرسل HELP في أي وقت.`,
  },
  welcomeBadCode: {
    en: "I couldn't find that invite code, so I started a new home for you.",
    ar: 'لم أجد رمز الدعوة هذا، لذلك أنشأت لك بيتاً جديداً.',
  },
  welcomePhoto: {
    en: "Your photo wasn't saved. Please send it again and tell me where you put it.",
    ar: 'لم أحفظ صورتك. أرسلها مرة أخرى وأخبرني أين وضعت الغرض.',
  },
  joined: {
    en: "You're in! You can now save things and find them together. Tell me where you put something, or ask me where it is. Send HELP for examples.",
    ar: 'تم الانضمام! صار بإمكانكم حفظ الأغراض والبحث عنها معاً. أخبرني أين وضعت شيئاً، أو اسألني أين هو. أرسل HELP لأمثلة.',
  },
  alreadyIn: {
    en: "You're already in that home.",
    ar: 'أنت في هذا البيت بالفعل.',
  },
  badCode: {
    en: "I couldn't find that invite code. Check it and try again, for example:\nJOIN MAPLE-42",
    ar: 'لم أجد رمز الدعوة هذا. تأكد منه وحاول مرة أخرى، مثلاً:\nJOIN MAPLE-42',
  },
  help: {
    en: (code) =>
      `Here's how I work:\n- Tell me where something is: "scissors are in the kitchen drawer", or send a photo of it.\n- Ask me later: "where are the scissors?" or "what's in the garage?"\n- Fix a mistake: "move the scissors to the shed" or "undo".\n- To add someone from your home, they text me:\nJOIN ${code}\n- Say "forget everything" to wipe the memory (I'll ask first).`,
    ar: (code) =>
      `هكذا أعمل:\n- أخبرني أين شيء ما: "المقص في درج المطبخ"، أو أرسل صورة له.\n- اسألني لاحقاً: "أين المقص؟" أو "ماذا يوجد في المرآب؟"\n- صحح خطأ: "انقل المقص إلى المخزن" أو "تراجع".\n- لإضافة شخص من بيتك، يرسل لي:\nJOIN ${code}\n- قل "انس كل شيء" لمسح الذاكرة (سأسألك أولاً).`,
  },
  tryAgain: {
    en: "Sorry, I couldn't process that just now. Please try again in a moment.",
    ar: 'عذراً، لم أستطع معالجة ذلك الآن. حاول مرة أخرى بعد قليل.',
  },
  photoConvert: {
    en: `I saved your photo but I can't read this photo format yet. Please tell me in words what it shows and where you put it, for example: "scissors, kitchen drawer".`,
    ar: 'حفظت صورتك لكني لا أستطيع قراءة صيغتها بعد. أخبرني بالكلمات ماذا تُظهر وأين وضعته، مثلاً: "المقص، درج المطبخ".',
  },
  photoFailed: {
    en: "Sorry, I couldn't get that photo. Please send it again.",
    ar: 'عذراً، لم أستطع تحميل الصورة. أرسلها مرة أخرى.',
  },
  extraPhotos: {
    en: 'I can only look at one photo per message, so please send the others one at a time.',
    ar: 'أستطيع النظر إلى صورة واحدة فقط في كل رسالة، لذا أرسل الباقي واحدة تلو الأخرى.',
  },
  forgetAsk: {
    en: (n) =>
      `This will permanently delete everything in your home's memory, for everyone (${n} ${n === 1 ? 'item' : 'items'} and all photos). Reply YES to confirm or NO to cancel.`,
    ar: (n) =>
      `سيؤدي هذا إلى حذف كل ما في ذاكرة بيتك نهائياً، للجميع (${n} من الأغراض وكل الصور). أرسل نعم للتأكيد أو لا للإلغاء.`,
  },
  forgotten: {
    en: "Done. Your home's memory is now empty.",
    ar: 'تم. ذاكرة بيتك فارغة الآن.',
  },
  forgetCancelled: {
    en: 'OK, I kept everything.',
    ar: 'حسناً، أبقيت كل شيء.',
  },
  nothingToUndo: {
    en: "There's nothing to undo.",
    ar: 'لا يوجد شيء للتراجع عنه.',
  },
  notFound: {
    en: "I couldn't find that item. Please say it again with the item's name.",
    ar: 'لم أجد ذلك الغرض. أعد المحاولة مع ذكر اسمه.',
  },
  done: { en: 'Done.', ar: 'تم.' },
};

const call = (entry, lang, arg) => {
  const v = entry[lang] ?? entry.en;
  return typeof v === 'function' ? v(arg) : v;
};

/** Arabic script means Arabic, other letters mean English; with no letters, keep the member's language. */
function pickLang(text, member) {
  if (ARABIC.test(text)) return 'ar';
  if (LATIN.test(text)) return 'en';
  return member?.lang === 'ar' ? 'ar' : 'en';
}

const JOIN_RE = /^(?:join|انضمام|انضم)(?:[\s:]+(.*))?$/is;
const CODE_SHAPE = /^[\p{L}]{2,20}(?:[\s_-]?\d{1,3})?$/u; // maple-42, maple 42, maple42, even a bare word
const HELP_RE = /^(?:help|start|activate|menu|\?|مساعدة|ساعدني|ابدأ|ابدا)[\s.!؟?]*$/i;
const YES_RE = /^(?:yes|yep|yeah|y|نعم|ايوه|أيوه|اي|آه)[\s.!؟?]*$/i;
const NO_RE = /^(?:no|nope|n|cancel|لا|كلا|الغاء|إلغاء)[\s.!؟?]*$/i;

/**
 * Returns the typed code ('' if none) when the text is a JOIN command, else null.
 * Sentences such as "join the party" are not commands and go to the brain.
 */
function parseJoin(text) {
  const m = JOIN_RE.exec(text);
  if (!m) return null;
  const code = (m[1] ?? '').trim();
  return code === '' || CODE_SHAPE.test(code) ? code : null;
}

const reply = (value) => ({ parts: [{ type: 'text', value }], summary: value });

// ---- helpers ----

const tails = new Map();
/** One message at a time per sender, so a photo and the text right after it see each other's state. */
function serialize(key, fn) {
  const previous = tails.get(key) ?? Promise.resolve();
  const run = previous.then(fn);
  const tail = run.catch(() => {});
  tails.set(key, tail);
  tail.then(() => {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return run;
}

const hashers = new WeakMap();
/** Default sender -> sender_hash: HMAC-SHA256 with TURNS_SALT (or a salt kept in the database if unset). */
function defaultHasher(db) {
  let h = hashers.get(db);
  if (!h) {
    const salt = process.env.TURNS_SALT || getSecret(db, 'sender_salt');
    h = (sender) => crypto.createHmac('sha256', salt).update(String(sender)).digest('hex');
    hashers.set(db, h);
  }
  return h;
}

const clock = (deps) => (typeof deps.now === 'function' ? deps.now() : (deps.now ?? Date.now()));

/** Delete stored photo files, but only ones that really live under dataDir/photos. */
async function deletePhotoFiles(paths, dataDir) {
  if (!dataDir) return;
  const root = path.resolve(dataDir, 'photos') + path.sep;
  for (const p of paths) {
    try {
      const abs = path.resolve(dataDir, p);
      if (!abs.startsWith(root)) continue;
      await rm(abs, { force: true });
      await rmdir(path.dirname(abs)).catch(() => {});
    } catch (err) {
      console.warn('[agent] could not delete a photo file:', err.code || err.message);
    }
  }
}

// ---- the entry point ----

/**
 * Handle one inbound message.
 * @param {{eventId?: string, chatId?: string, isGroup?: boolean, sender: string, service?: string,
 *          text?: string, media?: {id?: string, url?: string, mime?: string, size?: number, filename?: string}[]}} msg
 *   output of linq.parseInbound
 * @param {{db: object, brain: {think: Function}, media: object, hash?: (sender: string) => string,
 *          dataDir?: string, now?: number | (() => number)}} deps
 * @returns {Promise<{parts: object[], summary: string} | null>} null for group chats
 */
export async function handleInbound(msg, deps) {
  if (!msg || msg.isGroup || !msg.sender) return null;
  return serialize(String(msg.sender), () => processMessage(msg, deps));
}

async function processMessage(msg, deps) {
  const { db } = deps;
  const now = clock(deps);
  const hash = deps.hash ?? defaultHasher(db);
  const senderHash = hash(msg.sender);
  const text = String(msg.text || '').trim();
  const mediaParts = Array.isArray(msg.media) ? msg.media : [];

  // 1. Unknown sender: a new home, a welcome and the invite code (or a direct JOIN).
  let member = getMemberBySender(db, senderHash);
  if (!member) return onboard(db, { msg, senderHash, text, hasMedia: mediaParts.length > 0, now });

  if (msg.chatId && msg.chatId !== member.chat_id) {
    setMemberChat(db, member.id, msg.chatId);
    member = { ...member, chat_id: msg.chatId };
  }
  const home = getHome(db, member.home_id);
  const lang = pickLang(text, member);

  // 2. Commands that never reach the AI.
  let pending = getPending(db, member.id, now);

  if (pending?.kind === 'confirm_forget') {
    if (YES_RE.test(text)) {
      const paths = forgetAll(db, home.id);
      await deletePhotoFiles(paths, deps.dataDir);
      return reply(call(COPY.forgotten, lang));
    }
    clearPending(db, member.id); // NO, or any other message, cancels the question
    pending = null;
    if (NO_RE.test(text)) return reply(call(COPY.forgetCancelled, lang));
  }

  const joinCode = parseJoin(text);
  if (joinCode !== null) {
    const result = joinCode ? joinHome(db, member, joinCode, { now }) : { ok: false };
    if (!result.ok) return reply(call(COPY.badCode, lang));
    return reply(call(result.already ? COPY.alreadyIn : COPY.joined, lang));
  }

  const candidates = mediaParts.filter((m) => !m?.mime || /^image\//i.test(m.mime));
  if (HELP_RE.test(text) || (!text && candidates.length === 0)) {
    return reply(call(COPY.help, lang, home.invite_code));
  }

  // 3. A photo: store it, then make it readable for the model.
  let photoId = null;
  let image;
  let unreadable = false;
  let extraPhotos = 0;
  if (candidates.length > 0) {
    extraPhotos = candidates.length - 1;
    try {
      const saved = await deps.media.saveInbound(candidates[0], { db, homeId: home.id, dataDir: deps.dataDir });
      if (saved && saved.isImage !== false && saved.photoId) {
        insertPhoto(db, { id: saved.photoId, homeId: home.id, path: saved.path, mime: saved.mime, size: saved.size, now });
        photoId = saved.photoId;
        try {
          image = await deps.media.loadForModel(photoId, { db });
        } catch (err) {
          if (err?.code !== 'NEEDS_CONVERSION') throw err;
          unreadable = true;
        }
      }
    } catch (err) {
      console.error('[agent] photo failed:', err.code || err.message);
      return reply(call(COPY.photoFailed, lang));
    }
  }

  if (!text && !photoId) return reply(call(COPY.help, lang, home.invite_code)); // an attachment we cannot use

  if (unreadable && !text) {
    // Keep the photo and wait for a description in words; the next text is saved together with it.
    setPending(db, member.id, 'need_place', { items: pending?.payload?.items ?? [], photoId, photo_unreadable: true }, now);
    return reply(call(COPY.photoConvert, lang));
  }

  // 4. One brain call.
  const input = { text, catalog: catalog(db, home.id), places: places(db, home.id) };
  if (image) input.image = image;
  if (unreadable) {
    input.pending = { kind: 'need_place', payload: { items: pending?.payload?.items ?? [], photoId, photo_unreadable: true } };
  } else if (pending) {
    input.pending = { kind: pending.kind, payload: pending.payload };
  }
  const last = lastAction(db, member.id, home.id);
  if (last) input.lastAction = last;
  if (member.display_name) input.memberName = member.display_name;

  let decision;
  try {
    decision = await deps.brain.think(input);
  } catch (err) {
    console.error('[agent] brain failed:', err.message);
    return reply(call(COPY.tryAgain, lang));
  }

  // 5. Run the actions in order, all or nothing.
  const carriedPhotoId = photoId ?? (typeof pending?.payload?.photoId === 'string' ? pending.payload.photoId : null);
  let outcome;
  try {
    outcome = transaction(db, () => runActions(db, { decision, home, member, photoId: carriedPhotoId, now }));
  } catch (err) {
    console.error('[agent] actions failed:', err.message);
    return reply(call(COPY.tryAgain, lang));
  }

  if (typeof decision?.lang === 'string' && decision.lang && decision.lang !== member.lang) {
    setMemberLang(db, member.id, decision.lang.slice(0, 12));
  }

  // 6. Build the parts: one text part first, then up to 3 photos.
  if (outcome.askForget) {
    return reply(call(COPY.forgetAsk, lang, countItems(db, home.id)));
  }
  if (outcome.applied === 0 && outcome.failure) {
    return reply(call(COPY[outcome.failure], lang));
  }

  let value = typeof decision?.reply === 'string' ? decision.reply.trim().slice(0, MAX_REPLY_CHARS) : '';
  if (!value) value = call(COPY.done, lang);
  if (extraPhotos > 0) value += `\n\n${call(COPY.extraPhotos, lang)}`;

  const parts = [{ type: 'text', value }];
  for (const photo of photosForItems(db, home.id, decision?.show_photos, MAX_PHOTOS_BACK)) {
    try {
      const part = await deps.media.toOutboundPart(photo.photoId, { db });
      if (part && part.type === 'media') parts.push(part);
    } catch (err) {
      console.warn('[agent] could not prepare a photo to send:', err.code || err.message);
    }
  }
  return { parts, summary: value };
}

/** First message of an unknown sender: new home as owner, or straight into a home with JOIN <CODE>. */
function onboard(db, { msg, senderHash, text, hasMedia, now }) {
  const lang = pickLang(text, null);
  return transaction(db, () => {
    const { home, member } = createHomeFor(db, { senderHash, chatId: msg.chatId, lang, now });
    const code = parseJoin(text);
    let intro = '';
    if (code !== null) {
      const result = code ? joinHome(db, member, code, { now }) : { ok: false };
      if (result.ok) return reply(call(COPY.joined, lang));
      intro = `${call(COPY.welcomeBadCode, lang)}\n\n`;
    }
    let value = intro + call(COPY.welcome, lang, home.invite_code);
    if (hasMedia) value += `\n\n${call(COPY.welcomePhoto, lang)}`;
    return reply(value);
  });
}

/**
 * Execute Decision.actions in order. Only items of this home are ever touched; unknown ids are ignored.
 * @returns {{applied: number, failure: string | null, askForget: boolean}}
 */
function runActions(db, { decision, home, member, photoId, now }) {
  const actions = Array.isArray(decision?.actions) ? decision.actions.slice(0, MAX_ACTIONS) : [];
  const undo = undoGroup();
  const ctx = { db, home: home.id, member: member.id, undo, now };
  const out = { applied: 0, failure: null, askForget: false };
  let added = false;
  let askedPlace = false;

  for (const action of actions) {
    switch (action?.type) {
      case 'add_items': {
        const result = addItems(db, {
          ...ctx,
          place: action.place,
          items: action.items,
          photoId: action.use_photo ? photoId : null,
        });
        if (result.items.length > 0) {
          out.applied++;
          added = true;
        } else {
          out.failure ??= 'tryAgain';
        }
        break;
      }
      case 'need_place':
        setPending(db, member.id, 'need_place', { items: Array.isArray(action.items) ? action.items : [], photoId }, now);
        askedPlace = true;
        out.applied++;
        break;
      case 'move_item':
        step(out, moveItem(db, { ...ctx, itemId: action.item_id, newPlace: action.new_place }));
        break;
      case 'rename_item':
        step(out, renameItem(db, { ...ctx, itemId: action.item_id, newName: action.new_name }));
        break;
      case 'delete_item':
        step(out, deleteItem(db, { ...ctx, itemId: action.item_id }));
        break;
      case 'undo': {
        const result = undoLast(db, { home: home.id, member: member.id, now });
        if (result.ok) out.applied++;
        else out.failure ??= 'nothingToUndo';
        break;
      }
      case 'forget_all_request':
        setPending(db, member.id, 'confirm_forget', {}, now);
        out.askForget = true;
        out.applied++;
        break;
      default:
        break; // 'none' and anything unknown
    }
  }

  if (added && !askedPlace) {
    const pending = getPending(db, member.id, now);
    if (pending?.kind === 'need_place') clearPending(db, member.id);
  }
  commitUndo(db, { home: home.id, member: member.id, group: undo, now });
  return out;
}

function step(out, result) {
  if (result) out.applied++;
  else out.failure ??= 'notFound';
}

// ---- step 0 helpers, kept only so the old smoke tests keep passing ----

const LEGACY = {
  welcome: {
    en: "Hi! I'm your home's shared memory. Soon you can tell me where you put things, and anyone at home can ask me later. Right now I'm in test mode: send me a photo or a message.",
    ar: 'أهلا! أنا ذاكرة البيت المشتركة. قريباً بتقلّي وين حطيت أغراضك، وأي حدا بالبيت بيسألني بعدين. هلق أنا بوضع التجربة: ابعتلي صورة أو رسالة.',
  },
  photo: {
    en: 'Got your photo. Sending it back so we know photos work both ways.',
    ar: 'وصلتني الصورة. عم رجّعلك ياها لنتأكد إنه الصور بتمشي بالاتجاهين.',
  },
  text: {
    en: (t) => `Got it: "${t}". (Test mode, the memory comes next.)`,
    ar: (t) => `وصلتني: "${t}". (وضع التجربة، الذاكرة جاية بعدين.)`,
  },
};

/** @deprecated step 0 echo reply. handleInbound replaces it; remove together with its tests. */
export function replyFor(msg) {
  const l = ARABIC.test(msg.text || '') ? 'ar' : 'en';
  const text = (msg.text || '').trim();

  if (msg.media.length > 0) {
    const first = msg.media.find((m) => m.url);
    const parts = [{ type: 'text', value: LEGACY.photo[l] }];
    if (first) parts.push({ type: 'media', url: first.url });
    return { parts, summary: LEGACY.photo[l] };
  }

  if (!text || /^(start|activate|hi|hello|hey)\b/i.test(text) || /^(مرحبا|اهلا|أهلا|سلام)/.test(text)) {
    return { parts: [{ type: 'text', value: LEGACY.welcome[l] }], summary: LEGACY.welcome[l] };
  }

  const short = text.length > 120 ? text.slice(0, 120) + '...' : text;
  const value = LEGACY.text[l](short);
  return { parts: [{ type: 'text', value }], summary: value };
}
