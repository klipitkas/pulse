// Overview page view-model: adapter OverviewStats (+ optional extras) -> tiles, chart series, table.
// Pure; every input is passed in.
import type { IconName } from '../components/Icon.js';
import { count, duration } from '../format.js';
import { RANGE_LABEL } from '../query.js';
import { OVERVIEW_LAYOUT } from '../../sysdb/query-helpers.js';
import { ACTIVE_STATUSES, isFailed, type OverviewRange, type OverviewStats } from '../../sysdb/types.js';
import type { BarListItem } from '../charts/BarList.js';
import type { LegendItem } from '../charts/Legend.js';
import type { StackBucket, StackSeries } from '../charts/StackedBars.js';
import { timeTicks, type TimeTick } from '../charts/scale.js';
import { percent, pointsDelta, ratio, relativeDelta, type Delta } from './shared.js';

/** Chart groups, bottom of the stack to top. Errors sit on the baseline so they're comparable across buckets. */
export const STATUS_GROUPS = [
  { key: 'error', label: 'Failed', tone: 'tone-error', statuses: ['ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'] },
  { key: 'success', label: 'Succeeded', tone: 'tone-success', statuses: ['SUCCESS'] },
  { key: 'cancelled', label: 'Cancelled', tone: 'tone-cancelled', statuses: ['CANCELLED'] },
  { key: 'active', label: 'Active', tone: 'tone-pending', statuses: [...ACTIVE_STATUSES] },
] as const satisfies readonly (StackSeries & { statuses: readonly string[] })[];
export type StatusGroupKey = (typeof STATUS_GROUPS)[number]['key'];

/** Which group a raw status counts towards. Unknown future statuses fold into the grey "cancelled" group (same grey as their dot). */
export function statusGroup(status: string): StatusGroupKey {
  for (const g of STATUS_GROUPS) if ((g.statuses as readonly string[]).includes(status)) return g.key;
  return 'cancelled';
}

/** A durations row; `failed` (ERROR + MAX_RECOVERY for that name) is optional here so older/fake inputs still fit. */
export type DurationRow = Omit<OverviewStats['durations'][number], 'failed'> & { failed?: number };

export interface OverviewInput {
  /** The adapter's extra fields (overall, runningNow, previous) arrive via the fields below; see from-reader.ts. */
  stats: Omit<OverviewStats, 'durations' | 'overall' | 'runningNow' | 'previous'> & { durations: DurationRow[] };
  /** Not in OverviewStats: PENDING right now, e.g. sum of `statusCounts({ status: ['PENDING'] })`. Tile omitted without it. */
  runningNow?: number;
  /** Not in OverviewStats: overall p95 over all terminal workflows in range (percentiles can't be merged per name). Tile omitted without it. */
  p95Ms?: number;
  /** Not available from the adapter yet: the same range one period earlier. Deltas are omitted without it. */
  previous?: { stats: Pick<OverviewStats, 'buckets'>; p95Ms?: number };
}

export type TileKey = 'total' | 'succeeded' | 'failed' | 'failureRate' | 'running' | 'p95';

export interface StatTile {
  key: TileKey;
  label: string;
  /** Raw value; null when undefined (failure rate with nothing finished). */
  value: number | null;
  valueText: string;
  /** Short muted line under the value, e.g. "of 1,204 finished". */
  hint?: string;
  delta?: Delta;
  /** Per-bucket trend, oldest first; null = gap; zeros draw on the baseline. Absent for snapshot
   *  tiles and for series shorter than MIN_TREND_POINTS (the tile keeps the slot reserved). */
  trend?: (number | null)[];
  /** Glyph left of the label. */
  icon: IconName;
  /** Tone class for the icon and sparkline: the status tones (success, error, pending), accent, warn, neutral. */
  tone: string;
}

/** Failure-rate thresholds for the tile's tone: green below 2%, amber up to 10%, red above. */
export const FAILURE_RATE_WARN = 0.02;
export const FAILURE_RATE_BAD = 0.1;

export function failureRateTone(rate: number | null): string {
  if (rate === null) return 'tone-neutral';
  return rate > FAILURE_RATE_BAD ? 'tone-error' : rate >= FAILURE_RATE_WARN ? 'tone-warn' : 'tone-success';
}

export interface WorkflowNameRow {
  name: string;
  /** Finished (terminal) workflows of this name in range. */
  count: number;
  countText: string;
  /** ERROR + MAX_RECOVERY_ATTEMPTS_EXCEEDED in range; null when the adapter doesn't report it. */
  failed: number | null;
  failedText: string;
  /** null when not known (adapter has no per-name failure counts yet) or no finished runs. */
  failureRate: number | null;
  failureRateText: string;
  p50: number;
  p95: number;
  p50Text: string;
  p95Text: string;
  /** count / largest count, for a bar. */
  share: number;
}

