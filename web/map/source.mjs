// Where the map gets its home: the owner's real one when they are logged in (the dashboard's cookie), else the sample
// home, the same one the web tester on the front page talks to. The page only knows these functions (window.homeSource).
import { demoSession } from '../demo-session.mjs';
import { readSecret } from './secret.mjs';

const WAIT_MS = 20_000;

/** @param {{fetch?: typeof fetch, search?: string, session?: () => string}} [opts] injectable for tests */
export function createHomeSource({ fetch: request = (...args) => globalThis.fetch(...args), search = '', session = demoSession } = {}) {
  let mode = new URLSearchParams(search).get('demo') === '1' ? 'demo' : 'home';
  const id = session();

  const call = (path, { method = 'GET', body } = {}) =>
    request(`${mode === 'demo' ? '/api/demo/home' : '/api/home'}${path}`, {
      method,
      headers: { ...(mode === 'demo' ? { 'X-Demo-Session': id } : {}), ...(method === 'GET' ? {} : { 'Content-Type': 'application/json' }) },
      body: method === 'GET' ? undefined : JSON.stringify(body ?? {}),
      credentials: 'same-origin',
      cache: 'no-store',
      signal: AbortSignal.timeout(WAIT_MS),
    });

  return {
    /** 'home' or 'demo'. Settled after the first load(). */
    get mode() {
      return mode;
    },
    async load() {
      let res = await call('');
      if (mode === 'home' && (res.status === 401 || res.status === 403)) {
        mode = 'demo'; // nobody is logged in: show the sample home instead of a locked door
        res = await call('');
      }
      if (!res.ok) throw new Error(`load ${res.status}`);
      const { items } = await res.json();
      // secret: only on a thing that has one, and only the three fields the page uses
      return {
        items: items.map(({ id: key, name, place, held_by, secret }) => {
          const kept = readSecret(secret);
          return { id: key, name, place, held_by, ...(kept && { secret: kept }) };
        }),
      };
    },
    /** @returns {Promise<{ok: true} | {conflict: string} | {gone: true}>} */
    async move(key, place, from) {
      const res = await call(`/items/${encodeURIComponent(key)}`, { method: 'PATCH', body: from === undefined ? { place } : { place, from } });
      if (res.ok) return { ok: true };
      if (res.status === 409) return { conflict: (await res.json()).place || 'no place yet' };
      if (res.status === 404) return { gone: true };
      throw new Error(`move ${res.status}`);
    },
    async undo() {
      const res = await call('/undo', { method: 'POST' });
      if (!res.ok && res.status !== 409) throw new Error(`undo ${res.status}`);
      return { ok: res.ok };
    },
    /** Text the bot. Only the sample home can be written to from a page: a real home is written to from iMessage. */
    async say(text) {
      const res = await request('/api/brain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, session: id }),
        signal: AbortSignal.timeout(WAIT_MS * 2),
      });
      if (res.status === 429) return { reply: 'That was a lot of messages. Please try again in a few minutes.' };
      if (!res.ok) throw new Error(`say ${res.status}`);
      return { reply: (await res.json()).reply };
    },
  };
}
