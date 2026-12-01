// WCAG AA for the ink tokens on every surface they sit on, in every theme (UX review P2-19).
// Themes are discovered: pulse.css is the dark base, and each `theme-<name>.css` in public/ is a
// token-override sheet merged over it, so a new theme is checked without touching this file.
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PUBLIC_DIR } from './static.js';

/** Token -> value from the first `:root { … }` block of a stylesheet. */
function rootTokens(file: string): Record<string, string> {
  const css = readFileSync(join(PUBLIC_DIR, file), 'utf8');
  const block = /:root\s*\{([\s\S]*?)\n\}/.exec(css)?.[1];
  if (!block) throw new Error(`${file}: no :root block`);
  const out: Record<string, string> = {};
  for (const m of block.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)) out[m[1]!] = m[2]!.trim();
  return out;
}

const base = rootTokens('pulse.css');
const THEMES: [string, Record<string, string>][] = [
  ['dark', base],
  ...readdirSync(PUBLIC_DIR)
    .filter((f) => /^theme-[a-z0-9-]+\.css$/.test(f))
    .sort()
    .map((f): [string, Record<string, string>] => [f.slice(6, -4), { ...base, ...rootTokens(f) }]),
];

function resolve(t: Record<string, string>, k: string, depth = 0): string {
  const v = t[k];
  if (v === undefined || depth > 8) throw new Error(`unresolved token ${k}`);
  const ref = /^var\((--[a-z0-9-]+)\)$/.exec(v);
  return ref ? resolve(t, ref[1]!, depth + 1) : v;
}

function luminance(hex: string): number {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) throw new Error(`not a #rrggbb colour: ${hex}`);
  const n = parseInt(m[1]!, 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((x) => {
    const s = x / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}

function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** Every opaque surface text is drawn on: page, panel, cards, inset rows, table heads, popovers, the mode card, controls. */
const SURFACES = ['--ground', '--panel', '--card', '--inset', '--table-head', '--popover', '--raised', '--control-bg'];
/** All three carry real information at 12–14px (card meta, hints, placeholders, axis labels), so all need 4.5:1. */
const INKS = ['--ink', '--ink-2', '--ink-3'];

describe('contrast ratio', () => {
  it('matches known WCAG values', () => {
    expect(contrastRatio('#ffffff', '#000000')).toBeCloseTo(21, 5);
    expect(contrastRatio('#7a7a7a', '#232323')).toBeCloseTo(3.66, 2); // the old --ink-3 on --panel (P2-19)
  });
});

describe.each(THEMES)('%s theme: ink tokens pass WCAG AA (4.5:1)', (_name, tokens) => {
  for (const ink of INKS) {
    for (const surface of SURFACES) {
      it(`${ink} on ${surface}`, () => {
        const ratio = contrastRatio(resolve(tokens, ink), resolve(tokens, surface));
        expect(ratio, `${resolve(tokens, ink)} on ${resolve(tokens, surface)} = ${ratio.toFixed(2)}:1`).toBeGreaterThanOrEqual(4.5);
      });
    }
  }
  it('keeps the ink ramp ordered (ink > ink-2 > ink-3 contrast on --card)', () => {
    const on = (k: string) => contrastRatio(resolve(tokens, k), resolve(tokens, '--card'));
    expect(on('--ink')).toBeGreaterThan(on('--ink-2'));
    expect(on('--ink-2')).toBeGreaterThan(on('--ink-3'));
  });
});

it('discovers the base theme plus every theme-*.css sheet', () => {
  expect(THEMES.map(([n]) => n)[0]).toBe('dark');
  expect(THEMES.length).toBeGreaterThanOrEqual(1);
});
