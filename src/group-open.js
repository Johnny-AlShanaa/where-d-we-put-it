// The bot opens the family's group chat itself (the owner's private command "group", see src/agent.js).
//
// On an iPhone it is not certain that a group made by a person with our number works, so the owner can let the bot do
// it. We keep only hashes of numbers, so each member's number is read from Linq at that moment (the private chat of
// that member lists its two handles) and used for the one call that creates the group. Numbers are never stored,
// never logged, never put in an error. The Linq calls come in through `linq` (set by server.js), so a test uses fakes.
import { listMembers } from './core/homes.js';
import { linkGroup } from './core/groups.js';

/** Linq allows 31 recipients in one new chat. */
const MAX_PEOPLE = 31;

/** True when the Linq functions this needs are there. Without them the feature says so honestly. */
export const groupOpenAvailable = (linq) => ['getChat', 'createGroupChat'].every((name) => typeof linq?.[name] === 'function');

/** The members of a home that have a private chat with the bot (the owner included): the people a group could hold. */
export const peopleWithChat = (db, homeId) => listMembers(db, homeId).filter((m) => m.chat_id);

/**
 * Read the members' numbers from Linq, open one group chat with them, make it the home's group and name it.
 * @param {{db: object, linq: object, home: {id: string}, owner: {id: string}, text: string, name: string,
 *          iconUrl?: string | null, now?: number}} opts
 *   text: the first message in the group (no link in it, Linq refuses that); name: the group's name.
 * @returns {Promise<{ok: true, count: number} | {ok: false, reason: 'few' | 'failed'}>}
 *   count: how many people are in the group (the bot is the one more).
 *   A member whose chat cannot be read is left out; with fewer than 2 people left nothing is created ('few').
 */
export async function openGroup({ db, linq, home, owner, text, name, iconUrl = null, now = Date.now() }) {
  const chats = await Promise.all(
    peopleWithChat(db, home.id)
      .slice(0, MAX_PEOPLE)
      .map(async (member) => {
        try {
          return await linq.getChat(member.chat_id);
        } catch (err) {
          console.warn('[group] a member chat could not be read:', err?.status ?? err?.code ?? 'error'); // status only: the message can quote a handle
          return null;
        }
      }),
  );

  // Our own number is the handle with is_me; the person is the one other active handle of a private chat.
  let from = null;
  const to = new Set();
  for (const chat of chats) {
    const handles = Array.isArray(chat?.handles) ? chat.handles : [];
    const me = handles.find((h) => h?.is_me === true && h.handle);
    const others = handles.filter((h) => h?.is_me === false && h.handle && (h.status === undefined || h.status === 'active'));
    if (!me || others.length !== 1 || chat.is_group === true || (from && me.handle !== from)) continue; // not a private chat we can read
    from = me.handle;
    to.add(others[0].handle);
  }
  if (to.size < 2) return { ok: false, reason: 'few' };

  let chatId;
  try {
    const created = await linq.createGroupChat({ from, to: [...to], text });
    chatId = created?.chat?.id;
  } catch (err) {
    console.warn('[group] the group chat could not be opened:', err?.status ?? err?.code ?? 'error');
    return { ok: false, reason: 'failed' };
  }
  if (typeof chatId !== 'string' || !chatId) return { ok: false, reason: 'failed' };

  // If Linq gave back a group we know (the same people, never named), this only links it again.
  linkGroup(db, { chatId, homeId: home.id, linkedBy: owner.id, now });
  try {
    await linq.nameGroupChat?.(chatId, { name, iconUrl }); // the name and the picture are extras: a failure here changes nothing
  } catch (err) {
    console.warn('[group] the group could not be named:', err?.status ?? err?.code ?? 'error');
  }
  return { ok: true, count: to.size };
}
