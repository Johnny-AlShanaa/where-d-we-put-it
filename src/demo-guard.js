// Protection for POST /api/brain: it reaches the real model, so strangers could spend API credit.
// The route is off unless DEMO_API=1, and even then it has in-memory rate limits: per address,
// per web session and per day for the whole server.

export const DEMO_PER_IP_LIMIT = 60; // several people behind one address can try it at the same time
export const DEMO_WINDOW_MS = 10 * 60 * 1000;
export const DEMO_DAILY_LIMIT = 3000;
export const DEMO_PER_SESSION_LIMIT = 100; // messages per session per UTC day

/** True only when the env var DEMO_API is exactly "1". Read on every request. */
export function demoApiEnabled(env = process.env) {
  return env.DEMO_API === '1';
}

/**
 * The caller's address: the LAST entry of x-forwarded-for, else the socket address.
 * The app runs behind exactly one trusted proxy (Railway), which appends the address it saw to whatever the client sent.
 * Everything before that last entry is the client's own claim and can be made up, so a person could use a new "address"
 * for every request and never meet a per address limit. The last entry is the one the proxy wrote. (Without a proxy in
 * front, for example on a laptop, there is no header and the socket address is used.)
 */
export function clientIp(req) {
  const forwarded = req.headers?.['x-forwarded-for'];
  const entries = (Array.isArray(forwarded) ? forwarded : [forwarded])
    .flatMap((value) => String(value ?? '').split(','))
    .map((entry) => entry.trim())
    .filter(Boolean);
  return (entries.at(-1) || req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

export const SESSION_EXCHANGE_LIMIT = 10;
export const SESSION_EXCHANGE_WINDOW_MS = 10 * 60 * 1000;

/**
 * `limit` requests per key (an address) in any `windowMs`. Only allowed requests are counted. Used for
 * the dashboard's token exchange, in the same style as the demo guard.
 * @param {{limit?: number, windowMs?: number, now?: () => number}} [opts]
 * @returns {{check: (key: string) => {ok: true} | {ok: false, retryAfterSec: number}}}
 */
export function createWindowLimiter({ limit = SESSION_EXCHANGE_LIMIT, windowMs = SESSION_EXCHANGE_WINDOW_MS, now = Date.now } = {}) {
  const hits = new Map(); // key -> request times (ms) inside the window
  return {
    check(key) {
      const t = now();
      const k = String(key ?? 'unknown').slice(0, 80);
      const times = (hits.get(k) ?? []).filter((x) => t - x < windowMs);
      if (times.length >= limit) {
        return { ok: false, retryAfterSec: Math.max(1, Math.ceil((times[0] + windowMs - t) / 1000)) };
      }
      times.push(t);
      hits.set(k, times);
      if (hits.size > 1000) {
        for (const [key2, list] of hits) if (list.every((x) => t - x >= windowMs)) hits.delete(key2);
      }
      return { ok: true };
    },
  };
}

const utcDay = (ms) => new Date(ms).toISOString().slice(0, 10);

const secondsToMidnight = (day, t) => Math.max(1, Math.ceil((Date.parse(`${day}T00:00:00Z`) + 24 * 60 * 60 * 1000 - t) / 1000));

/**
 * Per IP: `perIp` requests in any `windowMs`. Per session key: `perSession` requests per UTC day.
 * Global: `daily` requests per UTC day.
 * Only allowed requests are counted, so a rejected one never uses up another budget.
 * @param {{perIp?: number, windowMs?: number, daily?: number, perSession?: number, now?: () => number}} [opts]
 * @returns {{check: (ip: string, sessionKey?: string) =>
 *   {ok: true} | {ok: false, scope: 'ip' | 'session' | 'day', retryAfterSec: number}}}
 */
export function createDemoGuard({
  perIp = DEMO_PER_IP_LIMIT,
  windowMs = DEMO_WINDOW_MS,
  daily = DEMO_DAILY_LIMIT,
  perSession = DEMO_PER_SESSION_LIMIT,
  now = Date.now,
} = {}) {
  const hits = new Map(); // ip -> request times (ms) inside the window
  const sessions = new Map(); // session key -> { day, count }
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
    check(ip, sessionKey) {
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
      const key = sessionKey ? String(sessionKey).slice(0, 80) : null;
      const used = key && sessions.get(key)?.day === today ? sessions.get(key).count : 0;
      if (key && used >= perSession) {
        return { ok: false, scope: 'session', retryAfterSec: secondsToMidnight(today, t) };
      }
      if (dayCount >= daily) {
        return { ok: false, scope: 'day', retryAfterSec: secondsToMidnight(today, t) };
      }

      times.push(t);
      hits.set(ip, times);
      dayCount++;
      if (key) sessions.set(key, { day: today, count: used + 1 });
      if (hits.size > 1000) prune(t); // keeps memory small however many addresses show up
      if (sessions.size > 5000) {
        for (const [k, v] of sessions) if (v.day !== today) sessions.delete(k);
      }
      return { ok: true };
    },
  };
}
