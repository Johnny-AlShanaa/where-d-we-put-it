// Where the moving-day page gets its boxes: the owner's real home when they are logged in (the dashboard's cookie), else the
// sample home, the same one the web tester on the front page talks to. The page only knows these functions, so a test (or a
// page made without the server) can hand it any other source. Every call throws when there is no connection or the server
// fails; the answers that are not errors (a taken name, an old version, a box that is gone) are values, never exceptions.
import { demoSession } from '../demo-session.mjs';

const WAIT_MS = 20_000;

/** What went wrong, with the server's status on it: the page sends a change again after a lost connection, never after a plain no (4xx). */
const failed = (what, res) => Object.assign(new Error(`${what} ${res.status}`), { status: res.status });

/** A box the way the page shows it: a change the reader made is by "You". */
const named = (box) => box && { ...box, by: box.mine ? 'You' : box.by };

/** @param {{fetch?: typeof fetch, search?: string, session?: () => string}} [opts] injectable for tests */
export function createMoveSource({ fetch: request = (...args) => globalThis.fetch(...args), search = '', session = demoSession } = {}) {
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

    /** @returns {Promise<{boxes: object[], found: {name: string, place: string, things: number}[]}>} */
    async load() {
      let res = await call('/move');
      if (mode === 'home' && (res.status === 401 || res.status === 403)) {
        mode = 'demo'; // nobody is logged in: show the sample home instead of a locked door
        res = await call('/move');
      }
      if (!res.ok) throw failed('load', res);
      const { boxes, found } = await res.json();
      return { boxes: boxes.map(named), found };
    },

    /**
     * Add a box. Only what is given is sent: no name means the next free "Box N".
     * @returns {Promise<{ok: true, box: object} | {taken: true} | {full: true}>}
     */
    async add({ name, room, fragile, things } = {}) {
      const body = { room, ...(name !== undefined && { name }), ...(fragile !== undefined && { fragile }), ...(things !== undefined && { things }) };
      const res = await call('/move/boxes', { method: 'POST', body });
      if (res.status === 201) return { ok: true, box: named((await res.json()).box) };
      if (res.status === 409) return (await res.json()).error === 'too_many' ? { full: true } : { taken: true };
      throw failed('add', res);
    },

    /**
     * Change one box. `version` is the one the page saw. When somebody changed the box first, or it may not do that step, nothing
     * is changed and the box as it is now comes back as `conflict`.
     * @returns {Promise<{ok: true, box: object} | {conflict: object} | {gone: true}>}
     */
    async change(boxId, patch, version) {
      const res = await call(`/move/boxes/${encodeURIComponent(boxId)}`, { method: 'PATCH', body: { ...patch, version } });
      if (res.ok) return { ok: true, box: named((await res.json()).box) };
      if (res.status === 409) return { conflict: named((await res.json()).box) };
      if (res.status === 404) return { gone: true };
      throw failed('change', res);
    },

    /** Take a box out of the move (only while it is planned or packed). @returns {Promise<{ok: true} | {conflict: object} | {gone: true}>} */
    async remove(boxId, version) {
      const res = await call(`/move/boxes/${encodeURIComponent(boxId)}`, { method: 'DELETE', body: { version } });
      if (res.ok) return { ok: true };
      if (res.status === 409) return { conflict: named((await res.json()).box) };
      if (res.status === 404) return { gone: true };
      throw failed('remove', res);
    },

    /** The move is over: the boxes are gone, the things keep their places. */
    async finish() {
      const res = await call('/move', { method: 'DELETE' });
      if (!res.ok) throw failed('finish', res);
      return { ok: true };
    },

    /** Text the bot, as a person would ("box 3 arrived"). Only the sample home can be written to from a page: a real home is written to from iMessage. @returns {Promise<string>} the answer */
    async say(text) {
      if (mode !== 'demo') throw new Error('say needs the sample home');
      const res = await request('/api/brain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, session: id }),
        signal: AbortSignal.timeout(WAIT_MS * 2),
      });
      if (res.status === 429) return 'That was a lot of messages. Please try again in a few minutes.';
      if (!res.ok) throw failed('say', res);
      return (await res.json()).reply;
    },
  };
}
