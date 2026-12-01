// Pure helpers for the SQL adapter: cursors, LIKE escaping, limits and overview buckets.
// No I/O and no DBOS knowledge here, so all of it is unit-tested directly.

import { z } from 'zod';
import type { OverviewRange } from './types.js';

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 200;

/** Keyset position: the (created_at, workflow_uuid) of the last row on a page. */
export interface CursorKey {
  createdAt: number;
  id: string;
}

const cursorSchema = z.tuple([z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), z.string().min(1).max(1024)]);

/** Opaque cursor: base64url(JSON [created_at, workflow_uuid]). */
export function encodeCursor(key: CursorKey): string {
  return Buffer.from(JSON.stringify([key.createdAt, key.id]), 'utf8').toString('base64url');
}

/** Returns undefined for anything that isn't a cursor we wrote; callers then serve the first page. */
export function decodeCursor(cursor: string | undefined | null): CursorKey | undefined {
  if (!cursor || cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(cursor)) return undefined;
  try {
    const parsed = cursorSchema.safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    return parsed.success ? { createdAt: parsed.data[0], id: parsed.data[1] } : undefined;
  } catch {
    return undefined;
  }
}

/** Escapes `\`, `%` and `_` so the value matches literally in `LIKE … ESCAPE '\'`. */
export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/** Default 50, at least 1, at most 200; non-finite input falls back to the default. */
export function clampLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_PAGE_SIZE;
  return Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(limit)));
}

const HOUR = 3_600_000;

/** Bucket layout for the overview: 24 hourly buckets, or 28 six-hourly buckets (7 days). */
export const OVERVIEW_LAYOUT: Record<OverviewRange, { sizeMs: number; count: number }> = {
  '24h': { sizeMs: HOUR, count: 24 },
  '7d': { sizeMs: 6 * HOUR, count: 28 },
};

/**
 * Bucket start times aligned to multiples of the bucket size in epoch ms (UTC), ending with the
 * bucket that contains `now`. The covered range is [from, to).
 */
export function overviewBuckets(range: OverviewRange, now: number): { sizeMs: number; starts: number[]; from: number; to: number } {
  const { sizeMs, count } = OVERVIEW_LAYOUT[range];
  const last = Math.floor(now / sizeMs) * sizeMs;
  const starts = Array.from({ length: count }, (_, i) => last - (count - 1 - i) * sizeMs);
  return { sizeMs, starts, from: starts[0]!, to: last + sizeMs };
}

/** BIGINT/NUMERIC come back from postgres.js as strings; epoch ms and counts fit in a double. */
export function toNumber(v: unknown): number | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** Drops keys whose value is undefined, so optional fields are omitted rather than present-but-undefined. */
export function compact<T extends object>(obj: T): T {
  for (const k of Object.keys(obj) as (keyof T)[]) if (obj[k] === undefined) delete obj[k];
  return obj;
}

/** A text column where NULL and '' both mean "not set". */
export function optText(v: unknown): string | undefined {
  return typeof v === 'string' && v !== '' ? v : undefined;
}

/** Buckets in a window: one entry per start (zero-filled), plus per-status totals. Rows outside the window are ignored. */
export function fillBuckets(
  starts: readonly number[],
  sizeMs: number,
  rows: readonly { t: number; status: string; n: number }[],
): { buckets: { t: number; byStatus: Record<string, number> }[]; byStatus: Record<string, number>; total: number } {
  const buckets = starts.map((t) => ({ t, byStatus: {} as Record<string, number> }));
  const byStatus: Record<string, number> = {};
  let total = 0;
  const first = starts[0] ?? 0;
  for (const r of rows) {
    const i = Math.round((r.t - first) / sizeMs);
    const bucket = i >= 0 && i < buckets.length ? buckets[i] : undefined;
    if (!bucket || bucket.t !== r.t) continue;
    bucket.byStatus[r.status] = (bucket.byStatus[r.status] ?? 0) + r.n;
    byStatus[r.status] = (byStatus[r.status] ?? 0) + r.n;
    total += r.n;
  }
  return { buckets, byStatus, total };
}
