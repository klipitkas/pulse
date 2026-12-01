import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { brotliCompressSync, constants as zlib, gzipSync } from 'node:zlib';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Env, Hono } from 'hono';

const TYPES: Record<string, string> = {
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

export const PUBLIC_DIR = fileURLToPath(new URL('./public', import.meta.url));

/** PULSE_DEV=1 (set by the dev scripts): read assets from disk per request, never cache. */
export const isDev = () => process.env.PULSE_DEV === '1';

interface Asset {
  body: Uint8Array;
  type: string;
  hash: string;
  /** Precompressed variants (production only, made on first request), kept when smaller. */
  compressible?: boolean;
  br?: Uint8Array;
  gz?: Uint8Array;
}

/** Compresses an asset once (brotli 6, gzip 9); later requests reuse the result. */
function precompress(f: Asset): void {
  if (!f.compressible) return;
  f.compressible = false;
  const br = brotliCompressSync(f.body, { params: { [zlib.BROTLI_PARAM_QUALITY]: 6, [zlib.BROTLI_PARAM_SIZE_HINT]: f.body.byteLength } });
  const gz = gzipSync(f.body, { level: 9 });
  if (br.byteLength < f.body.byteLength) f.br = br;
  if (gz.byteLength < f.body.byteLength) f.gz = gz;
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

const hashOf = (body: Uint8Array) => createHash('sha256').update(body).digest('hex').slice(0, 10);

/** Text assets are worth compressing; fonts (woff2) already are. */
const COMPRESSIBLE = /^(text\/|image\/svg)/;

/**
 * Every servable file under `dir`, keyed by its URL path below /static/. Only these can be served.
 * Stylesheets get their `url(fonts/…)` references versioned with the font's hash (like asset()), so
 * fonts are cached as immutable and a new font file gets a new URL. With `compress`, text assets are
 * compressed once, on their first request (brotli 11, gzip 9).
 */
function load(dir: string, compress = false): Map<string, Asset> {
  const files = new Map<string, Asset>();
  const css: [string, string][] = [];
  for (const p of walk(dir)) {
    const type = TYPES[extname(p)];
    if (!type) continue;
    const key = relative(dir, p).split(sep).join('/');
    const body = readFileSync(p);
    if (extname(p) === '.css') css.push([key, p]);
    else files.set(key, { body, type, hash: hashOf(body) });
  }
  for (const [key, p] of css) {
    const text = readFileSync(p, 'utf8').replace(/url\((['"]?)(fonts\/[^'")?]+)\1\)/g, (m, q: string, path: string) => {
      const f = files.get(path);
      return f ? `url(${q}${path}?v=${f.hash}${q})` : m;
    });
    const body = Buffer.from(text, 'utf8');
    files.set(key, { body, type: TYPES['.css']!, hash: hashOf(body) });
  }
  if (compress) for (const f of files.values()) f.compressible = COMPRESSIBLE.test(f.type) && f.body.byteLength >= 1024;
  return files;
}

/** Whether an Accept-Encoding header accepts `enc` (a q=0 entry refuses it). */
export function acceptsEncoding(header: string | undefined, enc: string): boolean {
  if (!header) return false;
  let star = false;
  for (const part of header.split(',')) {
    const [name, ...params] = part.trim().toLowerCase().split(';');
    const q = params.map((x) => x.trim()).find((x) => x.startsWith('q='));
    const ok = !q || Number(q.slice(2)) > 0;
    if (name === enc) return ok;
    if (name === '*') star = ok;
  }
  return star;
}

/** Whether If-None-Match lists `etag` (weak or strong, or `*`). */
function matches(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  return ifNoneMatch.split(',').some((t) => {
    const v = t.trim();
    return v === '*' || v === etag || v === `W/${etag}`;
  });
}

let current: { dir: string; dev: boolean; files: Map<string, Asset> } | undefined;

function files(): Map<string, Asset> {
  if (!current) throw new Error('mountStatic() has not run');
  // Dev: re-read on demand so CSS/JS edits show up without a restart (tsx only watches TS imports).
  return current.dev ? load(current.dir) : current.files;
}

/**
 * URL for a public asset with a content hash, e.g. /static/pulse.css?v=3f2a9c01d4.
 * The hash changes when the file does, so a deploy busts browser caches.
 */
export function asset(path: string): string {
  const f = current ? files().get(path) : undefined;
  return f ? `/static/${path}?v=${f.hash}` : `/static/${path}`;
}

/**
 * Serves src/web/public under /static/. Only files found by walking the directory are served,
 * so there is no path handling at request time (no traversal surface). In production the files
 * are read once at startup; a request carrying the current hash is cacheable for a year.
 */
export function mountStatic<E extends Env>(app: Hono<E>, opts: { dir?: string; dev?: boolean } = {}): void {
  const dir = opts.dir ?? PUBLIC_DIR;
  const dev = opts.dev ?? isDev();
  current = { dir, dev, files: dev ? new Map() : load(dir, true) };
  app.get('/static/*', (c) => {
    const f = files().get(c.req.path.slice('/static/'.length));
    if (!f) return c.text('Not found', 404);
    const versioned = !dev && c.req.query('v') === f.hash;
    precompress(f);
    const ae = c.req.header('Accept-Encoding');
    const enc = f.br && acceptsEncoding(ae, 'br') ? 'br' : f.gz && acceptsEncoding(ae, 'gzip') ? 'gzip' : undefined;
    const body = enc === 'br' ? f.br! : enc === 'gzip' ? f.gz! : f.body;
    // One ETag per representation, so a cache never mixes encodings up.
    const etag = `"${f.hash}${enc ? `-${enc}` : ''}"`;
    const headers: Record<string, string> = {
      'Cache-Control': versioned ? 'public, max-age=31536000, immutable' : 'no-cache',
      ETag: etag,
    };
    if (f.br || f.gz) headers.Vary = 'Accept-Encoding';
    // Unversioned requests revalidate (no-cache): answer 304 while the file is unchanged.
    if (matches(c.req.header('If-None-Match'), etag)) return c.body(null, 304, headers);
    if (enc) headers['Content-Encoding'] = enc;
    return c.body(body as Uint8Array<ArrayBuffer>, 200, { ...headers, 'Content-Type': f.type });
  });
}
