// One-time setup of the Luxor snapshot that makes the home list fast.
//
//   node --env-file=.env scripts/luxor-setup.mjs
//
// It starts a fresh Luxor Sandbox, installs Google Chrome and the fonts in it (a few minutes), checks that
// `google-chrome --version` answers, takes a snapshot of that VM, closes the VM, and proves the snapshot by
// rendering a tiny PDF from it. Progress goes to stderr. The ONLY thing printed to stdout is the snapshot
// id: put it in .env as LUXOR_SNAPSHOT_ID (and in the host's variables). The API key is read from
// LUXOR_API_KEY and is never printed. Without a snapshot the bot still works, each list just installs
// Chrome first, which is slow.
import { pathToFileURL } from 'node:url';
import { chromeVersionFrom, createLuxorRenderer, createSdkClient, INSTALL_SCRIPT, LuxorError, luxorConfigured, SANDBOX_RESOURCES } from '../src/luxor.js';

export const SNAPSHOT_NAME = 'home-list-chrome';
const decode = (bytes) => (bytes ? new TextDecoder().decode(bytes) : '');

/**
 * The whole setup against a client (the SDK, or a fake in the tests).
 * @param {object} api LuxorSandbox-like: create, createSnapshotAndWait, waitForSnapshotDurable
 * @param {{say?: (line: string) => void}} [opts]
 * @returns {Promise<{snapshotId: string | null, ok: boolean}>} ok is false when anything failed, including the test render
 */
export async function runSetup(api, { say = () => {} } = {}) {
  let session = null;
  let snapshotId = null;
  let ok = true;
  try {
    say('starting a sandbox (the base image)...');
    session = await api.create({
      name: 'home-list-setup',
      tags: ['wheres-it', 'setup'],
      ...SANDBOX_RESOURCES,
      maxDurationMs: 30 * 60_000,
      waitTimeoutMs: 180_000,
    });
    say(`sandbox ${session.id} is up`);

    say('installing Chrome and the fonts (this takes a few minutes)...');
    const install = await session.exec('bash', { args: ['-lc', INSTALL_SCRIPT], timeoutMs: 10 * 60_000 });
    if (install.status !== 'SUCCEEDED' || install.exitCode !== 0) {
      throw new Error(`the install did not finish (${install.status}, exit ${install.exitCode}): ${decode(install.stderr).trim().slice(-400)}`);
    }
    say(`Chrome says: ${chromeVersionFrom(decode(install.stdout))}`);

    const check = await session.exec('bash', {
      args: ['-lc', 'google-chrome --version && (fc-list | grep -ci "arabic" | sed "s/^/arabic font files: /") && (command -v convert >/dev/null && echo "imagemagick: yes" || echo "imagemagick: no")'],
      timeoutMs: 60_000,
    });
    if (check.status !== 'SUCCEEDED') throw new Error('Chrome does not answer after the install');
    for (const line of decode(check.stdout).trim().split(/\r?\n/)) say(line);

    say('taking the snapshot...');
    const snapshot = await api.createSnapshotAndWait(session.id, { name: SNAPSHOT_NAME, timeoutMs: 10 * 60_000 });
    snapshotId = String(snapshot.id);
    say('snapshot is ready');
  } catch (err) {
    say(`failed: ${err?.name || 'Error'}: ${String(err?.message ?? err).slice(0, 500)}`);
    ok = false;
  } finally {
    if (session) {
      try {
        await session.close();
        say('the setup sandbox is closed');
      } catch (err) {
        say(`could not close the setup sandbox (${err?.name || 'Error'}); it ends by itself at its time limit`);
      }
    }
  }
  if (!snapshotId) return { snapshotId: null, ok: false };

  try {
    say('making the snapshot durable...');
    await api.waitForSnapshotDurable(snapshotId, 5 * 60_000);
  } catch (err) {
    say(`warning: could not confirm that the snapshot is stored for good (${err?.name || 'Error'}); it is usable now`);
  }

  // A real proof: a new sandbox from the snapshot renders a tiny page to a PDF.
  try {
    say('checking the snapshot with a test render...');
    const renderer = createLuxorRenderer({ client: api, snapshotId, log: () => {} });
    const out = await renderer.renderPdf({
      html: '<!DOCTYPE html><html><head><meta charset="utf-8"><title>test</title></head><body><p>Luxor snapshot check</p></body></html>',
      timeoutMs: 120_000,
    });
    say(`test render ok: ${out.pdf.length} bytes, Chrome ${out.proof.chromeVersion}, sandbox ready in ${(out.proof.readyMs / 1000).toFixed(1)} s`);
  } catch (err) {
    const what = err instanceof LuxorError ? `${err.code} at ${err.step ?? '?'}` : err?.name || 'Error';
    say(`the snapshot was made but the test render failed (${what}). Check it in the Luxor console before using it.`);
    ok = false;
  }
  return { snapshotId, ok };
}

async function main() {
  const say = (line) => console.error(`[luxor-setup] ${line}`);
  if (!luxorConfigured()) {
    console.error(`luxor-setup needs LUXOR_API_KEY in the environment (a key that starts with lx_ or tk_) and did not find one.

Put it in .env (see .env.example), then run:
  node --env-file=.env scripts/luxor-setup.mjs

Nothing was called. Exiting.`);
    process.exit(1);
  }
  let api;
  try {
    api = await createSdkClient();
  } catch (err) {
    say(`could not start the Luxor client (${err?.name || 'Error'}): ${String(err?.message ?? err).slice(0, 200)}`);
    process.exit(1);
  }
  const { snapshotId, ok } = await runSetup(api, { say });
  if (snapshotId) {
    console.log(snapshotId);
    say('done. Put that id in .env as LUXOR_SNAPSHOT_ID.');
  }
  process.exitCode = ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main();
