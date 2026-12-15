// Delivering a reply: the answer must never be lost because of a photo.
import { sendToChat } from './linq.js';

/**
 * Send the reply parts. If that fails and the parts carried photos, send the first text part alone,
 * once. A send that got no answer at all (the network, `err.networkError`) is not followed by a second, different
 * message: sendToChat already tried again with the same key, and a text alone could arrive next to the first one.
 * Nothing about the message text is ever logged.
 * @param {string} chatId
 * @param {object[]} parts one text part, then 0 to 3 media parts
 * @param {{send?: (chatId: string, parts: object[]) => Promise<unknown>, warn?: (line: string) => void}} [opts]
 *   send and warn are injectable for tests.
 * @returns {Promise<{mediaSent: number, textOnlyFallback: boolean}>} mediaSent counts only photos really sent
 */
export async function deliverReply(chatId, parts, { send = sendToChat, warn = console.warn } = {}) {
  const mediaCount = parts.filter((p) => p?.type === 'media').length;
  try {
    await send(chatId, parts);
    return { mediaSent: mediaCount, textOnlyFallback: false };
  } catch (err) {
    const text = parts.find((p) => p?.type === 'text');
    if (mediaCount === 0 || !text || err?.networkError) throw err;
    warn(`[out] send with ${mediaCount} photo(s) failed (${err?.status ?? err?.code ?? 'error'}), sending the text alone`);
    await send(chatId, [text]);
    return { mediaSent: 0, textOnlyFallback: true };
  }
}
