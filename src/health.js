// GET /api/health: is the server alive AND can it reach its database. A free uptime monitor reads this, so it must
// fail when the database does. One trivial query (SELECT 1), no model call and no network call, so it stays fast.
import { errorKind } from './privacy.js';

/**
 * @param {{db: {prepare: Function}, startedAt: number, now?: () => number, log?: (line: string) => void}} opts
 * @returns {{status: 200, body: {ok: true, uptime_s: number, node: string}} | {status: 503, body: {ok: false}}}
 *   The 503 answer never says why (no error text, no path); the log gets the kind of the error only.
 */
export function healthCheck({ db, startedAt, now = Date.now, log = console.error }) {
  try {
    db.prepare('SELECT 1 AS ok').get();
  } catch (err) {
    log(`[health] the database check failed: ${errorKind(err)}`);
    return { status: 503, body: { ok: false } };
  }
  // node: DATA_KEY needs 22.16 or newer
  return { status: 200, body: { ok: true, uptime_s: Math.round((now() - startedAt) / 1000), node: process.versions.node } };
}
