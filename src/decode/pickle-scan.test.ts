import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { RawPayload } from '../sysdb/types.js';
import { FORMAT, decodeError, decodePayload } from './index.js';
import { pickleSummary, scanPickle } from './pickle-scan.js';

// Real pickles from dbos==3.7.0 and dbos==2.31.1 (plus raw protocol 0/2/5 dumps and an os.system
// REDUCE payload); see fixtures/generate.md. Pulse never unpickles any of them.
interface Fixture extends RawPayload {
  name: string;
  text: string;
}
const fixtures = new Map(
  (JSON.parse(readFileSync(new URL('./fixtures/py_pickle.json', import.meta.url), 'utf8')) as Fixture[]).map((f) => [f.name, f]),
);
const bytesOf = (name: string) => {
  const f = fixtures.get(name);
  if (!f) throw new Error(`missing fixture ${name}`);
  return new Uint8Array(Buffer.from(f.text, 'base64'));
};
const scan = (name: string) => scanPickle(bytesOf(name))!;

const MESSAGE = 'Card declined for o-1a231554: insufficient funds';

describe('scanPickle on real DBOS pickles', () => {
  for (const ver of ['dbos3_7_0', 'dbos2_31_1']) {
    it(`${ver}: application exception`, () => {
      const s = scan(`${ver}_error_app`);
      expect(s).toEqual({
        classes: ['shop.payments.PaymentError'],
        strings: [MESSAGE, 'order_id', 'o-1a231554', 'retryable'],
        truncated: false,
      });
      expect(pickleSummary(s)).toEqual({ errorClass: 'PaymentError', message: MESSAGE });
    });
    it(`${ver}: builtin exception with non-ASCII message`, () => {
      const s = scan(`${ver}_error_builtin`);
      expect(s.classes).toEqual(['builtins.ValueError']);
      expect(pickleSummary(s)).toEqual({ errorClass: 'ValueError', message: 'Ungültige Eingabe: quantity must be > 0' });
    });
    it(`${ver}: nested dict/list workflow inputs with Greek and emoji`, () => {
      const s = scan(`${ver}_args_nested`);
      expect(s.classes).toEqual([]);
      expect(s.strings).toEqual(['args', 'order', 'id', 'o-1', 'items', 'sku', 'A-1', 'qty', 'B-7', 'note', 'Παράδοση μετά τις 5 μ.μ. 😀', 'kwargs', 'dry_run']);
      expect(s.truncated).toBe(false);
    });
    it(`${ver}: multi-line text output`, () => {
      expect(scan(`${ver}_output_text`).strings).toEqual(['Here is the summary you asked for.\n\nThe order shipped on time.']);
    });
  }

  for (const p of [0, 2, 5]) {
    it(`protocol ${p} gives the same result`, () => {
      expect(scan(`dbos3_7_0_error_app_protocol${p}`)).toEqual(scan('dbos3_7_0_error_app'));
    });
  }
});

