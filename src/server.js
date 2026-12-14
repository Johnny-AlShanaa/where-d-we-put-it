// HTTP server: companion page, judge endpoints and the Linq webhook. No dependencies.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyWebhook, parseInbound } from './linq.js';
import { db, DATA_DIR, firstTimeEvent, logTurn, recentTurns } from './store.js';
import { pseudonym, redact } from './privacy.js';
import { pingTelemetry } from './telemetry.js';
import { handleInbound } from './agent.js';
import { createBrain } from './brain.js';
import { deliverReply } from './deliver.js';
import { clientIp, createDemoGuard, demoApiEnabled } from './demo-guard.js';
import * as media from './media.js';

const PORT = Number(process.env.PORT || 3000);
const IS_PROD = process.env.NODE_ENV === 'production';
const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const STARTED = Date.now();

if (IS_PROD && !process.env.LINQ_WEBHOOK_SECRET) {
  console.error('LINQ_WEBHOOK_SECRET is required in production. Refusing to start.');
  process.exit(1);
}

// The AI brain. The model id only ever comes from the AI_MODEL env var. If it cannot be created
// (for example no API key yet) the server still starts and answers with the "please try again" reply.
let brain;
try {
  brain = createBrain({ apiKey: process.env.ANTHROPIC_API_KEY, model: process.env.AI_MODEL });
} catch (err) {
  console.error('[brain] not available:', err.message);
  brain = {
    think: async () => {
      throw err;
    },
  };
}

// uploadsEnabled: photos may be uploaded to Linq ahead of time (needs the Linq key).
const agentDeps = { db, brain, media, dataDir: DATA_DIR, uploadsEnabled: Boolean(process.env.LINQ_API_KEY) };
const demoGuard = createDemoGuard();

function readBody(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

async function companionPage(res) {
  let html = await readFile(path.join(PUBLIC_DIR, 'index.html'), 'utf8');
  const number = process.env.LINQ_NUMBER || '';
  const slug = process.env.MS_PROJECT_SLUG || '';
  const tracker = slug
    ? `<script defer src="https://app.merryshipmas.com/u.js" data-project="${slug.replace(/[^\w-]/g, '')}"></script>`
    : '';
  html = html
    .replaceAll('{{LINQ_NUMBER}}', number.replace(/[^\d+]/g, ''))
    .replace('{{MS_TRACKER}}', tracker);
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
  res.end(html);
}

async function handleWebhook(req, res) {
  const raw = await readBody(req);
  const secret = process.env.LINQ_WEBHOOK_SECRET;
  if (secret) {
    const check = verifyWebhook(secret, raw, req.headers);
    if (!check.ok) {
      console.warn('[webhook] rejected:', check.reason);
      return json(res, 401, { error: 'invalid signature' });
    }
  } else {
    console.warn('[webhook] no LINQ_WEBHOOK_SECRET set, accepting unverified event (development only)');
  }

  let event;
  try {
    event = JSON.parse(raw.toString('utf8'));
  } catch {
    return json(res, 400, { error: 'invalid json' });
  }

  // Answer Linq fast (10 s timeout), then do the work.
  json(res, 200, { ok: true });

  if (event.event_type !== 'message.received') return;
  if (!firstTimeEvent(event.event_id)) return;
  processInbound(event).catch((err) => console.error('[agent] failed:', err.message));
}

async function processInbound(event) {
  const msg = parseInbound(event);
  if (!msg.chatId || !msg.sender) return;
  const who = pseudonym(msg.sender);
  console.log(`[in] ${who} via ${msg.service || '?'}: ${redact(msg.text, 80)} (+${msg.media.length} media)`);
  logTurn({ who, direction: 'in', text: redact(msg.text), media: msg.media.length });
  pingTelemetry(msg.sender);

  if (msg.isGroup) return; // group chats come later

  const reply = await handleInbound(msg, agentDeps);
  if (!reply) return;
  // If the photos make the send fail, the text goes out alone: the answer is never lost.
  const { mediaSent } = await deliverReply(msg.chatId, reply.parts);
  logTurn({ who, direction: 'out', text: redact(reply.summary), media: mediaSent });
  console.log(`[out] ${who}: ${redact(reply.summary, 80)}`);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /' || route === 'GET /index.html') return await companionPage(res);
    if (route === 'GET /api/health') {
      return json(res, 200, { ok: true, uptime_s: Math.round((Date.now() - STARTED) / 1000) });
    }
    if (route === 'GET /api/turns') return json(res, 200, { turns: recentTurns(5) });
    if (route === 'POST /api/brain') {
      // Reaches the real model, so it is off unless DEMO_API=1, and rate limited when on.
      if (!demoApiEnabled()) return json(res, 404, { error: 'not found' });
      const verdict = demoGuard.check(clientIp(req));
      if (!verdict.ok) {
        console.warn(`[api] /api/brain over the ${verdict.scope === 'ip' ? 'per address' : 'daily'} limit`);
        return json(res, 429, { error: 'too many requests, try again later' }, { 'Retry-After': String(verdict.retryAfterSec) });
      }
      let body;
      try {
        body = JSON.parse((await readBody(req, 20_000)).toString('utf8') || '{}');
      } catch {
        return json(res, 400, { error: 'invalid json' });
      }
      const text = typeof body.text === 'string' ? body.text : typeof body.message === 'string' ? body.message : '';
      // Same brain, no phone: a fixed demo sender, nothing is sent anywhere.
      const result = await handleInbound(
        { eventId: undefined, chatId: undefined, isGroup: false, sender: 'demo:api', service: 'api', text, media: [] },
        agentDeps,
      );
      return json(res, 200, { reply: result ? result.summary : '' });
    }
    if (route === 'POST /webhook' || route === 'POST /api/linq/webhook') return await handleWebhook(req, res);

    json(res, 404, { error: 'not found' });
  } catch (err) {
    console.error('[http]', err.message);
    if (!res.headersSent) json(res, 500, { error: 'server error' });
  }
});

/**
 * One neutral call at boot, never sent to anyone, so the model side prepares the structured output
 * schema before the first real user waits for it. Logs one line: ok or the error code, and the time.
 */
function warmUpBrain() {
  if (!process.env.ANTHROPIC_API_KEY || !process.env.AI_MODEL || process.env.BRAIN_WARMUP === '0') return;
  const started = Date.now();
  brain.think({ text: 'hello', catalog: [], places: [] }).then(
    () => console.log(`[warmup] ok ${Date.now() - started}ms`),
    (err) => console.warn(`[warmup] error ${err?.code || 'UNKNOWN'} ${Date.now() - started}ms`),
  );
}

server.listen(PORT, () => {
  console.log(`Listening on http://localhost:${PORT}  (webhook: POST /webhook)`);
  warmUpBrain();
});
