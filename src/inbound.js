// One inbound Linq message, start to finish: log it, ask the agent, send the answer, log that too.
// Kept out of server.js so the logging can be tested with fakes (no network, no real phone numbers).
//
// What the console may show per message: the pseudonym, the direction, the text length, the media
// count and, for the answer, the total milliseconds from webhook receipt until the send finished.
// Never the text itself, never a phone number. The redacted text goes only to the turns mirror in
// the database (logTurn), which GET /api/turns serves.
//
// A thing kept secret from somebody at home must never be public, in or out. The incoming turn of a sender of the mirror is
// therefore written only once the answer is known: the agent marks an answer that has to do with a secret (`secret: true`)
// and then neither turn is public. Without an answer (it failed) the turn is not public either. The turns of everybody else
// are written at once, and were never public.
//
// A photo with a caption reaches us as two webhook events about a second apart, in either order.
// So a message is not handled at once: it waits in a small buffer per chat and sender, and the parts
// that arrive close together are merged into one message (text joined, photos collected). After
// that, one chat is handled one turn at a time, so replies keep their order and a later turn sees
// what the earlier one saved.
//
// A reply may carry `notify`: messages for other chats (the home owner is told that someone asks to
// join). They go out after the main reply, each behind whatever that chat is still sending, and they
// are never part of the sender's own queue, so two chats can notify each other without waiting in a
// circle. A notification that fails is logged (status only) and never touches the main reply. They are
// not written to the public turns mirror: they can hold a one-time code.
//
// A voice message (an audio attachment) is turned into text before the agent sees it (src/voice.js, option `voice`).
// The work starts when the part arrives, in the quiet time above, and the batch is handled with the transcript as its
// text. If that cannot work, the person gets one short honest line instead of the agent's answer.
//
// A message in a group chat is only looked at when it calls the bot (src/group.js, src/core/groups.js): everything else is
// dropped at once, with no turn, no ping, no typing dots and one log line that holds no sender and no length. A photo
// alone is held for the quiet time like in the private chat, because its caption may be the call. A batch that was not
// called is dropped at the end of the wait. Voice in a group is never read. The reply is attached to the message it answers.
//
// A reply may also carry `followUp`: {chatId, job, cancel?}, a slow job (the home list PDF, made in a Luxor sandbox)
// whose result is sent to the same chat later. The job starts once the reply is delivered and is not part
// of the chat's queue while it runs (the chat keeps answering other messages). When it ends, its result
// waits its turn behind whatever that chat is still sending, like a notification. The result is a message
// {parts, summary, ifSendFails?}: if sending it fails, `ifSendFails` (a short text) is sent instead.
// When the note could not be sent the job never starts and `cancel()` is called instead.
//
// Native iMessage touches (src/native.js, option `native`): typing dots from the moment a message arrives, a tapback for a saved
// photo and for "thanks", our reply attached to the message when another one of the chat is already waiting, a poll for a
// "which one?" question, our contact card. All of them are extras: started, never awaited here, and a failure never reaches the reply.
// A tap on one of our polls (event poll.vote.added) is turned into the text of the option and goes the normal way.
import { clipInboundText, parseInbound } from './linq.js';
import { logTurn } from './store.js';
import { createNumberMatcher } from './core/numbers.js';
import { errorKind, pseudonym, redact } from './privacy.js';
import { pingTelemetry } from './telemetry.js';
import { handleInbound } from './agent.js';
import { isAdminCommand } from './core/admin.js';
import { deliverReply } from './deliver.js';
import { isAudioPart } from './voice.js';
import { handleGroup, isGroupCall } from './group.js';
import { takeAnswer } from './core/groups.js';
import { getMemberBySender } from './core/homes.js';
import { senderHasher, senderKey } from './core/invites.js';
import { detectLang, resolveLang } from './lang.js';
import { guardLine } from './guard-copy.js';

const GROUP_IGNORED = '[group] message ignored';

/** Quiet time after the last part before the batch is handled. */
export const DEFAULT_COALESCE_MS = 2000;
/** The longest a batch may wait, counted from its first part, however many parts keep coming. */
export const DEFAULT_COALESCE_MAX_MS = 5000;

