// SQLite storage (node:sqlite, built into Node 22). Linq deletes message content after 24 h,
// so everything we need later is kept here.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';

const dataDir = path.resolve(process.env.DATA_DIR || './data');
mkdirSync(dataDir, { recursive: true });
const db = new DatabaseSync(path.join(dataDir, 'app.db'));

db.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS processed_events (
    event_id TEXT PRIMARY KEY,
    at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    who TEXT NOT NULL,
    direction TEXT NOT NULL CHECK (direction IN ('in', 'out')),
    text TEXT NOT NULL DEFAULT '',
    media INTEGER NOT NULL DEFAULT 0
  );
`);

const insertEvent = db.prepare('INSERT OR IGNORE INTO processed_events (event_id, at) VALUES (?, ?)');
const insertTurn = db.prepare('INSERT INTO turns (at, who, direction, text, media) VALUES (?, ?, ?, ?, ?)');
const lastTurns = db.prepare('SELECT at, who, direction, text, media FROM turns ORDER BY id DESC LIMIT ?');

/** True the first time an event id is seen (Linq delivers at least once). */
export function firstTimeEvent(eventId) {
  if (!eventId) return true;
  return insertEvent.run(eventId, Date.now()).changes === 1;
}

/** Store one turn. Text must already be redacted, `who` must already be a pseudonym. */
export function logTurn({ who, direction, text = '', media = 0 }) {
  insertTurn.run(Date.now(), who, direction, text, media);
}

export function recentTurns(limit = 5) {
  return lastTurns.all(limit).map((r) => ({
    at: new Date(r.at).toISOString(),
    who: r.who,
    direction: r.direction,
    text: r.text,
    media: r.media,
  }));
}
