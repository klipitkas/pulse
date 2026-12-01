import { describe, expect, it } from 'vitest';
import { clampLimit, compact, fillBuckets, decodeCursor, encodeCursor, escapeLike, overviewBuckets, toNumber } from './query-helpers.js';

describe('cursor', () => {
  it('round-trips and is URL-safe', () => {
    const key = { createdAt: 1_796_119_513_980, id: 'a4a21387-c14b-428c-a015-9139b148f4c1' };
    const c = encodeCursor(key);
    expect(c).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(c)).toEqual(key);
  });

  it('round-trips IDs with odd characters', () => {
    const key = { createdAt: 0, id: 'wf/ä "quoted" %_\\' };
    expect(decodeCursor(encodeCursor(key))).toEqual(key);
  });

  it.each([
    ['undefined', undefined],
    ['empty', ''],
    ['not base64url', 'a+b/c='],
    ['not JSON', Buffer.from('nope').toString('base64url')],
    ['wrong shape', Buffer.from(JSON.stringify({ createdAt: 1, id: 'x' })).toString('base64url')],
    ['string timestamp', Buffer.from(JSON.stringify(['1', 'x'])).toString('base64url')],
    ['negative timestamp', Buffer.from(JSON.stringify([-1, 'x'])).toString('base64url')],
    ['fractional timestamp', Buffer.from(JSON.stringify([1.5, 'x'])).toString('base64url')],
    ['empty id', Buffer.from(JSON.stringify([1, ''])).toString('base64url')],
    ['extra items', Buffer.from(JSON.stringify([1, 'x', 2])).toString('base64url')],
    ['too long', 'A'.repeat(5000)],
  ])('rejects %s', (_label, cursor) => {
    expect(decodeCursor(cursor)).toBeUndefined();
  });
});

describe('escapeLike', () => {
  it('escapes LIKE metacharacters and the escape character', () => {
    expect(escapeLike('abc')).toBe('abc');
    expect(escapeLike('50%_off\\')).toBe('50\\%\\_off\\\\');
  });
});

describe('clampLimit', () => {
  it('defaults to 50 and clamps to [1, 200]', () => {
    expect(clampLimit(undefined)).toBe(50);
    expect(clampLimit(Number.NaN)).toBe(50);
    expect(clampLimit(0)).toBe(1);
    expect(clampLimit(-5)).toBe(1);
    expect(clampLimit(10.7)).toBe(10);
    expect(clampLimit(1000)).toBe(200);
  });
});

describe('overviewBuckets', () => {
  const now = Date.UTC(2026, 11, 1, 13, 37);

  it('24h: 24 hourly buckets ending with the current hour', () => {
    const b = overviewBuckets('24h', now);
    expect(b.starts).toHaveLength(24);
    expect(b.sizeMs).toBe(3_600_000);
    expect(b.starts.at(-1)).toBe(Date.UTC(2026, 11, 1, 13));
    expect(b.from).toBe(Date.UTC(2026, 10, 30, 14));
    expect(b.to).toBe(Date.UTC(2026, 11, 1, 14));
    expect(b.starts[1]! - b.starts[0]!).toBe(b.sizeMs);
  });

  it('7d: 28 six-hourly buckets aligned to UTC 00/06/12/18', () => {
    const b = overviewBuckets('7d', now);
    expect(b.starts).toHaveLength(28);
    expect(b.starts.at(-1)).toBe(Date.UTC(2026, 11, 1, 12));
    expect(b.to - b.from).toBe(7 * 24 * 3_600_000);
    expect(b.starts.every((t) => t % (6 * 3_600_000) === 0)).toBe(true);
  });
});

describe('row value helpers', () => {
  it('toNumber converts BIGINT strings and passes null through', () => {
    expect(toNumber('1796119513980')).toBe(1_796_119_513_980);
    expect(toNumber(3)).toBe(3);
    expect(toNumber(null)).toBeUndefined();
    expect(toNumber(undefined)).toBeUndefined();
    expect(toNumber('x')).toBeUndefined();
  });

  it('compact drops undefined keys only', () => {
    expect(compact({ a: 1, b: undefined, c: null, d: 0 })).toEqual({ a: 1, c: null, d: 0 });
    expect(Object.keys(compact({ a: undefined }))).toEqual([]);
  });
});

describe('fillBuckets', () => {
  const H = 3_600_000;
  const starts = [10 * H, 11 * H, 12 * H];

  it('zero-fills, sums per status, and ignores rows outside the window', () => {
    const r = fillBuckets(starts, H, [
      { t: 10 * H, status: 'SUCCESS', n: 2 },
      { t: 12 * H, status: 'SUCCESS', n: 1 },
      { t: 12 * H, status: 'ERROR', n: 3 },
      { t: 9 * H, status: 'SUCCESS', n: 100 }, // previous window
      { t: 13 * H, status: 'SUCCESS', n: 100 }, // after
    ]);
    expect(r.buckets).toEqual([
      { t: 10 * H, byStatus: { SUCCESS: 2 } },
      { t: 11 * H, byStatus: {} },
      { t: 12 * H, byStatus: { SUCCESS: 1, ERROR: 3 } },
    ]);
    expect(r.byStatus).toEqual({ SUCCESS: 3, ERROR: 3 });
    expect(r.total).toBe(6);
  });

  it('splits one result set into previous and current windows', () => {
    const rows = [
      { t: 7 * H, status: 'SUCCESS', n: 4 },
      { t: 10 * H, status: 'SUCCESS', n: 1 },
    ];
    expect(fillBuckets(starts.map((t) => t - 3 * H), H, rows).total).toBe(4);
    expect(fillBuckets(starts, H, rows).total).toBe(1);
  });

  it('ignores rows that are not on a bucket boundary', () => {
    expect(fillBuckets(starts, H, [{ t: 10 * H + 5, status: 'SUCCESS', n: 1 }]).total).toBe(0);
  });
});
