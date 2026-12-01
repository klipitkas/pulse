// Copies third-party browser assets from node_modules into src/web/public so they are served
// from our own origin (strict CSP, no CDN). Run automatically by predev/prebuild/pretest.
import { copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(root, 'package.json'));
const pkgDir = (name) => dirname(require.resolve(`${name}/package.json`));
const pub = join(root, 'src/web/public');

const copies = [
  [join(pkgDir('htmx.org'), 'dist/htmx.min.js'), 'vendor/htmx.min.js'],
  [join(pkgDir('@fontsource-variable/geist'), 'files/geist-latin-wght-normal.woff2'), 'fonts/geist-latin.woff2'],
  [join(pkgDir('@fontsource-variable/geist'), 'files/geist-latin-ext-wght-normal.woff2'), 'fonts/geist-latin-ext.woff2'],
  [join(pkgDir('@fontsource-variable/geist-mono'), 'files/geist-mono-latin-wght-normal.woff2'), 'fonts/geist-mono-latin.woff2'],
  [join(pkgDir('@fontsource-variable/geist-mono'), 'files/geist-mono-latin-ext-wght-normal.woff2'), 'fonts/geist-mono-latin-ext.woff2'],
  [join(pkgDir('@fontsource-variable/geist'), 'LICENSE'), 'fonts/OFL-Geist.txt'],
  [join(pkgDir('@fontsource-variable/geist-mono'), 'LICENSE'), 'fonts/OFL-GeistMono.txt'],
];

for (const [from, to] of copies) {
  const dest = join(pub, to);
  mkdirSync(dirname(dest), { recursive: true });
  copyFileSync(from, dest);
}

// `npm run build` compiles src/ to dist/; the public dir has to travel with it.
if (process.argv.includes('--dist')) {
  const { cpSync } = await import('node:fs');
  cpSync(pub, join(root, 'dist/web/public'), { recursive: true });
}
