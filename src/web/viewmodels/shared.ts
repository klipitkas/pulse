// Small formatting helpers the view-models share. Durations, counts and times come from ../format.ts.

/** 0.0321 -> "3.2%", 0 -> "0%", 0.0004 -> "<0.1%", 1 -> "100%". null -> "—". */
export function percent(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return '—';
  if (rate === 0) return '0%';
  const p = rate * 100;
  if (p < 0.1) return '<0.1%';
  if (p >= 99.95 && p < 100) return '>99.9%';
  return `${Math.round(p * 10) / 10}%`;
}

/** a / b, or null when b is 0 (no denominator, not "0%"). */
export function ratio(a: number, b: number): number | null {
  return b > 0 ? a / b : null;
}

export type Direction = 'up' | 'down' | 'flat';

export interface Delta {
  /** Signed change: relative for counts and durations (0.124 = +12.4%), absolute points for rates. */
  value: number;
  /** "+12.4%", "−3.0%", "+0.4 pp", "up from 0" when the previous value was 0. */
  text: string;
  direction: Direction;
  /** true when this direction is good news, false when bad, null for neutral metrics (volume). */
  good: boolean | null;
  /** "vs previous 24h" */
  vs: string;
}

/** Relative change between two counts/durations; null when either side is missing. */
export function relativeDelta(cur: number | null, prev: number | null | undefined, upIsGood: boolean | null, vs: string): Delta | undefined {
  if (cur === null || prev === null || prev === undefined || !Number.isFinite(cur) || !Number.isFinite(prev)) return undefined;
  if (prev === 0) {
    if (cur === 0) return { value: 0, text: '0%', direction: 'flat', good: null, vs };
    return { value: Infinity, text: 'up from 0', direction: 'up', good: upIsGood, vs };
  }
  const value = (cur - prev) / prev;
  return withDirection(value, signed(value * 100, '%'), upIsGood, vs);
}

/** Change in a 0..1 rate, in percentage points. */
export function pointsDelta(cur: number | null, prev: number | null | undefined, upIsGood: boolean | null, vs: string): Delta | undefined {
  if (cur === null || prev === null || prev === undefined) return undefined;
  const value = cur - prev;
  return withDirection(value, signed(value * 100, ' pp'), upIsGood, vs);
}

function withDirection(value: number, text: string, upIsGood: boolean | null, vs: string): Delta {
  const direction: Direction = Math.abs(value) < 0.0005 ? 'flat' : value > 0 ? 'up' : 'down';
  const good = direction === 'flat' || upIsGood === null ? null : (direction === 'up') === upIsGood;
  return { value, text, direction, good, vs };
}

function signed(v: number, unit: string): string {
  const r = Math.round(v * 10) / 10;
  if (r === 0) return `0${unit === '%' ? '%' : unit}`;
  return `${r > 0 ? '+' : '−'}${Math.abs(r).toFixed(1)}${unit}`;
}
