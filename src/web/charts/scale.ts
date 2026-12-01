// Pure helpers shared by the chart components: nice axis ticks, axis number style, UTC time ticks.

import { count } from '../format.js';
import { TIME_ZONE_LABEL, utcDay } from '../format.js';

export interface Ticks {
  /** Ascending tick values, starting at 0. Empty when there is nothing to scale. */
  values: number[];
  /** Top of the axis (the last tick). 0 when `values` is empty. */
  max: number;
  /** Tick labels, one style for the whole axis: full ("2,000") under 10,000, compact ("20K") from there. */
  labels: string[];
}

/** Steps of 1, 2, 2.5 and 5 times a power of ten. Integer-only counts never get fractional ticks. */
export function niceTicks(maxValue: number, target = 4, integer = true): Ticks {
  if (!Number.isFinite(maxValue) || maxValue <= 0) return { values: [], max: 0, labels: [] };
  const raw = maxValue / Math.max(1, target);
  const mag = 10 ** Math.floor(Math.log10(raw));
  let step = mag * 10;
  for (const m of [1, 2, 2.5, 5, 10]) {
    if (raw <= m * mag) {
      step = m * mag;
      break;
    }
  }
  if (integer) step = Math.max(1, Math.ceil(step));
  const n = Math.ceil(maxValue / step - 1e-9);
  const values = Array.from({ length: n + 1 }, (_, i) => roundTo(i * step));
  const max = values[values.length - 1]!;
  const compact = max >= 10_000;
  return { values, max, labels: values.map((v) => (compact ? compactNumber(v) : count(v))) };
}

function roundTo(v: number): number {
  return Math.round(v * 1e6) / 1e6;
}

/** 950, 1.2K, 20K, 1.5M, 3B. For axis ticks and tight labels; tables keep full numbers. */
export function compactNumber(n: number): string {
  const abs = Math.abs(n);
  const units: [number, string][] = [
    [1e9, 'B'],
    [1e6, 'M'],
    [1e3, 'K'],
  ];
  for (const [size, suffix] of units) {
    if (abs >= size) {
      const v = n / size;
      const s = Math.abs(v) >= 100 ? Math.round(v).toString() : (Math.round(v * 10) / 10).toString();
      return `${s}${suffix}`;
    }
  }
  return count(n);
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "14:00" (UTC). */
export function utcClock(ms: number): string {
  const d = new Date(ms);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export { utcDay };

/** Two decimals is plenty in px space and keeps the markup small ("12.5", not "12.50"). */
export function fix2(v: number): string {
  return (Math.round(v * 100) / 100).toString();
}

/** "28 Nov 14:00–15:00 UTC", or across midnight "28 Nov 18:00 – 29 Nov 00:00 UTC". */
export function utcRange(start: number, end: number): string {
  const sameDay = utcDay(start) === utcDay(end) || (end - start <= 86_400_000 && utcClock(end) === '00:00');
  return sameDay
    ? `${utcDay(start)} ${utcClock(start)}–${utcClock(end)} ${TIME_ZONE_LABEL}`
    : `${utcDay(start)} ${utcClock(start)} – ${utcDay(end)} ${utcClock(end)} ${TIME_ZONE_LABEL}`;
}

export interface TimeTick {
  /** Index of the bucket whose start edge the tick marks. */
  index: number;
  label: string;
}

/**
 * Tick marks on bucket start edges: every 6 hours ("06:00") when buckets are shorter than 6 h,
 * else at each UTC midnight ("28 Nov"), thinned so at most ~7 labels show.
 */
export function timeTicks(starts: number[], sizeMs: number): TimeTick[] {
  const HOUR = 3_600_000;
  const DAY = 24 * HOUR;
  const daily = sizeMs >= 6 * HOUR;
  const every = daily ? DAY : 6 * HOUR;
  const raw: TimeTick[] = [];
  starts.forEach((t, index) => {
    if (index > 0 && t % every === 0) raw.push({ index, label: daily ? utcDay(t) : utcClock(t) });
  });
  const stride = Math.ceil(raw.length / 7) || 1;
  return raw.filter((_, i) => i % stride === 0);
}
