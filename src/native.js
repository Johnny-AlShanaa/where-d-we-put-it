// Native iMessage touches around a reply, so the bot feels like a person and not like an API (docs/ARCHITECTURE.md,
// "Native iMessage touches"). src/inbound.js calls this at fixed points of one message; nothing here is part of the answer.
//
//   typing(msg)         the typing dots, as soon as a private message arrives (and again when its batch starts, if an
//                       earlier send ended them). Not for an acknowledgement or the operator's command.
//   typingStop(msg)     the dots are taken away when no message follows (nothing to say, the send or the handling failed).
//   keepTyping(msg)     for a slow follow-up job (the PDF list): dots again, refreshed every 60 s, 3 minutes at most.
//   silent(msg)         the agent said nothing: a tapback for "thanks" (heart) or "ok" (thumbs up) instead of silence.
//   beforeSend(...)     a heart on the photo that was just saved, right before the written reply.
//   attach(msg, ...)    the id to attach the reply to, only when another message of the chat is already waiting.
//   sent(msg, reply)    after the reply went out: the poll for a "which one?" question, then our contact card (at most
//                       once per 30 days and member, kept in members.card_shared_at).
//   pollVote(event)     a tap on one of our polls, as the message the person would have typed (once per poll).
//
// Every call is an extra: it is never awaited in the reply path, it is made once (no retry), and a failure is one log
// line with the kind of the failure only (never a text, a name or a number). Only iMessage (or unknown) private chats get
// any of it, never a group and never the web sandbox. src/server.js builds it when LINQ_API_KEY is set; polls also need
// LINQ_POLLS=1, because our webhook subscription must include poll.vote.added or nobody could answer one.
import * as linq from './linq.js';
import { ackTapback, isAcknowledgement } from './core/ack.js';
import { isAdminCommand } from './core/admin.js';
import { getMemberBySender } from './core/homes.js';
import { senderHasher, senderKey } from './core/invites.js';

export const TYPING_REFRESH_MS = 60_000; // one start shows the dots for about 85 s: asked again before they end
export const TYPING_MAX_MS = 3 * 60_000; // the follow-up job's dots are never kept longer than this
export const CARD_EVERY_MS = 30 * 24 * 60 * 60 * 1000;
export const CARD_NO_CARD_PAUSE_MS = 60 * 60 * 1000; // after "no contact card yet", no call for all chats for this long
export const POLL_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_POLLS = 500;
const MAX_TYPING_CHATS = 1000;

/** What a failed call is called in the log: its status or its kind, never its message (it can quote what we sent). */
const kindOf = (err) => (err?.status ? `HTTP ${err.status}` : err?.networkError ? 'network' : err?.name || 'Error');

/** Linq's "no contact card on this line yet": error 2012, answered with 404. */
function isNoCard(err) {
  const codes = [err?.body?.code, err?.body?.error?.code, err?.body?.error_code];
  return err?.status === 404 || codes.some((c) => Number(c) === 2012) || /\b2012\b/.test(String(err?.message ?? ''));
}

/**
 * @param {{db?: object, hash?: (sender: string) => string,
 *          api?: {startTyping: Function, stopTyping: Function, react: Function, sendPoll: Function, shareContactCard: Function},
 *          polls?: boolean, log?: (line: string) => void, now?: () => number,
 *          setTimer?: Function, clearTimer?: Function}} [opts]
 *   `db` is the database with the members (for the contact card). `api` is the Linq client (tests give fakes);
 *   `polls` defaults to LINQ_POLLS=1.
 */
