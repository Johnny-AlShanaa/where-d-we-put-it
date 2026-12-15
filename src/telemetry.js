// Merry Shipmas unified telemetry for Linq agents (server-side HMAC, no raw sender ids).
import { createHmac } from 'node:crypto';

/** The contest's project id is the project slug, so the slug alone is enough. */
export const telemetryProjectId = (env = process.env) => env.MS_PROJECT_ID || env.MS_PROJECT_SLUG || '';

let confirmed = false; // one log line for the first ping that was accepted

export function hashedPersonId(sender, projectId = telemetryProjectId(), key = process.env.MS_INGEST_KEY) {
  const digest = createHmac('sha256', key).update(`${projectId}:linq:${sender}`).digest('hex');
  return `u_${digest.slice(0, 24)}`;
}

/** Fire-and-forget ping for one real user turn. Silently skipped until the key is set. Never logs the sender or the key. */
export async function pingTelemetry(sender) {
  const { MS_INGEST_KEY } = process.env;
  const projectId = telemetryProjectId();
  const endpoint = process.env.MS_USERS_ENDPOINT || 'https://app.merryshipmas.com/api/v1/public/users';
  if (!projectId || !MS_INGEST_KEY || !sender) return;
  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MS-Ingest-Key': MS_INGEST_KEY },
      body: JSON.stringify({
        project_id: projectId,
        channel: 'linq',
        hashed_person_id: hashedPersonId(sender),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) console.warn(`[telemetry] ping refused: HTTP ${res.status}`);
    else if (!confirmed) {
      confirmed = true;
      console.log('[telemetry] first ping accepted');
    }
  } catch (err) {
    console.warn('[telemetry] ping failed:', err.message);
  }
}
