// Copies the third-party libraries the extension ships with from node_modules
// into extension/vendor, so the extension itself needs no build step.
// Run `npm install` first, then `npm run vendor`.

import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const modules = path.join(root, 'node_modules');
const out = path.join(root, 'extension/vendor');

const copy = (from, to) => {
  const source = path.join(modules, from);
  const target = path.join(out, to);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.cpSync(source, target, { recursive: true });
};

fs.rmSync(out, { recursive: true, force: true });

// pdf.js: the library, its worker, the viewer component and the data files it loads on demand
copy('pdfjs-dist/build/pdf.min.mjs', 'pdfjs/pdf.min.mjs');
copy('pdfjs-dist/build/pdf.worker.min.mjs', 'pdfjs/pdf.worker.min.mjs');
copy('pdfjs-dist/web/pdf_viewer.mjs', 'pdfjs/web/pdf_viewer.mjs');
copy('pdfjs-dist/web/pdf_viewer.css', 'pdfjs/web/pdf_viewer.css');
copy('pdfjs-dist/web/images', 'pdfjs/web/images');
for (const dir of ['cmaps', 'standard_fonts', 'wasm', 'iccs']) copy(`pdfjs-dist/${dir}`, `pdfjs/${dir}`);
copy('pdfjs-dist/LICENSE', 'pdfjs/LICENSE');

// KaTeX: only the woff2 fonts, which every supported browser uses
copy('katex/dist/katex.mjs', 'katex/katex.mjs');
copy('katex/dist/katex.min.css', 'katex/katex.min.css');
for (const font of fs.readdirSync(path.join(modules, 'katex/dist/fonts'))) {
  if (font.endsWith('.woff2')) copy(`katex/dist/fonts/${font}`, `katex/fonts/${font}`);
}
copy('katex/LICENSE', 'katex/LICENSE');

copy('marked/lib/marked.esm.js', 'marked/marked.esm.js');
copy('marked/LICENSE', 'marked/LICENSE');
copy('dompurify/dist/purify.es.mjs', 'dompurify/purify.es.mjs');
copy('dompurify/LICENSE', 'dompurify/LICENSE');
copy('@mozilla/readability/Readability.js', 'readability/Readability.js');
copy('@mozilla/readability/LICENSE.md', 'readability/LICENSE.md');

// The Anthropic SDK is published as many modules; bundle it into one file a browser can import.
await build({
  stdin: {
    contents: "import Anthropic from '@anthropic-ai/sdk';\nexport default Anthropic;\nexport { Anthropic };\n",
    resolveDir: root,
  },
  bundle: true,
  format: 'esm',
  platform: 'browser',
  minify: true,
  legalComments: 'none',
  outfile: path.join(out, 'anthropic/anthropic-sdk.mjs'),
});
copy('@anthropic-ai/sdk/LICENSE', 'anthropic/LICENSE');

console.log(`Vendored libraries written to ${path.relative(root, out)}`);
