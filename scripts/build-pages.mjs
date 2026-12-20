// Builds the pages that are written in JSX into one file each: web/labels/ -> public/labels.html, web/map/ -> public/map.html,
// web/move/ -> public/move.html, web/house-picture/ -> public/house-picture.html (the picture of the home that Chrome draws in a
// sandbox: it has no network there, so its font and logo are put into the file itself).
// The results are committed, so the server needs no build step. Run it after every change in web/ or public/qr.mjs:
//   npm run build:pages
import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PAGES = ['labels', 'map', 'move', 'house-picture'];

// Every built page bundles Preact (MIT). The licence asks for its copyright notice to travel with the code, so each bundle starts with it.
// The full text is in THIRD_PARTY.md.
export const PREACT_NOTICE = '/*! Preact, MIT License, Copyright (c) 2015-present Jason Miller. Full notice: THIRD_PARTY.md */';

/** @param {string} name a folder in web/ @returns {Promise<string>} the whole page */
export async function buildPage(name) {
  const src = path.join(ROOT, 'web', name);
  const out = await build({
    entryPoints: [path.join(src, 'main.jsx')],
    absWorkingDir: ROOT,
    bundle: true,
    write: false,
    outdir: 'out',
    minify: true,
    format: 'iife',
    target: ['safari17', 'chrome115', 'firefox120'],
    charset: 'ascii',
    legalComments: 'none',
    banner: { js: PREACT_NOTICE },
    alias: { react: 'preact/compat', 'react-dom/client': 'preact/compat/client' },
    loader: { '.jsx': 'jsx', '.woff2': 'dataurl', '.svg': 'dataurl' }, // a font or a drawing a page imports travels inside it
  });
  const text = (ext) => out.outputFiles.find((f) => f.path.endsWith(ext)).text.trim();
  const js = text('.js').replace(/<\/(script)/gi, '<\\/$1'); // the code sits inside a script element
  const page = (await readFile(path.join(src, 'page.html'), 'utf8')).replace(/\r\n/g, '\n');
  return page.replace('/*CSS*/', () => text('.css')).replace('/*JS*/', () => js);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const name of PAGES) {
    const html = await buildPage(name);
    await writeFile(path.join(ROOT, 'public', `${name}.html`), html);
    console.log(`public/${name}.html: ${(html.length / 1024).toFixed(0)} KB`);
  }
}
