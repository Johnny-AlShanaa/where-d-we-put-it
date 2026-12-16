// The bot in the family's iMessage group chat: somebody asks "Tag, where is the charger?" and everybody sees the answer.
//
// Privacy is the point. What people say to each other in a group is none of the bot's business, so a message is only
// handled when it calls the bot (isGroupCall) or is the one answer to a question the bot just asked that person
// (src/core/groups.js). src/inbound.js drops everything else before anything is stored, counted or logged; this file
// only ever sees called messages.
//
// Which home a group belongs to:
//  - A group is linked to exactly one home, the first time the OWNER of a home calls the bot in it ("Tag, hi").
//  - Somebody else of a home calls it in an unlinked group: one line, once an hour, that the owner has to do that.
//  - Somebody the bot does not know calls it in an unlinked group: one line, once an hour. Nothing is ever created.
//  - "Tag, leave" (stop, bye ...) from a member of the home: the group is unlinked and the bot goes silent.
//
// Who may do what in a linked group:
//  - A member of that home: what a private message can do for things (ask, save with a photo, move, lend, undo, cook,
//    shopping list), through the same conversation as the private chat (converseInGroup in src/agent.js).
//  - Anybody else: only ask (askInGroup). A decision that would change something is not run.
//  - Nobody: the dashboard, admin, JOIN and codes, 4-digit codes, how to add somebody (it shows the code), the home list
//    PDF, the picture of the house, erasing everything, opening a group. One line says that is for the private chat.
// The reply is attached to the message it answers (inbound.js passes replyTo) and starts with the answer itself.
import { askInGroup, converseInGroup, fixedReply, HELP_RE, isDashboardCommand, isGreeting, parseJoin, parsePin } from './agent.js';
import { isAdminCommand } from './core/admin.js';
import { getHome, getMemberBySender } from './core/homes.js';
import { callsTag, expectAnswer, groupHome, groupScope, isLeaveCommand, isOpenGroupCommand, linkGroup, sayOnce, unlinkGroup } from './core/groups.js';
import { senderHasher, senderKey } from './core/invites.js';
import { asksForHouseIn } from './core/house-ask.js';
import { asksSomething } from './core/last-question.js';
import { detectLang, resolveLang } from './lang.js';

/** True when a group message calls the bot: an iMessage mention of our line, or its name used as a call (callsTag). */
export const isGroupCall = (msg) => msg?.mentionsMe === true || callsTag(msg?.text) !== null;

const say = (name, lang, ...args) => fixedReply(name, lang, ...args);
const reply = (value) => ({ parts: [{ type: 'text', value }], summary: value });
const clockOf = (deps) => (typeof deps.now === 'function' ? deps.now() : (deps.now ?? Date.now()));

/** Words that only the private chat understands. The same checks as there, so a code or a link is never handled in front of everybody. */
const privateOnly = (text) =>
  isDashboardCommand(text) || isAdminCommand(text) || isOpenGroupCommand(text) || parseJoin(text) !== null || parsePin(text) !== null;

/** "Show me the house": the picture is for the private chat too. Nobody's view of the things decides whether a saved thing is named. */
const asksForPicture = (db, homeId, text, now) => asksForHouseIn(db, homeId, null, text, now);

/** Show the typing dots while the answer is made. Never awaited, and a failure changes nothing. */
function startTyping(deps, chatId) {
  try {
    Promise.resolve(deps.linq?.startTyping?.(chatId)).catch(() => {});
  } catch {
    // the dots are an extra
  }
}

/** Take the dots away when there turned out to be nothing to say (they would stay for a minute). */
function stopTyping(deps, chatId) {
  try {
    Promise.resolve(deps.linq?.stopTyping?.(chatId)).catch(() => {});
  } catch {
    // the dots end by themselves
  }
}

/** Put one line after an answer, in the same text part. With no answer (an "ok") the line goes alone. */
function withLine(answer, line) {
  const first = answer?.parts?.[0];
  if (first?.type !== 'text') return reply(line);
  const value = `${first.value}\n\n${line}`;
  return { ...answer, parts: [{ ...first, value }, ...answer.parts.slice(1)], summary: value };
}

/**
 * Handle one called message of a group chat.
 * @param {{isGroup?: boolean, chatId: string, sender: string, text?: string, media?: object[], mentionsMe?: boolean, messageId?: string}} msg
 * @param {{db: object, brain: object, media: object, linq?: {startTyping?: Function, stopTyping?: Function}, hash?: Function, now?: number | (() => number)}} deps
 * @returns {Promise<{parts: object[], summary: string} | null>} null: nothing to say
 */
