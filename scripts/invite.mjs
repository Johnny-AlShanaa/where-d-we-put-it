// Add family members to a home in advance, with their default language. Run by the home owner on the
// machine that has the database (same DATA_DIR and TURNS_SALT as the server, so the hashes match):
//
//   node --env-file=.env scripts/invite.mjs add --home TEA-31 --contact "+49 151 2345 6789" --lang de [--name Mom]
//   node --env-file=.env scripts/invite.mjs list --home TEA-31
//   node --env-file=.env scripts/invite.mjs remove --home TEA-31 --id 3
//
// The contact is only hashed and never printed or stored: a list shows the last 2 digits of a phone
// or the first letter and domain of an e-mail. The first message from that contact puts them into the home.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { DATA_DIR, db as defaultDb } from '../src/store.js';
import { findHomeByCode } from '../src/core/homes.js';
import { SUPPORTED_LANGS, addInvite, contactHint, listInvites, normalizeContact, removeInvite } from '../src/core/invites.js';

const USAGE = `Usage:
  node --env-file=.env scripts/invite.mjs add --home CODE --contact PHONE_OR_EMAIL --lang ${SUPPORTED_LANGS.join('|')} [--name NAME]
  node --env-file=.env scripts/invite.mjs list --home CODE
  node --env-file=.env scripts/invite.mjs remove --home CODE --id N`;

const ADD_FAILURES = {
  invalid_contact: 'That is not a valid phone number (with country code, like +49...) or e-mail address.',
  invalid_lang: `The language must be one of: ${SUPPORTED_LANGS.join(', ')}.`,
  unknown_home: 'No home with that code.',
  already_member: 'That contact is already a member of a home.',
};

const isoDay = (ms) => new Date(ms).toISOString().slice(0, 10);

/**
 * Run one command.
 * @param {string[]} argv arguments after the script name
 * @param {{db: object, out?: (line: string) => void, err?: (line: string) => void, now?: number}} io
 * @returns {number} the exit code: 0 done, 1 error
 */
export function run(argv, { db, out = console.log, err = console.error, now = Date.now() }) {
  const fail = (message) => {
    err(message);
    return 1;
  };

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        home: { type: 'string' },
        contact: { type: 'string' },
        lang: { type: 'string' },
        name: { type: 'string' },
        id: { type: 'string' },
      },
    });
  } catch (e) {
    return fail(`${e.message}\n${USAGE}`);
  }
  const { values, positionals } = parsed;
  const [command] = positionals;
  if (!['add', 'list', 'remove'].includes(command) || positionals.length !== 1) return fail(USAGE);
  if (!values.home) return fail(`--home is required.\n${USAGE}`);

  const home = findHomeByCode(db, values.home);
  if (!home) return fail('No home with that code.');

  if (command === 'list') {
    const rows = listInvites(db, home.id);
    if (rows.length === 0) out('No open invites.');
    for (const r of rows) out(`${r.id}  ${r.lang}  ${r.hint}  ${r.name ?? '-'}  ${isoDay(r.created_at)}`);
    return 0;
  }

  if (command === 'remove') {
    if (!/^\d+$/.test(values.id ?? '')) return fail(`--id must be a number.\n${USAGE}`);
    const id = Number(values.id);
    if (!removeInvite(db, home.id, id).ok) return fail(`No invite ${id} in that home.`);
    out(`Removed invite ${id}.`);
    return 0;
  }

  if (!values.contact || !values.lang) return fail(`--contact and --lang are required.\n${USAGE}`);
  const result = addInvite(db, { homeId: home.id, contact: values.contact, lang: values.lang.toLowerCase(), name: values.name, now });
  if (!result.ok) return fail(ADD_FAILURES[result.reason] ?? 'Could not add the invite.');
  out(`Added invite ${result.id} (${contactHint(normalizeContact(values.contact))}, ${values.lang.toLowerCase()}).`);
  return 0;
}

function main() {
  const file = path.join(DATA_DIR, 'app.db');
  if (!existsSync(file)) {
    console.error('No database found in the data folder. Run this where the server keeps its data (DATA_DIR).');
    process.exit(1);
  }
  defaultDb.exec('PRAGMA busy_timeout = 3000'); // the server may be writing at the same moment
  process.exit(run(process.argv.slice(2), { db: defaultDb }));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) main();
