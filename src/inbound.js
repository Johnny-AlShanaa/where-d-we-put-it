// One inbound Linq message, start to finish: log it, ask the agent, send the answer, log that too.
// Kept out of server.js so the logging can be tested with fakes (no network, no real phone numbers).
//
// What the console may show per message: the pseudonym, the direction, the text length, the media
// count and, for the answer, the total milliseconds from webhook receipt until the send finished.
// Never the text itself, never a phone number. The redacted text goes only to the turns mirror in
// the database (logTurn), which GET /api/turns serves.
import { parseInbound } from './linq.js';
import { logTurn } from './store.js';
import { pseudonym, redact } from './privacy.js';
import { pingTelemetry } from './telemetry.js';
import { handleInbound } from './agent.js';
import { deliverReply } from './deliver.js';

/**
 * A failure as one safe log phrase. An error answered by another service (it has a status) may quote
 * what we sent, so only its status is shown; other errors show their code or name and a redacted message.
 */
export function safeError(err) {
  if (err?.status) return `HTTP ${err.status}`;
  const message = err?.message ? `: ${redact(err.message, 120)}` : '';
  return `${err?.code || err?.name || 'Error'}${message}`;
}

/** One log line. Only numbers and the pseudonym go in: `text` is measured, never printed. */
export function turnLine({ who, direction, text = '', media = 0, ms }) {
  const parts = [`[turn] who=${who}`, `dir=${direction}`, `len=${String(text ?? '').length}`, `media=${media}`];
  if (ms !== undefined) parts.push(`ms=${ms}`);
  return parts.join(' ');
}

/**
 * @param {{agentDeps: object, handle?: Function, deliver?: Function, record?: Function,
 *          ping?: Function, log?: (line: string) => void, now?: () => number}} opts
 *   Everything but agentDeps is injectable for tests.
 * @returns {(event: object, receivedAt?: number) => Promise<void>}
 */
export function createInboundProcessor({
  agentDeps,
  handle = handleInbound,
  deliver = deliverReply,
  record = logTurn,
  ping = pingTelemetry,
  log = console.log,
  now = Date.now,
}) {
  return async function processInbound(event, receivedAt = now()) {
    const msg = parseInbound(event);
    if (!msg.chatId || !msg.sender) return;
    const who = pseudonym(msg.sender);
    log(turnLine({ who, direction: 'in', text: msg.text, media: msg.media.length }));
    record({ who, direction: 'in', text: redact(msg.text), media: msg.media.length });
    ping(msg.sender);

    if (msg.isGroup) return; // group chats come later

    const reply = await handle(msg, agentDeps);
    if (!reply) return;
    // If the photos make the send fail, the text goes out alone: the answer is never lost.
    const { mediaSent } = await deliver(msg.chatId, reply.parts);
    record({ who, direction: 'out', text: redact(reply.summary), media: mediaSent });
    log(turnLine({ who, direction: 'out', text: reply.summary, media: mediaSent, ms: now() - receivedAt }));
  };
}
