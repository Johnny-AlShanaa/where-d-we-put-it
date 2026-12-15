// Make a new DATA_KEY (docs/PRIVACY.md): 32 random bytes as base64url, 43 characters.
//
//   node scripts/new-data-key.mjs          prints the key, once, to this terminal. Paste it into the hosting
//                                          settings (and keep a copy somewhere safe: without it the data
//                                          cannot be read again).
//   node scripts/new-data-key.mjs --env    appends DATA_KEY=<key> to the local .env and does NOT print it.
//                                          It refuses when .env already has a DATA_KEY with a value. An empty
//                                          DATA_KEY= line (copied from .env.example) is filled in.
//   --file <path>                          use another file than ./.env with --env
//
// This is the only place a key is ever printed, and only when the operator runs it. Never run it where
// the output is logged or shared, and never paste the key in a chat, an issue or a commit.
import crypto from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const USAGE = `Usage:
  node scripts/new-data-key.mjs                  print a new key (paste it into the hosting settings)
  node scripts/new-data-key.mjs --env            add DATA_KEY=<key> to ./.env without printing it
  node scripts/new-data-key.mjs --env --file F   the same for the file F`;

/** A fresh key: 32 random bytes, base64url. */
export const makeKey = () => crypto.randomBytes(32).toString('base64url');

const KEY_LINE = /^(\s*(?:export\s+)?DATA_KEY\s*=)(.*)$/;

/**
 * Put a key into the text of an env file. Returns the new text, or an error reason.
 * @returns {{ok: true, text: string} | {ok: false, reason: 'has_key'}}
 */
export function addKeyToEnvText(text, key) {
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  let emptyAt = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = KEY_LINE.exec(lines[i]);
    if (!m) continue;
    const value = m[2].replace(/\s+#.*$/, '').trim().replace(/^(['"])(.*)\1$/, '$2').trim();
    if (value) return { ok: false, reason: 'has_key' };
    if (emptyAt < 0) emptyAt = i;
  }
  if (emptyAt >= 0) {
    lines[emptyAt] = `DATA_KEY=${key}`;
    return { ok: true, text: lines.join(eol) };
  }
  const body = text === '' || text.endsWith('\n') ? text : text + eol;
  return { ok: true, text: `${body}DATA_KEY=${key}${eol}` };
}

/**
 * @param {string[]} argv
 * @param {{out?: (s: string) => void, err?: (s: string) => void, cwd?: string}} [io]
 * @returns {number} exit code
 */
export function run(argv, { out = console.log, err = console.error, cwd = process.cwd() } = {}) {
  let values;
  try {
    ({ values } = parseArgs({ args: argv, options: { env: { type: 'boolean' }, file: { type: 'string' } } }));
  } catch (e) {
    err(`${e.message}\n${USAGE}`);
    return 1;
  }
  if (values.file && !values.env) {
    err(`--file only goes with --env.\n${USAGE}`);
    return 1;
  }
  const key = makeKey();
  if (!values.env) {
    out(key);
    err('Paste this into the hosting settings as DATA_KEY and keep a copy somewhere safe. It is shown only now.');
    return 0;
  }
  const file = path.resolve(cwd, values.file || '.env');
  const before = existsSync(file) ? readFileSync(file, 'utf8') : '';
  const added = addKeyToEnvText(before, key);
  if (!added.ok) {
    err(`${path.basename(file)} already has a DATA_KEY. Nothing was changed. (Replacing a key would make the stored data unreadable.)`);
    return 1;
  }
  writeFileSync(file, added.text, { mode: 0o600 });
  out(`DATA_KEY was added to ${path.basename(file)} (not shown). Keep a copy of the file somewhere safe: without the key the data cannot be read again.`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) process.exit(run(process.argv.slice(2)));
