// A comma separated list of phone numbers and e-mails from the environment (MIRROR_NUMBERS today, any
// other list of people later) turned into sender hashes, the same hashes members are stored under.
// The numbers themselves are normalized, hashed and dropped: nothing here keeps or returns a raw contact.
import { normalizeContact, senderHasher, senderKey } from './invites.js';

/**
 * Split a list on commas, semicolons and line breaks and normalize each entry the way the app normalizes
 * senders (E.164 for a phone, lowercase for an e-mail). Entries that are neither are counted, never returned.
 * @param {unknown} value
 * @returns {{contacts: string[], ignored: number}} contacts are normalized and unique
 */
export function parseNumbers(value) {
  const out = new Set();
  let ignored = 0;
  for (const piece of String(value ?? '').split(/[,;\n]/)) {
    const entry = piece.trim();
    if (!entry) continue;
    const contact = normalizeContact(entry);
    if (contact) out.add(contact);
    else ignored++;
  }
  return { contacts: [...out], ignored };
}

/**
 * The sender hashes of a list.
 * @param {object} db the database the hashes must match (its server key makes them)
 * @param {unknown} value the comma separated list
 * @param {{hash?: (sender: string) => string}} [opts] hash defaults to the server's sender hash
 * @returns {{hashes: Set<string>, ignored: number}}
 */
export function hashNumbers(db, value, { hash } = {}) {
  const { contacts, ignored } = parseNumbers(value);
  if (contacts.length === 0) return { hashes: new Set(), ignored };
  const h = hash ?? senderHasher(db);
  return { hashes: new Set(contacts.map((c) => h(c))), ignored };
}

/**
 * A check "is this sender on the list". It compares keyed hashes only. The first call hashes the list, so
 * a list with nothing usable in it never touches the database.
 * @param {() => object} getDb the database, asked for on first use
 * @param {unknown} value the comma separated list
 * @param {{hash?: (sender: string) => string}} [opts]
 * @returns {(sender: unknown) => boolean}
 */
export function createNumberMatcher(getDb, value, { hash } = {}) {
  const { contacts } = parseNumbers(value);
  if (contacts.length === 0) return () => false;
  let hashes = null;
  let hasher = hash;
  return (sender) => {
    if (typeof sender !== 'string' || sender === '') return false;
    if (hashes === null) {
      hasher ??= senderHasher(getDb());
      hashes = new Set(contacts.map((c) => hasher(c)));
    }
    // members are found by the normalized contact, else by the raw handle: the same two tries here
    return hashes.has(hasher(senderKey(sender))) || hashes.has(hasher(sender));
  };
}
