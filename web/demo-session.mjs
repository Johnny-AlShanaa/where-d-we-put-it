// The session id of the sample home. The front page, the labels and the map share it, so all three show the same home.
export const SESSION_RE = /^[A-Za-z0-9_-]{8,40}$/;

export function demoSession() {
  const fresh = 's' + Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => x.toString(16).padStart(2, '0')).join('');
  try {
    const known = localStorage.getItem('wwpi_session');
    if (SESSION_RE.test(known || '')) return known;
    localStorage.setItem('wwpi_session', fresh);
  } catch { /* private mode: a session for this visit only */ }
  return fresh;
}