export async function handleGroup(msg, deps) {
  if (!msg?.chatId || !msg.sender || msg.isGroup !== true) return null;
  const now = clockOf(deps);
  const answer = await converseGroup(msg, deps, now);
  if (!answer) return null;
  // The bot asked this person something: their next message here (two minutes) is the answer, even without the name.
  if (answer.fromBrain && asksSomething(answer.summary)) expectAnswer(msg.chatId, msg.sender, now);
  const { fromBrain, ...out } = answer;
  return out;
}

async function converseGroup(msg, deps, now) {
  const { db } = deps;
  const hash = deps.hash ?? senderHasher(db);
  const key = senderKey(msg.sender);
  const member = getMemberBySender(db, hash(key)) ?? (key !== msg.sender ? getMemberBySender(db, hash(msg.sender)) : null);
  const text = (callsTag(msg.text) ?? String(msg.text ?? '')).trim(); // without the call, which is only the way of asking
  const hasMedia = Array.isArray(msg.media) && msg.media.length > 0;
  const linked = groupHome(db, msg.chatId);
  const home = linked ? getHome(db, linked.homeId) : null;

  if (!home) {
    // Nobody linked this group, or its home is gone.
    if (linked) unlinkGroup(db, msg.chatId);
    return unlinkedGroup(msg, deps, { member, text, hasMedia, now });
  }

  if (member?.home_id === home.id) return memberInGroup(msg, deps, { member, text, hasMedia, now });

  // Anybody else: a person nobody knows, or a member of another home. They may ask, and that is all.
  const lang = detectLang(text) ?? resolveLang('', null);
  if (isLeaveCommand(text)) return reply(say('groupMembersOnly', lang));
  if (privateOnly(text) || (!hasMedia && asksForPicture(db, home.id, text, now))) return reply(say('groupPrivate', lang));
  if (isHowTo(text, hasMedia)) return reply(say('groupHelp', lang));
  startTyping(deps, msg.chatId);
  const scope = groupScope(db, msg.chatId);
  const out = await askInGroup(msg, deps, { home, text, asker: `guest|${scope}|${hash(key)}` });
  return finish(deps, msg, out);
}

/** A bare call, a greeting or HELP: the short how-to for a group, with no model call. */
const isHowTo = (text, hasMedia) => !hasMedia && (!text || isGreeting(text) || HELP_RE.test(text));

/** The reply of a conversation with the model: marked for the answer-expected rule, and the dots stopped when there is nothing to say. */
function finish(deps, msg, out) {
  if (!out) {
    stopTyping(deps, msg.chatId);
    return null;
  }
  return { ...out, fromBrain: true };
}

/** A member of the home talks to the bot in the home's group. */
async function memberInGroup(msg, deps, { member, text, hasMedia, now }) {
  const { db } = deps;
  const lang = resolveLang(text, member);
  if (isLeaveCommand(text)) {
    unlinkGroup(db, msg.chatId);
    return reply(say('groupLeft', lang));
  }
  if (privateOnly(text) || (!hasMedia && asksForPicture(db, member.home_id, text, now))) return reply(say('groupPrivate', lang));
  if (isHowTo(text, hasMedia)) return reply(say('groupHelp', lang));
  startTyping(deps, msg.chatId);
  const out = await converseInGroup(msg, deps, { member, text, scope: groupScope(db, msg.chatId) });
  return finish(deps, msg, out);
}

/** The bot is called in a group that is nobody's yet. */
async function unlinkedGroup(msg, deps, { member, text, hasMedia, now }) {
  const { db } = deps;
  if (!member) {
    // Never create a home or a member from a group message: the person has to text the bot privately first.
    const lang = detectLang(text) ?? resolveLang('', null);
    return sayOnce(msg.chatId, 'stranger', now) ? reply(say('groupStranger', lang)) : null;
  }
  const lang = resolveLang(text, member);
  if (member.role !== 'owner') return sayOnce(msg.chatId, 'owner', now) ? reply(say('groupNeedOwner', lang)) : null;

  // The owner calls the bot here: this group is the home's from now on.
  if (isLeaveCommand(text)) return null; // nothing to leave
  if (privateOnly(text) || (!hasMedia && asksForPicture(db, member.home_id, text, now))) return reply(say('groupPrivate', lang));
  linkGroup(db, { chatId: msg.chatId, homeId: member.home_id, linkedBy: member.id, now });
  let out;
  if (isHowTo(text, hasMedia)) {
    out = reply(say('groupHelp', lang));
  } else {
    startTyping(deps, msg.chatId);
    out = finish(deps, msg, await converseInGroup(msg, deps, { member, text, scope: groupScope(db, msg.chatId) }));
  }
  return withLine(out, say('groupLinked', lang));
}
