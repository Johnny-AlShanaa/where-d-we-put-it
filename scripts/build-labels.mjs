// Builds the label maker into one file: web/labels/ -> public/labels.html. The result is committed, so the server needs
// no build step. Run it after every change in web/labels/ or public/qr.mjs:  npm run build:labels
import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ROOT, 'web', 'labels');
export const OUT = path.join(ROOT, 'public', 'labels.html');

/** @returns {Promise<string>} the whole page */
export async function buildLabels() {
  const out = await build({
    entryPoints: [path.join(SRC, 'main.jsx')],
    absWorkingDir: ROOT,
    bundle: true,
    write: false,
    outdir: 'out',
    minify: true,
    format: 'iife',
    target: ['safari17', 'chrome115', 'firefox120'],
    charset: 'ascii',
    legalComments: 'none',
    alias: { react: 'preact/compat', 'react-dom/client': 'preact/compat/client' },
    loader: { '.jsx': 'jsx' },
  });
  const text = (ext) => out.outputFiles.find((f) => f.path.endsWith(ext)).text.trim();
  const js = text('.js').replace(/<\/(script)/gi, '<\\/$1'); // the code sits inside a script element
  const page = (await readFile(path.join(SRC, 'page.html'), 'utf8')).replace(/\r\n/g, '\n');
  return page.replace('/*CSS*/', () => text('.css')).replace('/*JS*/', () => js);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const html = await buildLabels();
  await writeFile(OUT, html);
  console.log(`public/labels.html: ${(html.length / 1024).toFixed(0)} KB`);
}
