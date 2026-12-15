// Where "My boxes" gets its boxes: the dashboard's own API, with the login the visitor already has (or the sample home
// of the web tester). Without a login the page shows examples and says so.
import { boxesFromItems } from './boxes.mjs';

const SESSION_RE = /^[A-Za-z0-9_-]{8,40}$/;

/** The same session id as the web tester on the companion page, so both show one sample home. */
function demoSession() {
  const fresh = 's' + Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => x.toString(16).padStart(2, '0')).join('');
  try {
    const known = localStorage.getItem('wwpi_session');
    if (SESSION_RE.test(known || '')) return known;
    localStorage.setItem('wwpi_session', fresh);
  } catch { /* private mode: a session for this visit only */ }
  return fresh;
}

/** @returns {Promise<{from: 'home' | 'demo' | 'examples' | 'offline', boxes: object[]}>} */
export async function loadHomeBoxes(examples) {
  const demo = new URLSearchParams(location.search).get('demo') === '1';
  try {
    const res = await fetch(demo ? '/api/demo/home' : '/api/home', {
      headers: demo ? { 'X-Demo-Session': demoSession() } : {},
      credentials: 'same-origin',
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) return { from: demo ? 'demo' : 'home', boxes: boxesFromItems((await res.json()).items) };
    return { from: res.status === 401 || res.status === 403 ? 'examples' : 'offline', boxes: examples };
  } catch {
    return { from: 'offline', boxes: examples };
  }
}