export function createNative({
  db,
  hash = null,
  api = linq,
  polls = process.env.LINQ_POLLS === '1',
  log = console.log,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  /** Our own requests that are still running (tests wait for them with idle()). */
  const running = new Set();
  const track = (promise) => {
    running.add(promise);
    promise.then(() => running.delete(promise));
    return promise;
  };

  /** Make one call now (so the order of calls is the order of the code) and never fail: a failure is one log line. */
  function attempt(label, fn) {
    let promise;
    try {
      promise = Promise.resolve(fn());
    } catch (err) {
      promise = Promise.reject(err);
    }
    return track(
      promise.then(
        () => true,
        (err) => {
          log(`[native] ${label} failed: ${kindOf(err)}`);
          return false;
        },
      ),
    );
  }

  /** A private chat on iMessage (or one whose service we do not know). */
  const enabled = (msg) => Boolean(msg?.chatId) && !msg.isGroup && msg.service !== 'web' && (!msg.service || /^imessage$/i.test(msg.service));

  // ---- typing dots ----
  /** chat id -> when the dots were last started, for the chats where they may be showing. */
  const dots = new Map();

  /** Start the dots, unless they were started less than a minute ago and nothing ended them. */
  function startDots(chatId, force = false) {
    const last = dots.get(chatId);
    if (!force && last !== undefined && now() - last < TYPING_REFRESH_MS) return;
    dots.delete(chatId);
    if (dots.size >= MAX_TYPING_CHATS) dots.delete(dots.keys().next().value);
    dots.set(chatId, now());
    attempt('typing', () => api.startTyping(chatId));
  }

  /** Nothing will be sent after all: take the dots away (only if we started them). */
  function typingStop(msg) {
    if (!msg?.chatId || !dots.has(msg.chatId)) return;
    dots.delete(msg.chatId);
    attempt('typing stop', () => api.stopTyping(msg.chatId));
  }

  /** Messages that need no dots: they get no written answer (an acknowledgement, the operator's command). */
  const needsNoDots = (msg) => isAdminCommand(msg.text) || ((msg.media?.length ?? 0) === 0 && isAcknowledgement(msg.text));

  // ---- the contact card ----
  let noCardUntil = 0;

  function memberOf(sender) {
    const hasher = hash ?? senderHasher(db);
    const key = senderKey(sender);
    return getMemberBySender(db, hasher(key)) ?? (key !== String(sender) ? getMemberBySender(db, hasher(String(sender))) : null);
  }

  /** Share our contact card when this member has not been offered it for 30 days. The time is written before the call. */
  async function shareCard(msg) {
    if (!db || now() < noCardUntil) return;
    let member;
    try {
      member = memberOf(msg.sender);
      if (!member) return;
      if (member.card_shared_at && now() - member.card_shared_at < CARD_EVERY_MS) return;
      db.prepare('UPDATE members SET card_shared_at = ? WHERE id = ?').run(now(), member.id);
    } catch (err) {
      log(`[native] card failed: ${kindOf(err)}`);
      return;
    }
    try {
      await api.shareContactCard(msg.chatId);
    } catch (err) {
      log(`[native] card failed: ${kindOf(err)}`);
      if (isNoCard(err)) {
        // No card exists yet: try again for this member once there is one, but not on every message until then.
        noCardUntil = now() + CARD_NO_CARD_PAUSE_MS;
        try {
          db.prepare('UPDATE members SET card_shared_at = NULL WHERE id = ?').run(member.id);
        } catch (err2) {
          log(`[native] card failed: ${kindOf(err2)}`);
        }
      }
    }
  }

  // ---- polls ----
  /** poll message id -> {chatId, options: Map(option id -> text), at, used}. In memory only, so after a restart a vote is ignored. */
  const sentPolls = new Map();

  function rememberPoll(chatId, envelope) {
    const id = envelope?.message_id;
    const list = envelope?.poll?.options;
    if (!id || !Array.isArray(list)) return;
    const options = new Map(list.filter((o) => o?.option_id && typeof o.text === 'string').map((o) => [o.option_id, o.text]));
    if (options.size < 2) return;
    for (const [key, poll] of sentPolls) if (now() - poll.at > POLL_TTL_MS) sentPolls.delete(key);
    while (sentPolls.size >= MAX_POLLS) sentPolls.delete(sentPolls.keys().next().value);
    sentPolls.set(id, { chatId, options, at: now(), used: false });
  }

  async function sendPoll(chatId, options) {
    try {
      rememberPoll(chatId, await api.sendPoll(chatId, options));
    } catch (err) {
      log(`[native] poll failed: ${kindOf(err)}`);
    }
  }

  /** After the reply: the poll (when the question named the choices), then the card. */
  async function afterReply(msg, reply) {
    if (polls && Array.isArray(reply?.pollOptions) && reply.pollOptions.length >= 2) await sendPoll(msg.chatId, reply.pollOptions);
    await shareCard(msg);
  }

  return {
    enabled,

    /** The dots, now. Not for an acknowledgement or an admin command. */
    typing(msg) {
      if (enabled(msg) && !needsNoDots(msg)) startDots(msg.chatId);
    },

    typingStop,

    /**
     * Dots for a job that is still being made after the note went out, refreshed every minute for 3 minutes at most.
     * @returns {{stop: (sent: boolean) => void} | null} stop(true): the result was sent (that ended the dots); stop(false): nothing was sent
     */
    keepTyping(msg) {
      if (!enabled(msg)) return null;
      const chatId = msg.chatId;
      startDots(chatId, true);
      let timer;
      let ticks = 0;
      const finish = (sent) => {
        if (timer === undefined) return;
        clearTimer(timer);
        timer = undefined;
        if (sent) dots.delete(chatId);
        else typingStop(msg);
      };
      const tick = () => {
        ticks++;
        if (ticks * TYPING_REFRESH_MS >= TYPING_MAX_MS) return finish(false);
        startDots(chatId, true);
        timer = setTimer(tick, TYPING_REFRESH_MS);
        timer?.unref?.();
      };
      timer = setTimer(tick, TYPING_REFRESH_MS);
      timer?.unref?.();
      return { stop: finish };
    },

    /** The agent has no reply for this message: a tapback for "thanks" or "ok" (nobody gets silence), and no dots. */
    silent(msg) {
      typingStop(msg);
      const kind = enabled(msg) && msg.messageId && (msg.media?.length ?? 0) === 0 ? ackTapback(msg.text) : null;
      if (kind) attempt('tapback', () => api.react(msg.messageId, kind));
    },

    /** Right before the reply: a heart on the message with the photo that was saved. */
    beforeSend(msg, reply) {
      if (!enabled(msg) || reply?.savedPhoto !== true) return;
      const id = msg.photoMessageId ?? msg.messageId;
      if (id) attempt('tapback', () => api.react(id, 'love'));
    },

    /** The message to attach the reply to: ours only when another message of this chat is already waiting. */
    attach(msg, othersWaiting) {
      return enabled(msg) && othersWaiting && msg.messageId ? msg.messageId : null;
    },

    /** The reply is out (it ended the dots): now the poll and the contact card, in that order, not awaited. */
    sent(msg, reply) {
      dots.delete(msg.chatId);
      if (enabled(msg)) track(afterReply(msg, reply).catch((err) => log(`[native] after the reply failed: ${kindOf(err)}`)));
    },

    /**
     * A tap on a poll we sent, as the message the person would have typed: the text of the option. Once per poll, only from the
     * chat it was sent to. null for anything else (an unknown poll, a second vote, our own vote).
     * @returns {object | null} a message.received event for the normal path
     */
    pollVote(event) {
      const d = event?.data ?? {};
      const poll = sentPolls.get(d.message_id);
      if (!poll) return null;
      if (poll.used || now() - poll.at > POLL_TTL_MS) {
        if (!poll.used) sentPolls.delete(d.message_id);
        return null;
      }
      const handle = d.sender_handle?.handle;
      const text = poll.options.get(d.option_id);
      if (!handle || !text || d.sender_handle?.is_me === true || d.chat?.id !== poll.chatId) return null;
      poll.used = true;
      const service = d.sender_handle?.service ?? d.service;
      return {
        event_type: 'message.received',
        event_id: `poll-vote-${event.event_id}`,
        data: { chat: { id: poll.chatId, is_group: false }, sender_handle: { handle, service }, service, parts: [{ type: 'text', value: text }] },
      };
    },

    /** Resolves when every request made so far has ended (for tests and a clean shutdown). */
    async idle() {
      while (running.size > 0) await Promise.all([...running]);
    },
  };
}
