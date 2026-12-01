// Every chart with sample data, for the /_components gallery. Deterministic (seeded), so screenshots diff.
import type { QueueStats } from '../../sysdb/types.js';
import type { OverviewInput } from '../viewmodels/overview.js';
import { overviewViewModel, queuesViewModel, type StatTile } from '../viewmodels/index.js';
import { BarList } from './BarList.js';
import { Legend } from './Legend.js';
import { Meter } from './Meter.js';
import { Sparkline } from './Sparkline.js';
import { StackedBars } from './StackedBars.js';

const H = 3_600_000;

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/** A plausible day: a daytime hump, a failure spike at 14:00, a few active in the newest hours. */
export function sampleOverview(now: number, range: '24h' | '7d' = '24h'): OverviewInput['stats'] {
  const size = range === '24h' ? H : 6 * H;
  const n = range === '24h' ? 24 : 28;
  const last = Math.floor(now / size) * size;
  const r = rng(7);
  const buckets = Array.from({ length: n }, (_, i) => {
    const t = last - (n - 1 - i) * size;
    const hour = new Date(t).getUTCHours();
    const base = Math.round((40 + 90 * Math.max(0, Math.sin(((hour - 6) / 24) * 2 * Math.PI)) + 20 * r()) * (size / H));
    const error = Math.round(base * (hour === 14 ? 0.22 : 0.02 * r()));
    const cancelled = r() < 0.3 ? Math.round(3 * r()) + 1 : 0;
    const active = i >= n - 2 ? Math.round(6 + 10 * r()) : 0;
    const byStatus: Record<string, number> = { SUCCESS: base - error, ERROR: error, CANCELLED: cancelled };
    if (active) byStatus.PENDING = active;
    if (i === n - 1) byStatus.MAX_RECOVERY_ATTEMPTS_EXCEEDED = 1;
    return { t, byStatus };
  });
  return {
    range,
    buckets,
    failureRate: null,
    durations: [
      { name: 'checkoutWorkflow', count: 1_204, p50: 840, p95: 4_200 },
      { name: 'sendReceiptEmail', count: 982, p50: 310, p95: 1_900 },
      { name: 'syncInventory', count: 233, p50: 61_000, p95: 312_000 },
      { name: 'nightlyReport', count: 24, p50: 1_820_000, p95: 2_400_000 },
      { name: 'refundWorkflow', count: 7, p50: 2_300, p95: 9_100 },
    ],
  };
}

export function sampleQueues(now: number): QueueStats[] {
  return [
    { name: 'emails', enqueued: 42, delayed: 0, pending: 4, suspended: 0, oldestEnqueuedAt: now - 95_000, limits: { concurrency: 4, workerConcurrency: 2, rateLimit: { max: 10, periodSec: 60 }, partitioned: false } },
    { name: 'payments', enqueued: 3, delayed: 0, pending: 1, suspended: 0, oldestEnqueuedAt: now - 14 * 60_000, limits: { concurrency: 1, partitioned: false } },
    { name: 'reports', enqueued: 12, delayed: 8, pending: 2, suspended: 1, oldestEnqueuedAt: now - 20_000 },
    { name: 'webhooks', enqueued: 0, delayed: 0, pending: 0, suspended: 0, limits: { concurrency: 8, partitioned: true } },
    { name: '_dbos_internal_queue', enqueued: 2, delayed: 0, pending: 0, suspended: 0, oldestEnqueuedAt: now - 5_000 },
  ];
}

function Tile(props: { tile: StatTile }) {
  const t = props.tile;
  const deltaClass = t.delta ? `c-tile-delta is-${t.delta.good === null ? 'neutral' : t.delta.good ? 'good' : 'bad'}` : '';
  return (
    <div class="c-tile">
      <div class="c-tile-top">
        <span class="c-tile-label">{t.label}</span>
        {t.trend && <Sparkline values={t.trend} label={`${t.label} per bucket`} tone={t.tone} />}
      </div>
      <span class="c-tile-value">{t.valueText}</span>
      <span class="c-tile-hint">
        {t.delta && <span class={deltaClass}>{t.delta.text}</span>} {t.delta ? t.delta.vs : (t.hint ?? '')}
      </span>
    </div>
  );
}

export function ChartsPreview(props: { now?: number }) {
  const now = props.now ?? Date.now();
  const stats = sampleOverview(now);
  const prev = sampleOverview(now - 24 * H);
  const vm = overviewViewModel({ stats, runningNow: 14, p95Ms: 4_200, previous: { stats: { buckets: prev.buckets.map((b) => ({ ...b, byStatus: { ...b.byStatus, ERROR: Math.round((b.byStatus.ERROR ?? 0) * 0.6) } })) }, p95Ms: 3_900 } });
  const week = overviewViewModel({ stats: sampleOverview(now, '7d') });
  const empty = overviewViewModel({ stats: { range: '24h', buckets: [], failureRate: null, durations: [] } });
  const queues = queuesViewModel(sampleQueues(now), now);

  return (
    <div class="c-preview">
      <section class="card">
        <header class="card-head">
          <h2 class="card-title">Stat tiles with Sparkline</h2>
        </header>
        <div class="c-tiles">
          {vm.tiles.map((t) => (
            <Tile tile={t} />
          ))}
        </div>
      </section>

      <div class="c-preview-row">
        <section class="card">
          <header class="card-head">
            <h2 class="card-title">Workflows {vm.bucketLabel}</h2>
            <Legend items={vm.legend} label="Status groups" />
          </header>
          <div class="c-preview-body">
            <StackedBars series={vm.chart.series} buckets={vm.chart.buckets} ticks={vm.chart.ticks} label={vm.chart.label} />
          </div>
        </section>
        <section class="card">
          <header class="card-head">
            <h2 class="card-title">Queue backlog</h2>
            <span class="card-meta">{queues.totals.text.backlog} waiting</span>
          </header>
          <BarList items={queues.backlogBars} label="Backlog by queue" />
        </section>
      </div>

      <div class="c-preview-row">
        <section class="card">
          <header class="card-head">
            <h2 class="card-title">Last 7 days, {week.bucketLabel}</h2>
            <Legend items={week.legend} label="Status groups" />
          </header>
          <div class="c-preview-body">
            <StackedBars series={week.chart.series} buckets={week.chart.buckets} ticks={week.chart.ticks} label={week.chart.label} />
          </div>
        </section>
        <section class="card">
          <header class="card-head">
            <h2 class="card-title">Top workflows</h2>
            <span class="card-meta">finished, {vm.rangeLabel.toLowerCase()}</span>
          </header>
          <BarList items={vm.workflowBars} label="Finished workflows by name" />
        </section>
      </div>

      <div class="c-preview-row">
        <section class="card">
          <header class="card-head">
            <h2 class="card-title">Empty range</h2>
          </header>
          <div class="c-preview-body">
            <StackedBars series={empty.chart.series} buckets={empty.chart.buckets} label={empty.chart.label} />
          </div>
        </section>
        <section class="card">
          <header class="card-head">
            <h2 class="card-title">Empty bar list</h2>
          </header>
          <BarList items={[]} label="Backlog by queue" emptyText="No queues yet" />
        </section>
        <section class="card">
          <header class="card-head">
            <h2 class="card-title">Meter (queue running cell)</h2>
          </header>
          <div class="c-preview-body">
            {[0, 0.25, 1, 1.5].map((v) => (
              <p class="running-cell">
                <span class="num">{v}</span>
                <Meter value={v} />
              </p>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}
