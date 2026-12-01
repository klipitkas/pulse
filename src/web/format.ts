const S = 1000;
const M = 60 * S;
const H = 60 * M;
const D = 24 * H;
export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** "28 Nov" (UTC). */
export function utcDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`;
}

export { plural, shortVersion } from '../shared/format.js';

/** "just now", "42s ago", "5m ago", "3h ago", "2d ago", then "28 Nov". Mirrored in pulse.js. */
export function relativeTime(ms: number, now: number): string {
  const d = now - ms;
  if (d < 5 * S) return 'just now';
  if (d < M) return `${Math.floor(d / S)}s ago`;
  if (d < H) return `${Math.floor(d / M)}m ago`;
  if (d < D) return `${Math.floor(d / H)}h ago`;
  if (d < 14 * D) return `${Math.floor(d / D)}d ago`;
  return utcDay(ms);
}

/**
 * The display timezone for absolute times. Everything is UTC today; a local-time toggle would
 * change only this and the two formatters below.
 */
export const TIME_ZONE_LABEL = 'UTC';

/** "2026-12-01 10:22:03 UTC" (titles, tooltips). */
export function absoluteTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 19).replace('T', ' ')} ${TIME_ZONE_LABEL}`;
}

/** "1 Dec 12:41:07", or just "12:41:07" when `sameDayAs` is on the same day. No zone suffix (callers add it). */
export function shortTime(ms: number, sameDayAs?: number): string {
  const d = new Date(ms);
  const time = d.toISOString().slice(11, 19);
  if (sameDayAs !== undefined && new Date(sameDayAs).toISOString().slice(0, 10) === d.toISOString().slice(0, 10)) return time;
  return `${utcDay(ms)} ${time}`;
}

/** Compact duration: "420ms", "3.2s", "4m 12s", "2h 5m", "3d 4h". Mirrored in pulse.js. */
export function duration(ms: number): string {
  if (ms < 0) ms = 0;
  if (ms < S) return `${Math.round(ms)}ms`;
  if (ms < 10 * S) return `${(ms / S).toFixed(1)}s`;
  if (ms < M) return `${Math.floor(ms / S)}s`;
  if (ms < H) return `${Math.floor(ms / M)}m ${Math.floor((ms % M) / S)}s`;
  if (ms < D) return `${Math.floor(ms / H)}h ${Math.floor((ms % H) / M)}m`;
  return `${Math.floor(ms / D)}d ${Math.floor((ms % D) / H)}h`;
}

const nf = new Intl.NumberFormat('en-US');
export function count(n: number): string {
  return nf.format(n);
}

/** "df099cec…db04c17c": keeps the start and end of an ID (where IDs differ) within maxChars. */
export function middleTruncate(s: string, maxChars: number): string {
  if (s.length <= maxChars || maxChars < 3) return s;
  const keep = maxChars - 1;
  const head = Math.ceil(keep / 2);
  return `${s.slice(0, head)}…${s.slice(s.length - (keep - head))}`;
}
