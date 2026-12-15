// scripts/new-data-key.mjs: prints a fresh key once, or with --env adds it to a local .env file without printing
// it. Run as a real child process, the way the operator runs it, in a throwaway folder. The keys made here
// protect nothing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDataKey } from '../src/core/crypto.js';
import { addKeyToEnvText, makeKey, run } from '../scripts/new-data-key.mjs';
import { tempDir } from './protect-helpers.mjs';

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'new-data-key.mjs');

/** Run the script in `cwd`. */
const runScript = (cwd, ...args) => spawnSync(process.execPath, [SCRIPT, ...args], { cwd, encoding: 'utf8', env: { ...process.env, DATA_KEY: '' } });

const KEY_SHAPE = /^[A-Za-z0-9_-]{43}$/;

test('makeKey makes a different valid 32 byte key each time', () => {
  const keys = new Set(Array.from({ length: 20 }, makeKey));
  assert.equal(keys.size, 20);
  for (const key of keys) {
    assert.match(key, KEY_SHAPE);
    assert.equal(parseDataKey(key).length, 32);
  }
});

test('without options the key is printed on stdout, alone, and is accepted as a DATA_KEY', async (t) => {
  const dir = await tempDir(t);
  const result = runScript(dir);
  assert.equal(result.status, 0);
  const key = result.stdout.trim();
  assert.match(key, KEY_SHAPE);
  assert.equal(parseDataKey(key).length, 32);
  assert.equal(result.stdout, `${key}\n`, 'stdout is the key and a line break, nothing else');
  assert.ok(result.stderr.length > 0, 'the advice goes to stderr');
  assert.ok(!result.stderr.includes(key), 'the key is printed once');
  assert.deepEqual(await readFile(path.join(dir, '.env')).catch(() => null), null, 'no file is written without --env');
});

test('--env creates .env with the key and does not print it', async (t) => {
  const dir = await tempDir(t);
  const result = runScript(dir, '--env');
  assert.equal(result.status, 0);
  const text = await readFile(path.join(dir, '.env'), 'utf8');
  const [, key] = /^DATA_KEY=(.+)\n$/.exec(text) ?? [];
  assert.match(key ?? '', KEY_SHAPE);
  assert.equal(parseDataKey(key).length, 32);
  assert.ok(!result.stdout.includes(key) && !result.stderr.includes(key), 'the key is not printed');
  assert.match(result.stdout, /not shown/);
});

test('--env appends to an existing .env and keeps what was there, with or without a final line break', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, '.env');
  await writeFile(file, 'PORT=3000\nOTHER=1');
  assert.equal(runScript(dir, '--env').status, 0);
  const text = await readFile(file, 'utf8');
  assert.match(text, /^PORT=3000\nOTHER=1\nDATA_KEY=[A-Za-z0-9_-]{43}\n$/);
});

test('--env fills an empty DATA_KEY= line, in place, and keeps the lines around it', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, '.env');
  await writeFile(file, '# keys\nMIRROR_NUMBERS=\nDATA_KEY=\nPORT=3000\n');
  assert.equal(runScript(dir, '--env').status, 0);
  const lines = (await readFile(file, 'utf8')).split('\n');
  assert.equal(lines[0], '# keys');
  assert.equal(lines[1], 'MIRROR_NUMBERS=');
  assert.match(lines[2], /^DATA_KEY=[A-Za-z0-9_-]{43}$/);
  assert.equal(lines[3], 'PORT=3000');
  assert.equal(lines.filter((l) => l.startsWith('DATA_KEY')).length, 1);
});

test('--env refuses when .env already has a DATA_KEY: the file is untouched, exit 1, nothing printed about the key', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, '.env');
  const existing = 'PORT=3000\nDATA_KEY=Twfsmw--pN0ICmlyiqsH89pfKy6AVJE-jLai70Gwjm4\n';
  await writeFile(file, existing);
  const result = runScript(dir, '--env');
  assert.equal(result.status, 1);
  assert.equal(await readFile(file, 'utf8'), existing);
  assert.match(result.stderr, /already has a DATA_KEY/);
  assert.ok(!(result.stdout + result.stderr).includes('Twfsmw'), 'the existing key is not printed either');
  assert.equal(result.stdout, '');
});

test('--env refuses a quoted or exported DATA_KEY too, and a key with a comment after it', async (t) => {
  const dir = await tempDir(t);
  const file = path.join(dir, '.env');
  for (const line of ['export DATA_KEY=abc', 'DATA_KEY="abc"', "DATA_KEY='abc'", '  DATA_KEY = abc', 'DATA_KEY=abc # mine']) {
    await writeFile(file, `${line}\n`);
    assert.equal(runScript(dir, '--env').status, 1, line);
    assert.equal(await readFile(file, 'utf8'), `${line}\n`, line);
  }
});

test('an empty DATA_KEY in every spelling counts as no key', () => {
  for (const line of ['DATA_KEY=', 'DATA_KEY=""', "DATA_KEY=''", 'DATA_KEY=   ', 'export DATA_KEY=', 'DATA_KEY= # fill me']) {
    const added = addKeyToEnvText(`${line}\n`, 'NEWKEY');
    assert.equal(added.ok, true, line);
    assert.equal(added.text, 'DATA_KEY=NEWKEY\n', line);
  }
});

test('a commented line and other names that start the same are not a DATA_KEY', () => {
  const text = '# DATA_KEY=old\nDATA_KEY_NOTES=abc\nXDATA_KEY=abc\n';
  const added = addKeyToEnvText(text, 'NEWKEY');
  assert.equal(added.ok, true);
  assert.equal(added.text, `${text}DATA_KEY=NEWKEY\n`);
});

test('Windows line breaks are kept', () => {
  assert.equal(addKeyToEnvText('A=1\r\nDATA_KEY=\r\nB=2\r\n', 'K').text, 'A=1\r\nDATA_KEY=K\r\nB=2\r\n');
  assert.equal(addKeyToEnvText('A=1\r\n', 'K').text, 'A=1\r\nDATA_KEY=K\r\n');
  assert.equal(addKeyToEnvText('', 'K').text, 'DATA_KEY=K\n');
});

test('--file picks another file, and needs --env', async (t) => {
  const dir = await tempDir(t);
  const other = path.join(dir, 'local.env');
  const result = runScript(dir, '--env', '--file', 'local.env');
  assert.equal(result.status, 0);
  assert.match(await readFile(other, 'utf8'), /^DATA_KEY=[A-Za-z0-9_-]{43}\n$/);
  assert.deepEqual(await readFile(path.join(dir, '.env')).catch(() => null), null);

  const alone = runScript(dir, '--file', 'x.env');
  assert.equal(alone.status, 1);
  assert.match(alone.stderr, /--file only goes with --env/);
  assert.equal(alone.stdout, '', 'no key is printed on a usage error');
});

test('an unknown option is a usage error that prints no key', async (t) => {
  const dir = await tempDir(t);
  const result = runScript(dir, '--nope');
  assert.equal(result.status, 1);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /Usage/);
});

test('run() takes its output functions, so nothing needs a terminal', async (t) => {
  const dir = await tempDir(t);
  const out = [];
  const err = [];
  assert.equal(run([], { out: (s) => out.push(s), err: (s) => err.push(s), cwd: dir }), 0);
  assert.equal(out.length, 1);
  assert.match(out[0], KEY_SHAPE);
  assert.equal(err.length, 1);
});