export interface OverviewViewModel {
  range: OverviewRange;
  /** "Last 24 hours" */
  rangeLabel: string;
  /** "per hour" / "per 6 hours" */
  bucketLabel: string;
  tiles: StatTile[];
  /** Shown once over the tiles when the previous period is empty: "No previous 24h to compare yet". */
  compareNote?: string;
  chart: { series: StackSeries[]; buckets: StackBucket[]; ticks: TimeTick[]; label: string };
  legend: LegendItem[];
  workflows: WorkflowNameRow[];
  workflowBars: BarListItem[];
  totals: Record<StatusGroupKey, number> & { all: number; terminal: number };
  /** Nothing created in range. */
  empty: boolean;
}

export const TOP_WORKFLOWS = 20;

/** A sparkline needs at least two points (buckets) to draw a line; zeros are drawn on the baseline. */
export const MIN_TREND_POINTS = 2;

/** The series, or undefined when it is too short to draw a line. */
export function trendOrNone(values: (number | null)[]): (number | null)[] | undefined {
  return values.length >= MIN_TREND_POINTS ? values : undefined;
}


/** Buckets -> per-group counts, sorted by time, with gaps between regular buckets filled with zeros. */
export function groupBuckets(buckets: OverviewStats['buckets'], range: OverviewRange): { start: number; end: number; byGroup: Record<StatusGroupKey, number>; failed: number; terminal: number }[] {
  const sorted = [...buckets].sort((a, b) => a.t - b.t);
  const size = bucketSize(sorted, range);
  const byT = new Map(sorted.map((b) => [b.t, b.byStatus]));
  const out = [];
  if (sorted.length === 0) return [];
  for (let t = sorted[0]!.t; t <= sorted[sorted.length - 1]!.t; t += size) {
    const byGroup = zeroGroups();
    let failed = 0;
    let terminal = 0;
    for (const [status, nRaw] of Object.entries(byT.get(t) ?? {})) {
      const n = Number.isFinite(nRaw) && nRaw > 0 ? nRaw : 0;
      const g = statusGroup(status);
      byGroup[g] += n;
      if (isFailed(status)) failed += n;
      if (g !== 'active') terminal += n;
    }
    out.push({ start: t, end: t + size, byGroup, failed, terminal });
  }
  return out;
}

function bucketSize(sorted: { t: number }[], range: OverviewRange): number {
  let size = Infinity;
  for (let i = 1; i < sorted.length; i++) size = Math.min(size, sorted[i]!.t - sorted[i - 1]!.t);
  return Number.isFinite(size) && size > 0 ? size : OVERVIEW_LAYOUT[range].sizeMs;
}

function zeroGroups(): Record<StatusGroupKey, number> {
  return { error: 0, success: 0, cancelled: 0, active: 0 };
}

function periodTotals(buckets: OverviewStats['buckets'], range: OverviewRange) {
  const g = groupBuckets(buckets, range);
  const t = zeroGroups();
  let terminal = 0;
  for (const b of g) {
    for (const k of Object.keys(t) as StatusGroupKey[]) t[k] += b.byGroup[k];
    terminal += b.terminal;
  }
  const all = t.error + t.success + t.cancelled + t.active;
  return { ...t, all, terminal, failureRate: ratio(t.error, terminal) };
}

