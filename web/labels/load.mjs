// Where "My boxes" gets its boxes: the dashboard's own API, with the login the visitor already has (or the sample home
// of the web tester). Without a login the page shows examples and says so.
import { demoSession } from '../demo-session.mjs';
import { boxesFromItems } from './boxes.mjs';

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
