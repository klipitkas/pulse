import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PUBLIC_DIR } from './static.js';

// The browser script defines a page global; evaluate the exact file the page loads.
type Gate = { input(v: string, composing?: boolean): void; compositionEnd(v: string): void; enter(v: string): boolean; lastSent(): string };
const PulseApplyGate = new Function(`${readFileSync(join(PUBLIC_DIR, 'apply-gate.js'), 'utf8')}; return PulseApplyGate;`)() as (o: object) => Gate;

/** Fake timers: run() fires the pending callback, like the debounce elapsing. */
function setup(initial = '', wait = 350) {
  const sent: string[] = [];
  let pending: (() => void) | null = null;
  const gate = PulseApplyGate({
    initial,
    wait,
    send: (v: string) => sent.push(v),
    setTimer: (fn: () => void) => ((pending = fn), 1),
    clearTimer: () => (pending = null),
  });
  return { gate, sent, run: () => pending?.(), pending: () => pending !== null };
}

describe('apply gate (debounced text filters)', () => {
  it('sends once after the pause, with the final value', () => {
    const t = setup();
    for (const v of ['b', 'ba', 'bat', 'batch-mx']) t.gate.input(v);
    expect(t.sent).toEqual([]);
    t.run();
    expect(t.sent).toEqual(['batch-mx']);
  });

  it('Enter sends at once and cancels the pending debounce; a second Enter for the same value does nothing', () => {
    const t = setup();
    t.gate.input('batch-mx4');
    expect(t.gate.enter('batch-mx4')).toBe(true);
    expect(t.pending()).toBe(false);
    expect(t.gate.enter('batch-mx4')).toBe(false);
    t.run();
    expect(t.sent).toEqual(['batch-mx4']);
  });

  it('skips no-ops: typing then deleting back to the applied value', () => {
    const t = setup('abc');
    t.gate.input('abcd');
    t.gate.input('abc');
    t.run();
    expect(t.sent).toEqual([]);
  });

  it('waits for IME composition to end', () => {
    const t = setup();
    t.gate.input('に', true);
    expect(t.pending()).toBe(false);
    t.gate.compositionEnd('日本');
    t.run();
    expect(t.sent).toEqual(['日本']);
  });

  it('clear applies the empty value immediately', () => {
    const t = setup('x');
    expect(t.gate.enter('')).toBe(true);
    expect(t.sent).toEqual(['']);
  });
});