/**
 * A wait time in milliseconds from an env value or an option: a whole number of 0 or more, else the
 * fallback. 0 is valid and means no waiting.
 * @param {unknown} value
 * @param {number} fallback
 * @returns {number}
 */
export function parseWaitMs(value, fallback) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : fallback;
  if (typeof value !== 'string') return fallback;
  const text = value.trim();
  return /^\d{1,9}$/.test(text) ? Number(text) : fallback;
}

/**
 * A failure as one safe log phrase. An error answered by another service (it has a status) may quote
 * what we sent, so only its status is shown; other errors show their code or name and a redacted message.
 */
export function safeError(err) {
  if (err?.status) return `HTTP ${err.status}`;
  const message = err?.message ? `: ${redact(err.message, 120)}` : '';
  return `${err?.code || err?.name || 'Error'}${message}`;
}

export { errorKind }; // the kind of a failure, safe to log: see src/privacy.js

/** One log line. Only numbers and the pseudonym go in: `text` is measured, never printed. */
export function turnLine({ who, direction, text = '', media = 0, ms }) {
  const parts = [`[turn] who=${who}`, `dir=${direction}`, `len=${String(text ?? '').length}`, `media=${media}`];
  if (ms !== undefined) parts.push(`ms=${ms}`);
  return parts.join(' ');
}

/**
 * What the turns log keeps of an incoming message: its redacted text and its number of photos. A voice message reads
 * "Voice message" and is no photo. Its words are never written there, not even for the demo phone.
 */
export function turnContent(msg) {
  const photos = msg.media.filter((part) => !isAudioPart(part)).length;
  const spoken = photos < msg.media.length;
  return { text: redact(msg.text) || (spoken ? 'Voice message' : ''), media: photos };
}

/**
 * Merge the parts of one batch into the single message the agent sees: text parts joined with a
 * line break in arrival order (empty ones skipped), photos in arrival order, and eventId, chatId,
 * sender, service and isGroup from the first part. `messageId` is the message with the words (the one a reply belongs
 * to), else the first; `photoMessageId` the one with the first photo. One part is returned as it is.
 * @param {object[]} parts parsed messages (see parseInbound), at least one
 */
export function mergeParts(parts) {
  const [first] = parts;
  if (parts.length === 1) return first;
  return {
    ...first,
    text: clipInboundText(parts.map((p) => p.text).filter(Boolean).join('\n')), // many parts in one wait must not add up to a long text
    media: parts.flatMap((p) => p.media ?? []),
    messageId: (parts.find((p) => p.text) ?? first).messageId ?? null,
    photoMessageId: parts.find((p) => p.media?.length > 0)?.messageId ?? null,
    mentionsMe: parts.some((p) => p.mentionsMe === true),
  };
}

/**
 * @param {{agentDeps: object, handle?: Function, voice?: {prefetch: Function, handle: Function}, deliver?: Function, record?: Function,
 *          mirrorNumbers?: string, isMirrorSender?: (sender: string) => boolean,
 *          ping?: Function, log?: (line: string) => void, now?: () => number, native?: object | null,
 *          coalesceMs?: number, coalesceMaxMs?: number,
 *          setTimer?: (fn: () => void, ms: number) => unknown, clearTimer?: (timer: unknown) => void}} opts
 *   Everything but agentDeps is injectable for tests. `voice` (src/voice.js, wired by server.js) turns audio parts into
 *   text in front of the agent: `prefetch(msg)` starts it when a message arrives, `handle(msg, next)` runs when the batch
 *   is handled and calls `next` (the agent) with the transcript as the text. Without it audio parts reach the agent as
 *   they are (and are ignored there). `native` (src/native.js, wired by server.js when the Linq key is set) adds the iMessage
 *   touches; off (null) by default, so a test never calls Linq. `handleGroupMessage` answers a called message of a group
 *   chat (default: src/group.js, same deps as the agent). `coalesceMs` and `coalesceMaxMs` default to the
 *   env values COALESCE_MS (2000) and COALESCE_MAX_MS (5000); an invalid or negative value falls back
 *   to the default, 0 means no waiting. `setTimer` and `clearTimer` default to setTimeout and clearTimeout.
 *   A turn is written as public (the only kind GET /api/turns serves) only when its sender is listed in
 *   `mirrorNumbers` (default: the MIRROR_NUMBERS env value). The list is compared as keyed sender hashes;
 *   `isMirrorSender` replaces that check in tests. `forgetEvent(eventId)` (server.js passes the one of src/store.js) takes an
 *   event id out of the seen ones: it is called, for every event of the batch, when handling failed BEFORE any reply was sent,
 *   so a second delivery of the same event is handled again instead of being dropped as a repeat (see `recover`).
 * @returns {(event: object, receivedAt?: number) => Promise<void>}
 *   The returned function resolves when the batch the event belongs to has been handled and answered.
 *   If that fails, the promise of the batch's first event rejects (the caller logs it once); the
 *   other events of the same batch just resolve when it is over.
 */