describe('hostile pickles', () => {
  for (const name of ['dbos3_7_0_hostile_os_system', 'dbos3_7_0_hostile_os_system_protocol0']) {
    it(`${name}: an os.system REDUCE only yields its names and the command`, () => {
      const s = scan(name);
      // os.system pickles as posix.system on Linux/macOS.
      expect(s).toEqual({ classes: ['posix.system'], strings: ['touch /tmp/pulse-pwned'], truncated: false });
      expect(pickleSummary(s)).toEqual({ message: 'touch /tmp/pulse-pwned' });
    });
  }
  it('decoding it stays opaque and has no side effects', () => {
    const f = fixtures.get('dbos3_7_0_hostile_os_system')!;
    const d = decodeError({ text: f.text, serialization: 'py_pickle' });
    expect(d.kind).toBe('opaque');
    expect(d.value).toBeUndefined();
    expect(d.pickle?.classes).toEqual(['posix.system']);
    expect(d.summary).toBe('touch /tmp/pulse-pwned');
  });

  it('every truncation of a real pickle stops cleanly', () => {
    const full = bytesOf('dbos3_7_0_error_app');
    for (let n = 1; n < full.length; n++) {
      const s = scanPickle(full.subarray(0, n));
      expect(s).not.toBeNull();
      expect(s!.truncated).toBe(true);
    }
  });

  it('huge declared lengths are rejected without allocating', () => {
    const header = [0x80, 0x04];
    const cases = [
      [...header, 0x58, 0xff, 0xff, 0xff, 0x7f, 0x41], // BINUNICODE 2 GiB
      [...header, 0x8d, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x41], // BINUNICODE8 2^64-1
      [...header, 0x96, 0, 0, 0, 0, 0, 0, 0x10, 0, 0x41], // BYTEARRAY8
      [...header, 0x54, 0xff, 0xff, 0xff, 0xff], // BINSTRING negative length
      [...header, 0x8b, 0x00, 0x00, 0x00, 0x80], // LONG4 negative length
      [...header, 0x95, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff], // FRAME (length is skipped, not trusted)
      [...header, 0x63, 0x6f, 0x73], // GLOBAL without newline
    ];
    for (const c of cases) {
      const s = scanPickle(new Uint8Array(c));
      expect(s).toMatchObject({ classes: [], strings: [], truncated: true });
    }
  });

  it('unknown opcodes stop the scan, keeping what was read', () => {
    const s = scanPickle(new Uint8Array([0x80, 0x04, 0x8c, 0x02, 0x68, 0x69, 0xff, 0x8c, 0x01, 0x78]));
    expect(s).toEqual({ classes: [], strings: ['hi'], truncated: true });
    expect(scanPickle(new Uint8Array([0xff, 0x00]))).toBeNull();
    expect(scanPickle(new Uint8Array([]))).toBeNull();
  });

  it('limits: 64 KiB scanned, 200 strings, 2,000 chars per string', () => {
    // 300 distinct SHORT_BINUNICODE strings.
    const parts: number[] = [0x80, 0x04];
    for (let i = 0; i < 300; i++) {
      const s = Buffer.from(`s${i}`);
      parts.push(0x8c, s.length, ...s);
    }
    parts.push(0x2e);
    const many = scanPickle(new Uint8Array(parts))!;
    expect(many.strings.length).toBe(200);
    expect(many.truncated).toBe(true);

    const long = Buffer.from('x'.repeat(10_000));
    const lenBytes = [long.length & 0xff, (long.length >> 8) & 0xff, 0, 0];
    const one = scanPickle(new Uint8Array([0x80, 0x04, 0x58, ...lenBytes, ...long, 0x2e]))!;
    expect(one.strings[0]!.length).toBe(2000);
    expect(one.truncated).toBe(false);

    const big = new Uint8Array(200_000).fill(0x4e); // NONE opcodes, no STOP within 64 KiB
    big[0] = 0x80;
    big[1] = 0x04;
    expect(scanPickle(big)).toEqual({ classes: [], strings: [], truncated: true });
  });

  it('random bytes never throw and finish quickly', () => {
    let seed = 12345;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed & 0xff;
    };
    const started = Date.now();
    for (let i = 0; i < 3000; i++) {
      const n = (rnd() << 4) + rnd();
      const buf = new Uint8Array(n);
      for (let j = 0; j < n; j++) buf[j] = rnd();
      if (i % 2 === 0 && n > 2) {
        buf[0] = 0x80;
        buf[1] = 4;
      }
      const s = scanPickle(buf);
      if (s) {
        expect(s.strings.length).toBeLessThanOrEqual(200);
        for (const x of s.strings) expect(x.length).toBeLessThanOrEqual(2000);
        expect(() => pickleSummary(s)).not.toThrow();
      }
    }
    // Mutations of a real pickle exercise deeper paths.
    const base = bytesOf('dbos3_7_0_args_nested');
    for (let i = 0; i < 3000; i++) {
      const buf = base.slice();
      for (let k = 0; k < 3; k++) buf[rnd() % buf.length] = rnd();
      expect(() => scanPickle(buf)).not.toThrow();
    }
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('integration with decodePayload / decodeError', () => {
  const f = (name: string): RawPayload => ({ text: fixtures.get(name)!.text, serialization: 'py_pickle' });

  it('errors get a summary read from the pickle', () => {
    const d = decodeError(f('dbos3_7_0_error_app'));
    expect(d).toMatchObject({
      kind: 'opaque',
      format: FORMAT.pickleScanned,
      summary: `PaymentError: ${MESSAGE}`,
      fromPickleScan: true,
    });
    expect(d.pickle).toEqual({
      classes: ['shop.payments.PaymentError'],
      strings: [MESSAGE, 'order_id', 'o-1a231554', 'retryable'],
      truncated: false,
      summary: { errorClass: 'PaymentError', message: MESSAGE },
    });
    expect(d.value).toBeUndefined();
  });

  it('sniffed (NULL serialization) pickles are scanned too', () => {
    const d = decodeError({ text: fixtures.get('dbos2_31_1_error_builtin')!.text, serialization: null });
    expect(d).toMatchObject({ source: 'sniffed: pickle header (protocol 4)', summary: 'ValueError: Ungültige Eingabe: quantity must be > 0', fromPickleScan: true });
  });

  it('inputs/outputs expose readable strings', () => {
    const d = decodePayload(f('dbos3_7_0_args_nested'));
    expect(d.kind).toBe('opaque');
    expect(d.pickle?.strings).toContain('Παράδοση μετά τις 5 μ.μ. 😀');
  });

  it('a pickle with nothing readable keeps the plain label and no fromPickleScan', () => {
    const d = decodeError({ text: Buffer.from([0x80, 0x04, 0x4e, 0x2e]).toString('base64'), serialization: 'py_pickle' });
    expect(d).toMatchObject({ format: FORMAT.pickle, summary: null, pickle: { classes: [], strings: [], truncated: false, summary: {} } });
    expect(d.fromPickleScan).toBeUndefined();
  });

  it('non-error summaries are not marked as pickle-derived', () => {
    expect(decodeError({ text: '{"name":"E","message":"m"}', serialization: 'portable_json' }).fromPickleScan).toBeUndefined();
  });
});

describe('module hygiene', () => {
  it('pickle-scan.ts imports nothing and never evaluates code', () => {
    const src = readFileSync(new URL('./pickle-scan.ts', import.meta.url), 'utf8');
    expect(src).not.toMatch(/^\s*import\s/m);
    expect(src).not.toMatch(/\brequire\s*\(|\bimport\s*\(/);
    expect(src).not.toMatch(/child_process|node:vm|\beval\s*\(|new Function|\bFunction\s*\(/);
  });
  it('the decoder only imports node:buffer, superjson and its own modules', () => {
    for (const file of ['index.ts', 'display.ts', 'base64.ts']) {
      const src = readFileSync(new URL(`./${file}`, import.meta.url), 'utf8');
      const imports = [...src.matchAll(/^import .* from '([^']+)';$/gm)].map((m) => m[1]);
      for (const i of imports) expect(['node:buffer', 'superjson', '../sysdb/types.js', './base64.js', './display.js', './pickle-scan.js']).toContain(i);
      expect(src).not.toMatch(/child_process|node:vm|\beval\s*\(|new Function/);
    }
  });
});
