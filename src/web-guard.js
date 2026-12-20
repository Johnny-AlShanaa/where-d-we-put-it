// What every HTTP answer of server.js shares: the security headers, the plain 404 page, robots.txt. Pure functions, so
// they can be tested without starting the server.

/** Six months. No includeSubDomains and no preload: only this host is promised to be https. */
export const HSTS = 'max-age=15552000';

/** The two headers that stop another site from framing a page (clickjacking). Only frame-ancestors, no other CSP rule. */
export const FRAME_HEADERS = Object.freeze({
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy': "frame-ancestors 'none'",
});

// Pages that show a real home or the operator's numbers. /map, /move and /labels show a real home only for a visitor who is
// logged in; with ?demo=1 they show the public sample, which the front page links to and the contest site may preview.
const ALWAYS_PRIVATE = new Set(['/home', '/admin']);
const PRIVATE_UNLESS_DEMO = new Set(['/map', '/move', '/labels']);

/** Is this the public sample (?demo=1)? */
export const isDemoView = (url) => url.searchParams.get('demo') === '1';

/**
 * The frame headers a path gets, or none. /home and /admin always, except /home?demo=1, the sample dashboard that anybody may
 * open; /map, /move and /labels when they are not ?demo=1. Never the front page, the demo pages, /box, /brand or the API.
 * No page of ours embeds another one (no iframe in public/ or web/), so nothing legitimate is broken by this.
 * @param {URL} url
 * @returns {Record<string, string>}
 */
export function frameHeadersFor(url) {
  const path = url.pathname;
  if (ALWAYS_PRIVATE.has(path) && !(path === '/home' && isDemoView(url))) return FRAME_HEADERS;
  if (PRIVATE_UNLESS_DEMO.has(path) && !isDemoView(url)) return FRAME_HEADERS;
  return {};
}

/**
 * Put the shared headers on a response, before anything is written. HSTS and nosniff on every answer; no-referrer on every
 * answer but the front page (its visitor counter script may read the referrer, and nothing there is private); the frame
 * headers on the pages that show a real home (see frameHeadersFor). A page that sets one of them itself keeps its own value.
 * @param {import('node:http').ServerResponse} res
 * @param {URL} url
 */
export function applySecurityHeaders(res, url) {
  res.setHeader('Strict-Transport-Security', HSTS);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (url.pathname !== '/' && url.pathname !== '/index.html') res.setHeader('Referrer-Policy', 'no-referrer');
  for (const [name, value] of Object.entries(frameHeadersFor(url))) res.setHeader(name, value);
}

/** Does the client ask for a web page (a browser address bar does, a script or a monitor asking for JSON does not)? */
export const wantsHtml = (req) => String(req.headers?.accept ?? '').toLowerCase().includes('text/html');

export const NOT_FOUND_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Page not found</title>
<link rel="icon" href="/brand/favicon.svg" type="image/svg+xml">
<style>
  body { font: 18px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; max-width: 30rem; margin: 18vh auto 0; padding: 0 1.5rem; color: #1f2933; }
  h1 { font-size: 1.5rem; margin: 0 0 .5rem; }
  a { color: inherit; }
</style>
</head>
<body>
<h1>Page not found</h1>
<p>There is nothing at this address. <a href="/">Back to the start</a></p>
</body>
</html>
`;

/** An API path: answers are always JSON, even to a browser. */
export const isApiPath = (pathname) => pathname === '/api' || pathname.startsWith('/api/');

/**
 * The 404 answer: a small web page for a browser asking for a page, JSON for an API path and for anything that does not
 * ask for HTML. Returns what to send, so server.js (and the tests) decide how.
 * @returns {{status: 404, headers: Record<string, string>, body: string}}
 */
export function notFoundAnswer(req, pathname) {
  if (!isApiPath(pathname) && wantsHtml(req)) {
    return {
      status: 404,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' },
      body: NOT_FOUND_HTML,
    };
  }
  return { status: 404, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, body: JSON.stringify({ error: 'not found' }) };
}

/** What crawlers may read: the front page yes, a home, the operator's page and the API no. */
export const ROBOTS_TXT = 'User-agent: *\nAllow: /\nDisallow: /home\nDisallow: /admin\nDisallow: /api/\n';
