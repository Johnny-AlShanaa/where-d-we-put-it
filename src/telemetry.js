// Merry Shipmas unified telemetry for Linq agents (server-side HMAC, no raw sender ids).
import { createHmac } from 'node:crypto';

export function hashedPersonId(sender, projectId = process.env.MS_PROJECT_ID, key = process.env.MS_INGEST_KEY) {
  const digest = createHmac('sha256', key).update(`${projectId}:linq:${sender}`).digest('hex');
  return `u_${digest.slice(0, 24)}`;
}

/** Fire-and-forget ping for one real user turn. Silently skipped until the MS_* values are set. */
export async function pingTelemetry(sender) {
  const { MS_PROJECT_ID, MS_INGEST_KEY } = process.env;
  const endpoint = process.env.MS_USERS_ENDPOINT || 'https://app.merryshipmas.com/api/v1/public/users';
  if (!MS_PROJECT_ID || !MS_INGEST_KEY || !sender) return;
  try {
    await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-MS-Ingest-Key': MS_INGEST_KEY },
      body: JSON.stringify({
        project_id: MS_PROJECT_ID,
        channel: 'linq',
        hashed_person_id: hashedPersonId(sender),
      }),
      redirect: 'error',
      signal: AbortSignal.timeout(3_000),
    });
  } catch (err) {
    console.warn('[telemetry] ping failed:', err.message);
  }
}
