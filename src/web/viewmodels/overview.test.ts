import { describe, expect, it } from 'vitest';
import { failureRateTone, groupBuckets, type DurationRow, type OverviewInput, overviewViewModel, statusGroup, trendOrNone, workflowRows } from './overview.js';
import { percent, relativeDelta } from './shared.js';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 1, 0);
const stats = (byStatus: Record<string, number>[], durations: DurationRow[] = []): OverviewInput['stats'] => ({
  range: '24h',
  buckets: byStatus.map((b, i) => ({ t: T0 + i * H, byStatus: b })),
  failureRate: null,
  durations,
});

describe('groupBuckets', () => {
  it('zero-fills missing buckets and groups statuses', () => {
    const s: OverviewInput['stats']['buckets'] = [
      { t: T0 + 3 * H, byStatus: { SUCCESS: 1 } },
      { t: T0, byStatus: { ERROR: 2, MAX_RECOVERY_ATTEMPTS_EXCEEDED: 1, PENDING: 4, ENQUEUED: 1, WEIRD: 1 } },
      { t: T0 + H, byStatus: {} },
    ];
    const g = groupBuckets(s, '24h');
    expect(g.map((b) => b.start)).toEqual([T0, T0 + H, T0 + 2 * H, T0 + 3 * H]);
    expect(g[0]!.byGroup).toEqual({ error: 3, success: 0, cancelled: 1, active: 5 });
    expect(g[2]!.byGroup).toEqual({ error: 0, success: 0, cancelled: 0, active: 0 });
    expect(g[3]!.end - g[3]!.start).toBe(H);
  });
  it('maps statuses to groups', () => {
    expect(['SUCCESS', 'ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', 'CANCELLED', 'DELAYED', 'NEW'].map(statusGroup)).toEqual(['success', 'error', 'error', 'cancelled', 'active', 'cancelled']);
  });
});