export function overviewViewModel(input: OverviewInput): OverviewViewModel {
  const { stats } = input;
  const range = stats.range;
  const grouped = groupBuckets(stats.buckets, range);
  const cur = periodTotals(stats.buckets, range);
  const prev = input.previous ? periodTotals(input.previous.stats.buckets, range) : undefined;
  const vs = `vs previous ${range}`;
  // A previous period with nothing in it isn't a baseline: no per-tile deltas, one note over the strip.
  const noPrevious = prev !== undefined && prev.all === 0;
  const series = (f: (b: (typeof grouped)[number]) => number | null) => trendOrNone(grouped.map(f));

  const tiles: StatTile[] = [
    {
      key: 'total',
      label: 'Workflows',
      value: cur.all,
      valueText: count(cur.all),
      hint: noPrevious ? undefined : `${count(cur.active)} still active`,
      delta: noPrevious ? undefined : relativeDelta(cur.all, prev?.all, null, vs),
      trend: series((b) => b.byGroup.error + b.byGroup.success + b.byGroup.cancelled + b.byGroup.active),
      icon: 'layers',
      tone: 'tone-accent',
    },
    {
      key: 'succeeded',
      label: 'Succeeded',
      value: cur.success,
      valueText: count(cur.success),
      delta: noPrevious ? undefined : relativeDelta(cur.success, prev?.success, true, vs),
      trend: series((b) => b.byGroup.success),
      icon: 'check-circle',
      tone: 'tone-success',
    },
    {
      key: 'failed',
      label: 'Failed',
      value: cur.error,
      valueText: count(cur.error),
      delta: noPrevious ? undefined : relativeDelta(cur.error, prev?.error, false, vs),
      trend: series((b) => b.byGroup.error),
      icon: 'x-circle',
      tone: 'tone-error',
    },
    {
      key: 'failureRate',
      label: 'Failure rate',
      value: cur.failureRate,
      valueText: percent(cur.failureRate),
      hint: cur.terminal > 0 ? `of ${count(cur.terminal)} finished` : 'nothing finished yet',
      delta: pointsDelta(cur.failureRate, prev?.failureRate, false, vs),
      // A bucket where nothing finished has no failures: draw it on the baseline, not as a gap.
      trend: series((b) => ratio(b.failed, b.terminal) ?? 0),
      icon: 'percent',
      tone: failureRateTone(cur.failureRate),
    },
  ];
  if (input.runningNow !== undefined) {
    tiles.push({ key: 'running', label: 'Running now', value: input.runningNow, valueText: count(input.runningNow), icon: 'activity', tone: 'tone-pending' });
  }
  if (input.p95Ms !== undefined) {
    tiles.push({
      key: 'p95',
      label: 'p95 duration',
      value: input.p95Ms,
      valueText: duration(input.p95Ms),
      icon: 'clock',
      tone: 'tone-neutral',
      delta: noPrevious ? undefined : relativeDelta(input.p95Ms, input.previous?.p95Ms, false, vs),
    });
  }
  for (const t of tiles) {
    if (!t.delta) delete t.delta;
    if (t.hint === undefined) delete t.hint;
    if (!t.trend) delete t.trend;
  }

  const buckets: StackBucket[] = grouped.map((b) => ({ start: b.start, end: b.end, values: STATUS_GROUPS.map((g) => b.byGroup[g.key]) }));
  const sizeMs = grouped[0] ? grouped[0].end - grouped[0].start : OVERVIEW_LAYOUT[range].sizeMs;
  const hours = sizeMs / 3_600_000;
  const bucketLabel = hours === 1 ? 'per hour' : Number.isInteger(hours) ? `per ${hours} hours` : `per ${duration(sizeMs)}`;

  const workflows = workflowRows(stats.durations);
  return {
    range,
    rangeLabel: RANGE_LABEL[range],
    bucketLabel,
    tiles,
    ...(noPrevious ? { compareNote: `No previous ${range} to compare yet` } : {}),
    chart: {
      series: STATUS_GROUPS.map(({ key, label, tone }) => ({ key, label, tone })),
      buckets,
      ticks: timeTicks(grouped.map((b) => b.start), sizeMs),
      label: `Workflows created ${bucketLabel} by status`,
    },
    legend: STATUS_GROUPS.map((g) => ({ label: g.label, tone: g.tone, value: count(cur[g.key]) })),
    workflows,
    workflowBars: workflows.map((w) => ({
      label: w.name,
      value: w.countText,
      share: w.share,
      shareText: w.failureRate === null ? undefined : `${w.failureRateText} failed`,
      meta: `p50 ${w.p50Text} · p95 ${w.p95Text}`,
      title: `${w.name}: ${w.countText} finished, p50 ${w.p50Text}, p95 ${w.p95Text}`,
    })),
    totals: { error: cur.error, success: cur.success, cancelled: cur.cancelled, active: cur.active, all: cur.all, terminal: cur.terminal },
    empty: cur.all === 0,
  };
}

/** Sorted by failed count (desc; what needs a look comes first), then count (desc), then name; top 20. */
export function workflowRows(durations: DurationRow[]): WorkflowNameRow[] {
  const failed = (d: DurationRow) => (d.failed !== undefined && Number.isFinite(d.failed) && d.failed > 0 ? d.failed : 0);
  const rows = [...durations]
    .filter((d) => d.count > 0)
    .sort((a, b) => failed(b) - failed(a) || b.count - a.count || a.name.localeCompare(b.name))
    .slice(0, TOP_WORKFLOWS);
  const max = Math.max(0, ...rows.map((r) => r.count));
  return rows.map((d) => {
    const known = d.failed !== undefined;
    const failureRate = known ? ratio(failed(d), d.count) : null;
    const p50 = Number.isFinite(d.p50) ? d.p50 : 0;
    const p95 = Number.isFinite(d.p95) ? d.p95 : 0;
    return {
      name: d.name || '(unnamed)',
      count: d.count,
      countText: count(d.count),
      failed: known ? failed(d) : null,
      failedText: known ? count(failed(d)) : '—',
      failureRate,
      failureRateText: percent(failureRate),
      p50,
      p95,
      p50Text: duration(p50),
      p95Text: duration(p95),
      share: max > 0 ? d.count / max : 0,
    };
  });
}
