// Brand assets for the companion page: the static route GET /brand/* and the public base URL used in
// the share tags. Nothing here touches the database, photos or the network.
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';

const TYPES = {
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/**
 * Where a request path under /brand/ points to, or null when it must not be served.
 * `rel` is the raw part after "/brand/" (still percent-encoded, as it came in the URL).
 * Refused: any percent sign (so no encoded dots, slashes or null bytes, and no double encoding),
 * backslashes, colons, null bytes, absolute paths, empty segments, dot segments and dotfiles,
 * and every extension that is not listed above. The resolved path must also stay inside `dir`.
 */
export function brandFilePath(dir, rel) {
  if (typeof rel !== 'string' || rel === '' || rel.length > 200) return null;
  if (/[%\\:\0]/.test(rel)) return null;
  const segments = rel.split('/');
  if (segments.some((s) => s === '' || s.startsWith('.'))) return null;
  const type = TYPES[path.extname(rel).toLowerCase()];
  if (!type) return null;
  const root = path.resolve(dir);
  const file = path.resolve(root, ...segments);
  if (!file.startsWith(root + path.sep)) return null;
  return { file, type };
}

/** Serve one brand file. Returns true when it answered, false when the caller should send the 404. */
export async function serveBrand(res, dir, rel) {
  const hit = brandFilePath(dir, rel);
  if (!hit) return false;
  let body;
  try {
    if (!(await stat(hit.file)).isFile()) return false;
    body = await readFile(hit.file);
  } catch {
    return false;
  }
  const headers = {
    'Content-Type': hit.type,
    'Content-Length': body.length,
    'Cache-Control': 'public, max-age=86400',
    'X-Content-Type-Options': 'nosniff',
  };
  if (hit.type === 'image/svg+xml') headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'";
  res.writeHead(200, headers);
  res.end(body);
  return true;
}

// ---- the absolute address used by the Open Graph and Twitter card tags ----

const BASE_RE = /^https?:\/\/[A-Za-z0-9][A-Za-z0-9.-]{0,252}(?::\d{1,5})?$/;

/** The base URL if it is a plain http(s) origin (no path, no credentials, no odd characters), else ''. */
export function safeBaseUrl(value) {
  const v = String(value ?? '').trim().replace(/\/+$/, '');
  return BASE_RE.test(v) ? v : '';
}

/**
 * The public origin of this site, without a trailing slash. PUBLIC_URL wins when it is set (a bad
 * value gives '' on purpose: a typo must never fall back to a header an outsider controls). Otherwise
 * it is built from x-forwarded-proto (https or http, else http) and the Host header. '' means
 * "use relative paths and leave og:url out".
 */
export function publicBaseUrl(publicUrl, headers = {}) {
  if (String(publicUrl ?? '').trim()) return safeBaseUrl(publicUrl);
  const proto = String(headers['x-forwarded-proto'] ?? '').split(',')[0].trim().toLowerCase() === 'https' ? 'https' : 'http';
  return safeBaseUrl(`${proto}://${String(headers.host ?? '').trim()}`);
}