export function createInboundProcessor({
  agentDeps,
  handle = handleInbound,
  voice = null,
  deliver = deliverReply,
  record = logTurn,
  mirrorNumbers = process.env.MIRROR_NUMBERS,
  handleGroupMessage = handleGroup,
  isMirrorSender = createNumberMatcher(() => agentDeps.db, mirrorNumbers, { hash: agentDeps.hash }),
  ping = pingTelemetry,
  native = null,
  forgetEvent = () => {},
  log = console.log,
  now = Date.now,
  coalesceMs = process.env.COALESCE_MS,
  coalesceMaxMs = process.env.COALESCE_MAX_MS,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const quietMs = parseWaitMs(coalesceMs, DEFAULT_COALESCE_MS);
  const maxMs = parseWaitMs(coalesceMaxMs, DEFAULT_COALESCE_MAX_MS);

  /** Open buffers by `chatId + sender`: parts still waiting for more. */
  const buffers = new Map();
  /** The last batch of each chat that has not finished yet, so the next one can wait for it. */
  const tails = new Map();
  /** How many batches of each chat are queued behind the one that is running (not started yet). */
  const queued = new Map();

  /** Is another message of this chat already waiting, in a buffer or in the queue? Then our reply is attached to its question. */
  const othersWaiting = (chatId) => (queued.get(chatId) ?? 0) > 0 || [...buffers.values()].some((b) => b.parts[0]?.chatId === chatId);

  /** Run a task behind the unfinished work of a chat. The task's own outcome never blocks the chat. */
  function chain(chatId, task) {
    const run = (tails.get(chatId) ?? Promise.resolve()).then(task);
    const tail = run.then(
      () => {},
      () => {},
    );
    tails.set(chatId, tail);
    tail.then(() => {
      if (tails.get(chatId) === tail) tails.delete(chatId);
    });
    return run;
  }

  /** The language for a line to this sender when we have no answer: their words, else their home's choice, else English. */
  function failureLang(msg) {
    const spoken = detectLang(msg.text);
    if (spoken) return spoken;
    try {
      const db = agentDeps.db;
      const hash = agentDeps.hash ?? senderHasher(db);
      const member = getMemberBySender(db, hash(senderKey(msg.sender))) ?? getMemberBySender(db, hash(msg.sender));
      return resolveLang(msg.text, member);
    } catch {
      return 'en'; // the database is what failed, perhaps
    }
  }

  /**
   * Handling a message failed BEFORE any reply was sent (the agent, the voice step or the database threw): the person would
   * get nothing at all, and a second delivery of the same event would be thrown away as a repeat. So: one log line with the
   * kind of error only (never its message, never a number), the event ids are forgotten so a repeat is handled again, and
   * the person gets one short line to send it again. Never throws: it is the last thing that happens to a failed message.
   * Not for a failed send of the reply itself (the reply may have arrived, and handling it again would do everything twice).
   */
  async function recover(msg, err, eventIds) {
    log(`[inbound] who=${pseudonym(msg.sender)} failed before a reply: ${errorKind(err)}`);
    for (const id of eventIds) {
      try {
        forgetEvent(id);
      } catch {
        // the store is down as well: that repeat stays ignored, nothing more can be done
      }
    }
    try {
      await deliver(msg.chatId, [{ type: 'text', value: guardLine('wentWrong', failureLang(msg)) }]);
    } catch {
      // best effort: the failure is already in the log
    }
  }

  /** Send one message for another chat. Never throws: a failure is one safe log line. */
  function sendNotification(note) {
    const target = pseudonym(note.chatId);
    return chain(note.chatId, async () => {
      const started = now();
      try {
        const { mediaSent } = await deliver(note.chatId, note.parts);
        log(turnLine({ who: target, direction: 'out', text: note.summary, media: mediaSent, ms: now() - started }));
      } catch (err) {
        log(`[notify] who=${target} failed: ${safeError(err)}`);
      }
    });
  }

  /**
   * Run a follow-up job and send what it gives back. Never throws and never blocks the chat while the job runs.
   * Log lines hold the pseudonym, lengths and timing only.
   */
  function startFollowUp(followUp, msg) {
    const target = pseudonym(followUp.chatId);
    return (async () => {
      const started = now();
      // Something is still being made: the dots show it. A sent result ends them, else they are taken away.
      const dots = native?.keepTyping(msg);
      let sent = false;
      try {
        let result;
        try {
          result = await followUp.job();
        } catch (err) {
          log(`[followup] who=${target} job failed: ${safeError(err)}`);
          return;
        }
        if (!Array.isArray(result?.parts) || result.parts.length === 0) return;
        await chain(followUp.chatId, async () => {
          try {
            const { mediaSent } = await deliver(followUp.chatId, result.parts);
            sent = true;
            log(turnLine({ who: target, direction: 'out', text: result.summary, media: mediaSent, ms: now() - started }));
          } catch (err) {
            log(`[followup] who=${target} send failed: ${safeError(err)}`);
            const note = result.ifSendFails;
            if (!Array.isArray(note?.parts) || note.parts.length === 0) return;
            try {
              await deliver(followUp.chatId, note.parts);
              sent = true;
              log(turnLine({ who: target, direction: 'out', text: note.summary, media: 0, ms: now() - started }));
            } catch (err2) {
              log(`[followup] who=${target} note failed: ${safeError(err2)}`);
            }
          }
        });
      } finally {
        dots?.stop(sent);
      }
    })();
  }

  /**
   * The incoming turn of a message. A turn that could go to the public feed (a sender of the mirror) is held back and returned:
   * whether the turn has to do with a secret is only known once the answer is, and a public turn cannot be taken back after the feed
   * served it. Every other turn is written at once, as it always was, and null is returned.
   */
  function takeTurn(who, msg) {
    const content = turnContent(msg);
    if (isAdminCommand(msg.text) || !isMirrorSender(msg.sender)) {
      record({ who, direction: 'in', ...content, public: false });
      return null;
    }
    return content;
  }

  /** takeTurn, where a failure of the database is a failure before any reply too (see `recover`): the person is not left with nothing. */
  function safeTakeTurn(who, msg) {
    try {
      return takeTurn(who, msg);
    } catch (err) {
      void recover(msg, err, [msg.eventId]); // never rejects; the log line and the forgetting happen right now
      throw err;
    }
  }

  /** Write the held incoming turns: public, unless the answer had to do with a secret (or never came). */
  function writeHeld(who, held, hidden) {
    for (const content of held.splice(0)) record({ who, direction: 'in', ...content, public: !hidden });
  }

  /** Handle one merged batch: the agent, then the send, then the outbound log lines. Returns the notifications started. */
  async function runBatch(msg, firstReceivedAt, held = [], eventIds = [msg.eventId]) {
    const who = pseudonym(msg.sender);
    // How long this message has already waited (for more parts of it, for the turn before it, for the voice step): the
    // agent keeps the whole reply inside 15 s, so it needs to know how much of that is gone.
    const waited = (m) => {
      const waitedMs = now() - firstReceivedAt;
      return Number.isFinite(waitedMs) ? { ...m, waitedMs: Math.max(waitedMs, 0) } : m;
    };
    native?.typing(msg); // again: the send of the batch before this one ended the dots
    let reply;
    try {
      reply = msg.isGroup
        ? await handleGroupMessage(waited(msg), agentDeps) // a group is never put through the voice step
        : voice
          ? await voice.handle(waited(msg), (m) => handle(waited(m), agentDeps))
          : await handle(waited(msg), agentDeps);
    } catch (err) {
      writeHeld(who, held, true); // no answer to look at: it may have been about a secret, so it is not public
      native?.typingStop(msg); // the dots never hang for 85 s over an answer that is not coming
      await recover(msg, err, eventIds); // nothing was sent: forget the event ids and tell the person to send it again
      throw err;
    }
    // The answer is known. A turn that has to do with a secret (src/agent.js marks it) is never public, in or out.
    const hidden = reply?.secret === true;
    writeHeld(who, held, hidden);
    if (!reply) {
      native?.silent(msg); // nothing to say: an acknowledgement gets a tapback (src/core/ack.js, src/native.js)
      return [];
    }
    const notes = (Array.isArray(reply.notify) ? reply.notify : []).filter((n) => n?.chatId && Array.isArray(n.parts) && n.parts.length > 0);
    const notifications = [];
    let followUpStarted = false;
    let delivered = false;
    try {
      native?.beforeSend(msg, reply);
      // Attached to its message in a group chat (everybody sees which question it answers), and in a private one only when another
      // message of the chat is already waiting (two answers in a row stay matched).
      const replyTo = msg.isGroup ? msg.messageId : native?.attach(msg, othersWaiting(msg.chatId));
      // If the photos make the send fail, the text goes out alone: the answer is never lost.
      const { mediaSent } = await (replyTo ? deliver(msg.chatId, reply.parts, { replyTo }) : deliver(msg.chatId, reply.parts));
      delivered = true;
      native?.sent(msg, reply);
      record({ who, direction: 'out', text: redact(reply.summary), media: mediaSent, public: reply.mirror !== false && !hidden && isMirrorSender(msg.sender) });
      log(turnLine({ who, direction: 'out', text: reply.summary, media: mediaSent, ms: now() - firstReceivedAt }));
      // The note is out: start the slow job. (If the note could not be sent, the job is not started.)
      if (reply.followUp?.chatId && typeof reply.followUp.job === 'function') {
        followUpStarted = true;
        notifications.push(startFollowUp(reply.followUp, msg));
      }
    } finally {
      if (!delivered) native?.typingStop(msg); // the send failed: no message will end the dots
      if (reply.followUp && !followUpStarted) reply.followUp.cancel?.(); // gives back what the job had reserved
      // Whatever happened to the main reply, the other people are still told (the request exists).
      for (const note of notes) notifications.push(sendNotification(note));
    }
    return notifications;
  }

  /**
   * Queue a batch behind the unfinished one of the same chat. Different chats never wait for each other.
   * The returned promise ends when the reply and its notifications are done; a notification never makes it fail.
   */
  function enqueue(chatId, msg, firstReceivedAt, held = [], eventIds = [msg.eventId]) {
    let notifications = [];
    queued.set(chatId, (queued.get(chatId) ?? 0) + 1);
    const run = chain(chatId, async () => {
      const left = queued.get(chatId) - 1; // this batch starts now: it is no longer waiting
      if (left > 0) queued.set(chatId, left);
      else queued.delete(chatId);
      notifications = await runBatch(msg, firstReceivedAt, held, eventIds);
    });
    return run.then(() => Promise.all(notifications)).then(() => {});
  }

  /** Close a buffer: stop its timers, merge its parts and queue the result. */
  function flush(key) {
    const batch = buffers.get(key);
    if (!batch) return;
    buffers.delete(key);
    clearTimer(batch.quietTimer);
    clearTimer(batch.maxTimer);
    if (batch.group && !batch.called) {
      // A photo that nobody called: it is dropped, nothing of it was kept.
      log(GROUP_IGNORED);
      batch.done.resolve();
      return;
    }
    const msg = mergeParts(batch.parts);
    enqueue(msg.chatId, msg, batch.firstReceivedAt, batch.held, batch.eventIds).then(batch.done.resolve, batch.done.reject);
  }

  /** The incoming turn of a called group message is written down only now that it is known to be called. */
  function noteGroupTurn(msg, held) {
    const who = pseudonym(msg.sender);
    log(turnLine({ who, direction: 'in', text: msg.text, media: msg.media.length }));
    const content = safeTakeTurn(who, msg);
    if (content) held.push(content);
    ping(msg.sender);
  }

  /**
   * One message of a group chat. What people say to each other there is not for the bot: unless it is called (an iMessage
   * mention, its name, or the one answer to a question it asked this person) it is not stored, not in the live feed, not
   * counted, and the log line holds no sender and no length. Only a bare photo (no words) may wait for its caption.
   */
  function processGroup(parsed, receivedAt) {
    // A voice note cannot be known to be a call before it is read, and groups are never read: audio parts are dropped first.
    const msg = { ...parsed, media: parsed.media.filter((part) => !isAudioPart(part)) };
    const anything = Boolean(msg.text) || msg.media.length > 0;
    const key = `${msg.chatId}\u0000${msg.sender}`;
    const open = buffers.get(key);
    const photoOnly = !msg.text && msg.media.length > 0;
    // Asking takes the answer: the next message of somebody the bot asked is called, once, even when it is not a call.
    const answer = anything && !open?.called && takeAnswer(msg.chatId, msg.sender, now());
    const called = answer || (anything && isGroupCall(msg));
    if (!called && !photoOnly) {
      log(GROUP_IGNORED);
      return;
    }

    // No waiting: handle it now (still one turn at a time per chat).
    if (quietMs === 0 || maxMs === 0) {
      if (!called) {
        log(GROUP_IGNORED);
        return;
      }
      const held = [];
      noteGroupTurn(msg, held);
      return enqueue(msg.chatId, msg, receivedAt, held);
    }

    let batch = open;
    const isFirst = !batch;
    if (isFirst) {
      batch = { parts: [], held: [], eventIds: [], group: true, called: false, firstReceivedAt: receivedAt, quietTimer: undefined, maxTimer: undefined, done: Promise.withResolvers() };
      batch.maxTimer = setTimer(() => flush(key), maxMs);
      buffers.set(key, batch);
    } else {
      clearTimer(batch.quietTimer);
    }
    batch.parts.push(msg);
    batch.eventIds.push(msg.eventId);
    batch.quietTimer = setTimer(() => flush(key), quietMs);
    // The batch is called as soon as one part is. Only then are its parts counted, the held photo included.
    const wasCalled = batch.called;
    batch.called = wasCalled || called;
    if (batch.called) for (const part of wasCalled ? [msg] : batch.parts) noteGroupTurn(part, batch.held);
    return isFirst ? batch.done.promise : batch.done.promise.then(() => {}, () => {});
  }

  return async function processInbound(event, receivedAt = now()) {
    // A tap on one of our polls is the text of the option, as if the person had typed it (src/native.js).
    if (event?.event_type === 'poll.vote.added') {
      event = native?.pollVote(event);
      if (!event) return;
    }
    const msg = parseInbound(event);
    if (!msg.chatId || !msg.sender) return;
    if (msg.isGroup) return processGroup(msg, receivedAt);
    const who = pseudonym(msg.sender);
    log(turnLine({ who, direction: 'in', text: msg.text, media: msg.media.length }));
    // The operator's "admin" (and the link it gets back) stays out of the public feed even from the demo phone.
    // A turn that could be public waits for its answer (takeTurn): a secret must never reach the feed.
    const held = [];
    const turn = safeTakeTurn(who, msg);
    if (turn) held.push(turn);
    ping(msg.sender);
    native?.typing(msg); // the dots show during the quiet time below

    // A voice message starts turning into text now, during the quiet time below (src/voice.js).
    voice?.prefetch(msg);

    // No waiting: handle it now (still one turn at a time per chat).
    if (quietMs === 0 || maxMs === 0) return enqueue(msg.chatId, msg, receivedAt, held);

    const key = `${msg.chatId}\u0000${msg.sender}`;
    let batch = buffers.get(key);
    const isFirst = !batch;
    if (isFirst) {
      batch = { parts: [], held: [], eventIds: [], firstReceivedAt: receivedAt, quietTimer: undefined, maxTimer: undefined, done: Promise.withResolvers() };
      batch.maxTimer = setTimer(() => flush(key), maxMs);
      buffers.set(key, batch);
    } else {
      clearTimer(batch.quietTimer);
    }
    batch.parts.push(msg);
    batch.eventIds.push(msg.eventId);
    batch.held.push(...held);
    batch.quietTimer = setTimer(() => flush(key), quietMs);

    // The first event owns the outcome (so a failure is reported once), the others just wait for the end.
    return isFirst ? batch.done.promise : batch.done.promise.then(() => {}, () => {});
  };
}
