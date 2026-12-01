import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Shell, type ThemeMode } from './components/index.js';
import { PUBLIC_DIR } from './static.js';

/** Token → value from the first `:root { … }` block of a stylesheet. */
function tokens(file: string): Record<string, string> {
  const css = readFileSync(join(PUBLIC_DIR, file), 'utf8');
  const block = /:root\s*\{([\s\S]*?)\n\}/.exec(css)![1]!;
  const out: Record<string, string> = {};
  for (const m of block.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)) out[m[1]!] = m[2]!.replace(/\/\*.*?\*\//g, '').trim();
  return out;
}

function hex(v: string): [number, number, number] {
  const m = /^#([0-9a-f]{6})$/i.exec(v);
  if (!m) throw new Error(`not a hex colour: ${v}`);
  const n = parseInt(m[1]!, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
const lum = ([r, g, b]: number[]) => {
  const c = [r!, g!, b!].map((x) => {
    const s = x / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
};
export function contrast(a: string, b: string): number {
  const [x, y] = [lum(hex(a)), lum(hex(b))].sort((p, q) => q - p);
  return (x! + 0.05) / (y! + 0.05);
}

const dark = tokens('pulse.css');
const light = { ...dark, ...tokens('theme-light.css') };
const resolve = (t: Record<string, string>, k: string): string => {
  const v = t[k]!;
  const ref = /^var\((--[a-z0-9-]+)\)$/.exec(v);
  return ref ? resolve(t, ref[1]!) : v;
};

const SURFACES = ['--ground', '--panel', '--card', '--inset'];
const BODY_TEXT = ['--ink', '--ink-2', '--ink-3']; // all used for small text: AA 4.5
const STATUS_TEXT = ['--c-success', '--c-error', '--c-pending', '--c-amber', '--syn-str', '--syn-num']; // used as text
const GLYPHS = ['--c-violet', '--c-grey', '--accent']; // dots, icons, UI marks: 3:1

describe.each([
  ['dark', dark],
  ['light', light],
])('%s theme contrast (WCAG)', (_name, t) => {
  for (const s of SURFACES) {
    for (const k of [...BODY_TEXT, ...STATUS_TEXT]) {
      it(`${k} on ${s} ≥ 4.5`, () => expect(contrast(resolve(t, k), resolve(t, s))).toBeGreaterThanOrEqual(4.5));
    }
    for (const k of GLYPHS) {
      it(`${k} on ${s} ≥ 3`, () => expect(contrast(resolve(t, k), resolve(t, s))).toBeGreaterThanOrEqual(3));
    }
  }
});

describe('theme selection', () => {
  const ctx = { apps: [{ id: 'demo', name: 'Demo' }], actionsEnabled: false, pollIntervalS: 5 };
  const doc = (theme?: ThemeMode) => String(<Shell title="T" ctx={{ ...ctx, theme }} nav="workflows">x</Shell>);
  it('system leaves the OS media query in place', () => {
    const h = doc();
    expect(h).toContain('data-theme="system"');
    expect(h).toContain('media="(prefers-color-scheme: light)" id="theme-light"');
    expect(h).toContain('content="light dark"');
    expect(h).toMatch(/value="system" checked=""/);
  });
  it('light forces the light sheet and checks Light', () => {
    const h = doc('light');
    expect(h).toContain('data-theme="light"');
    expect(h).toContain('media="all" id="theme-light"');
    expect(h).toContain('<meta name="color-scheme" content="light"/>');
    expect(h).toContain('value="light" checked=""');
    expect(h).not.toContain('value="system" checked=""');
  });
  it('dark disables the light sheet', () => expect(doc('dark')).toContain('media="not all" id="theme-light"'));
});

/** Composite `top` at `alpha` over `bottom` (both #rrggbb) → #rrggbb. */
function over(top: string, bottom: string, alpha: number): string {
  const a = hex(top);
  const b = hex(bottom);
  return `#${a.map((v, i) => Math.round(v * alpha + b[i]! * (1 - alpha)).toString(16).padStart(2, '0')).join('')}`;
}

describe.each([
  ['dark', dark],
  ['light', light],
])('%s theme: tone text on a tint of its own tone', (_name, t) => {
  for (const [text, tone] of [
    ['--c-error-on-tint', '--c-error'],
    ['--c-amber-on-tint', '--c-amber'],
  ] as const) {
    for (const s of ['--panel', '--card', '--ground', '--inset']) {
      for (const alpha of [0.12, 0.14]) {
        it(`${text} on ${Math.round(alpha * 100)}% ${tone} over ${s} ≥ 4.5`, () => {
          const bg = over(resolve(t, tone), resolve(t, s), alpha);
          expect(contrast(resolve(t, text), bg)).toBeGreaterThanOrEqual(4.5);
        });
      }
    }
  }
});