describe('overviewViewModel', () => {
  it('has a null failure rate when nothing finished', () => {
    const vm = overviewViewModel({ stats: stats([{ PENDING: 3 }, {}]) });
    const rate = vm.tiles.find((t) => t.key === 'failureRate')!;
    expect(rate).toMatchObject({ value: null, valueText: '—', hint: 'nothing finished yet' });
    expect(rate.trend).toEqual([0, 0]); // nothing finished: drawn on the baseline
    expect(rate.tone).toBe('tone-neutral');
    expect(vm.empty).toBe(false);
  });
  it('is empty with no workflows and has no NaN anywhere', () => {
    const vm = overviewViewModel({ stats: stats([{}, {}, {}]) });
    expect(vm.empty).toBe(true);
    expect(JSON.stringify(vm)).not.toMatch(/NaN|null,"valueText":"NaN/);
    expect(vm.chart.buckets).toHaveLength(3);
  });
  it('computes tiles, totals and chart series', () => {
    const vm = overviewViewModel({ stats: stats([{ SUCCESS: 8, ERROR: 1 }, { SUCCESS: 2, CANCELLED: 1, PENDING: 2 }]), runningNow: 2, p95Ms: 4200 });
    expect(vm.totals).toEqual({ error: 1, success: 10, cancelled: 1, active: 2, all: 14, terminal: 12 });
    expect(vm.tiles.map((t) => [t.key, t.valueText])).toEqual([
      ['total', '14'],
      ['succeeded', '10'],
      ['failed', '1'],
      ['failureRate', '8.3%'],
      ['running', '2'],
      ['p95', '4.2s'],
    ]);
    expect(vm.tiles.every((t) => t.delta === undefined)).toBe(true);
    expect(vm.chart.series.map((s) => s.key)).toEqual(['error', 'success', 'cancelled', 'active']);
    expect(vm.chart.buckets[1]!.values).toEqual([0, 2, 1, 2]);
    expect(vm.bucketLabel).toBe('per hour');
    expect(vm.legend.map((l) => l.value)).toEqual(['1', '10', '1', '2']);
  });
  it('omits running and p95 tiles without data', () => {
    expect(overviewViewModel({ stats: stats([{ SUCCESS: 1 }]) }).tiles.map((t) => t.key)).toEqual(['total', 'succeeded', 'failed', 'failureRate']);
  });
  it('draws a sparkline from 2 points, zeros on the baseline; only a series under 2 points has none', () => {
    const vm = overviewViewModel({ stats: stats([{}, { SUCCESS: 3, ERROR: 1 }]) });
    const t = Object.fromEntries(vm.tiles.map((x) => [x.key, x]));
    expect(t.succeeded!.trend).toEqual([0, 3]);
    expect(t.failed!.trend).toEqual([0, 1]);
    expect(t.failureRate!.trend).toEqual([0, 0.25]);
    const one = Object.fromEntries(overviewViewModel({ stats: stats([{ SUCCESS: 1 }]) }).tiles.map((x) => [x.key, x]));
    expect('trend' in one.succeeded!).toBe(false);
    expect(trendOrNone([0, 0])).toEqual([0, 0]);
    expect(trendOrNone([5])).toBeUndefined();
  });
  it('gives every tile an icon and a tone; failure rate is toned by threshold', () => {
    const vm = overviewViewModel({ stats: stats([{ SUCCESS: 99, ERROR: 1 }]), runningNow: 1, p95Ms: 10 });
    expect(vm.tiles.map((t) => [t.key, t.icon, t.tone])).toEqual([
      ['total', 'layers', 'tone-accent'],
      ['succeeded', 'check-circle', 'tone-success'],
      ['failed', 'x-circle', 'tone-error'],
      ['failureRate', 'percent', 'tone-success'],
      ['running', 'activity', 'tone-pending'],
      ['p95', 'clock', 'tone-neutral'],
    ]);
    expect([null, 0.019, 0.02, 0.1, 0.101].map(failureRateTone)).toEqual(['tone-neutral', 'tone-success', 'tone-warn', 'tone-warn', 'tone-error']);
  });
  it('with an empty previous period: one note for the strip, no per-tile deltas or repeated hints', () => {
    const vm = overviewViewModel({ stats: stats([{ SUCCESS: 9, ERROR: 3 }]), p95Ms: 900, previous: { stats: stats([{}]) } });
    expect(vm.compareNote).toBe('No previous 24h to compare yet');
    const t = Object.fromEntries(vm.tiles.map((x) => [x.key, x]));
    for (const k of ['total', 'succeeded', 'failed', 'p95']) {
      expect(t[k]!.delta).toBeUndefined();
      expect(t[k]!.hint).toBeUndefined();
    }
    expect(t.failureRate!.hint).toBe('of 12 finished');
    expect(JSON.stringify(vm)).not.toContain('"new"');
    expect(JSON.stringify(vm).match(/to compare yet/g)).toHaveLength(1);
    expect(overviewViewModel({ stats: stats([{ SUCCESS: 1 }]), previous: { stats: stats([{ SUCCESS: 1 }]) } }).compareNote).toBeUndefined();
  });
  it('computes deltas against a previous period', () => {
    const vm = overviewViewModel({
      stats: stats([{ SUCCESS: 9, ERROR: 3 }]),
      previous: { stats: stats([{ SUCCESS: 9, ERROR: 1 }]) },
    });
    const d = Object.fromEntries(vm.tiles.map((t) => [t.key, t.delta]));
    expect(d.total).toMatchObject({ text: '+20.0%', direction: 'up', good: null, vs: 'vs previous 24h' });
    expect(d.failed).toMatchObject({ text: '+200.0%', good: false });
    expect(d.failureRate).toMatchObject({ text: '+15.0 pp', good: false });
    expect(d.succeeded).toMatchObject({ direction: 'flat', good: null });
  });
});

describe('workflowRows', () => {
  it('sorts by failed count, then count, caps at 20, failure rate null unless known', () => {
    const rows = workflowRows([
      ...Array.from({ length: 25 }, (_, i) => ({ name: `w${String(i).padStart(2, '0')}`, count: i + 1, p50: 10, p95: 2_000 })),
      { name: 'top', count: 100, p50: 1500, p95: 65_000, failed: 5 },
      { name: 'failing', count: 8, p50: 10, p95: 20, failed: 8 },
    ]);
    expect(rows).toHaveLength(20);
    expect(rows[0]).toMatchObject({ name: 'failing', failed: 8, failedText: '8', failureRate: 1, failureRateText: '100%' });
    expect(rows[1]).toMatchObject({ name: 'top', share: 1, failed: 5, failureRate: 0.05, failureRateText: '5%', p50Text: '1.5s', p95Text: '1m 5s' });
    expect(rows[2]).toMatchObject({ name: 'w24', failed: null, failedText: '—', failureRate: null, failureRateText: '—' });
  });
  it('shows a known zero as 0, not unknown', () => {
    expect(workflowRows([{ name: 'ok', count: 3, p50: 1, p95: 2, failed: 0 }])[0]).toMatchObject({ failed: 0, failedText: '0', failureRateText: '0%' });
  });
});

describe('shared formatting', () => {
  it('formats percentages', () => {
    expect([null, 0, 0.0004, 0.0321, 0.5, 0.9999, 1].map(percent)).toEqual(['—', '0%', '<0.1%', '3.2%', '50%', '>99.9%', '100%']);
  });
  it('relative delta from zero reads "up from 0"', () => {
    expect(relativeDelta(5, 0, true, 'vs x')).toMatchObject({ text: 'up from 0', good: true });
    expect(relativeDelta(0, 0, true, 'vs x')).toMatchObject({ direction: 'flat' });
  });
});
