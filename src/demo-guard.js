// Protection for POST /api/brain: it reaches the real model, so strangers could spend API credit.
// The route is off unless DEMO_API=1, and even then it has an in-memory rate limit.

export const DEMO_PER_IP_LIMIT = 20;
export const DEMO_WINDOW_MS = 10 * 60 * 1000;
export const DEMO_DAILY_LIMIT = 300;

/** True only when the env var DEMO_API is exactly "1". Read on every request. */
export function demoApiEnabled(env = process.env) {
  return env.DEMO_API === '1';
}

/**
 * The caller's address: first entry of x-forwarded-for, else the socket address.
 * (A client can send its own x-forwarded-for, so the daily cap is the real budget limit.)
 */
export function clientIp(req) {
  const forwarded = req.headers?.['x-forwarded-for'];
  const first = String((Array.isArray(forwarded) ? forwarded[0] : forwarded) ?? '')
    .split(',')[0]
    .trim();
  return (first || req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Per IP: `perIp` requests in any `windowMs`. Global: `daily` requests per UTC day.
 * Only allowed requests are counted, so a rejected one never uses up the shared budget.
 * @param {{perIp?: number, windowMs?: number, daily?: number, now?: () => number}} [opts]
 * @returns {{check: (ip: string) => {ok: true} | {ok: false, scope: 'ip' | 'day', retryAfterSec: number}}}
 */
export function createDemoGuard({ perIp = DEMO_PER_IP_LIMIT, windowMs = DEMO_WINDOW_MS, daily = DEMO_DAILY_LIMIT, now = Date.now } = {}) {
  const hits = new Map(); // ip -> request times (ms) inside the window
  let day = utcDay(now());
  let dayCount = 0;

  function prune(t) {
    for (const [ip, times] of hits) {
      const fresh = times.filter((x) => t - x < windowMs);
      if (fresh.length === 0) hits.delete(ip);
      else if (fresh.length !== times.length) hits.set(ip, fresh);
    }
  }

  return {
    check(ip) {
      const t = now();
      const today = utcDay(t);
      if (today !== day) {
        day = today;
        dayCount = 0;
      }

      const times = (hits.get(ip) ?? []).filter((x) => t - x < windowMs);
      if (times.length >= perIp) {
        return { ok: false, scope: 'ip', retryAfterSec: Math.max(1, Math.ceil((times[0] + windowMs - t) / 1000)) };
      }
      if (dayCount >= daily) {
        const nextMidnight = Date.parse(`${today}T00:00:00Z`) + 24 * 60 * 60 * 1000;
        return { ok: false, scope: 'day', retryAfterSec: Math.max(1, Math.ceil((nextMidnight - t) / 1000)) };
      }

      times.push(t);
      hits.set(ip, times);
      dayCount++;
      if (hits.size > 1000) prune(t); // keeps memory small however many addresses show up
      return { ok: true };
    },
  };
}
