// Queues page view-model: adapter QueueStats -> display-ready rows. Pure; `now` is passed in.
import { count, duration } from '../format.js';
import { INTERNAL_QUEUE_NAME, type QueueStats } from '../../sysdb/types.js';
import type { BarListItem } from '../charts/BarList.js';
import { percent } from './shared.js';

export type Health = 'ok' | 'warn' | 'bad';

export interface QueueThresholds {
  /** Oldest ENQUEUED wait above this is `warn`. Default 1 min. */
  warnWaitMs: number;
  /** Oldest ENQUEUED wait above this is `bad`. Default 10 min. */
  badWaitMs: number;
}
export const DEFAULT_QUEUE_THRESHOLDS: QueueThresholds = { warnWaitMs: 60_000, badWaitMs: 600_000 };

export interface QueueRow {
  name: string;
  /** `_dbos_internal_queue` (resumes/recovery): sorted last, shown dimmed. */
  internal: boolean;
  enqueued: number;
  delayed: number;
  /** PENDING = running (dequeued). */
  pending: number;
  suspended: number;
  /** Waiting to run: enqueued + delayed. Sort key and bar length. */
  backlog: number;
  counts: { enqueued: string; delayed: string; pending: string; suspended: string; backlog: string };
  /** Global concurrency limit, when the `queues` row has one. */
  concurrency?: number;
  /** pending / concurrency; null without a known limit. Can exceed 1 (limit lowered while running). */
  utilisation: number | null;
  /** "3 / 4 running · 75%", or null without a known limit. */
  utilisationText: string | null;
  oldestEnqueuedAt?: number;
  /** now - oldest ENQUEUED created_at; null when nothing is enqueued. */
  oldestWaitMs: number | null;
  /** "4m 12s", or null. */
  oldestWaitText: string | null;
  /** When the oldest wait started (now - oldestWaitMs), so the page can tick it; null when nothing waits. */
  waitSince: number | null;
  health: Health;
  /** Why it isn't ok, in words; null when ok. */
  healthReason: string | null;
  /** healthReason around its duration (`before` + duration since `since` + `after`), so the page can tick it. */
  healthWait: { before: string; since: number; after: string } | null;
  limitsKnown: boolean;
  /** "concurrency 1 · worker 2 · 10/min · partitioned", "no limits", or "limits unknown". */
  limitsText: string;
}

export interface QueuesViewModel {
  rows: QueueRow[];
  totals: {
    queues: number;
    enqueued: number;
    delayed: number;
    pending: number;
    suspended: number;
    backlog: number;
    unhealthy: number;
    /** "All queues healthy", "1 needs attention", "3 need attention". */
    attentionText: string;
    /** The queue with the longest wait, or null when nothing waits. */
    oldest: { name: string; waitText: string; since: number | null } | null;
    text: { enqueued: string; delayed: string; pending: string; suspended: string; backlog: string };
  };
  /** Worst health across non-internal queues (the internal queue only counts when it is `bad`). */
  health: Health;
  /** Backlog bars for BarList, in row order, scaled to the longest backlog. */
  backlogBars: BarListItem[];
  /** The backlog card only adds a comparison with two or more queues; with one it repeats the table row. */
  showBacklog: boolean;
  empty: boolean;
}

const HEALTH_RANK: Record<Health, number> = { bad: 0, warn: 1, ok: 2 };

/** How long past delay_until a DELAYED workflow may sit before it counts as waiting. */
export const DELAY_GRACE_MS = 60_000;

export function queueRow(q: QueueStats, now: number, t: QueueThresholds = DEFAULT_QUEUE_THRESHOLDS): QueueRow {
  const n = (v: number) => (Number.isFinite(v) && v > 0 ? v : 0);
  const enqueued = n(q.enqueued);
  const delayed = n(q.delayed);
  const pending = n(q.pending);
  const suspended = n(q.suspended);
  const backlog = enqueued + delayed;
  const concurrency = q.limits?.concurrency !== undefined && q.limits.concurrency > 0 ? q.limits.concurrency : undefined;
  const utilisation = concurrency ? pending / concurrency : null;
  const enqueuedWait = enqueued > 0 && q.oldestEnqueuedAt !== undefined ? Math.max(0, now - q.oldestEnqueuedAt) : null;
  // A DELAYED workflow is waiting by design until delay_until; once that is more than a minute in the
  // past it should have been picked up, so the overdue time counts as waiting too.
  const delayedOverdue = delayed > 0 && q.oldestDelayedUntil !== undefined && now - q.oldestDelayedUntil > DELAY_GRACE_MS ? now - q.oldestDelayedUntil : null;
  const oldestWaitMs = enqueuedWait === null && delayedOverdue === null ? null : Math.max(enqueuedWait ?? 0, delayedOverdue ?? 0);
  const waitWhat = delayedOverdue !== null && (enqueuedWait === null || delayedOverdue > enqueuedWait) ? 'Oldest delayed workflow is overdue by' : 'Oldest enqueued workflow has waited';

  // Every reason carries the threshold it crossed, so "40s" or "4m" reads against a limit.
  let health: Health = 'ok';
  let healthWait: QueueRow['healthWait'] = null;
  if (oldestWaitMs !== null && oldestWaitMs > t.badWaitMs) {
    health = 'bad';
    healthWait = { before: `${waitWhat} `, since: now - oldestWaitMs, after: ` (stuck after ${roundDuration(t.badWaitMs)})` };
  } else if (oldestWaitMs !== null && oldestWaitMs > t.warnWaitMs) {
    health = 'warn';
    healthWait = { before: `${waitWhat} `, since: now - oldestWaitMs, after: ` (slow after ${roundDuration(t.warnWaitMs)})` };
  }
  let healthReason = healthWait ? `${healthWait.before}${duration(now - healthWait.since)}${healthWait.after}` : null;
  if (!healthWait && utilisation !== null && concurrency !== undefined && utilisation >= 1 && enqueued > 0) {
    health = 'warn';
    const head = `At concurrency limit (${count(concurrency)}): ${count(enqueued)} waiting`;
    if (enqueuedWait !== null) healthWait = { before: `${head}, oldest `, since: now - enqueuedWait, after: '' };
    healthReason = enqueuedWait !== null ? `${head}, oldest ${duration(enqueuedWait)}` : head;
  }

  return {
    name: q.name,
    internal: q.name === INTERNAL_QUEUE_NAME,
    enqueued,
    delayed,
    pending,
    suspended,
    backlog,
    counts: { enqueued: count(enqueued), delayed: count(delayed), pending: count(pending), suspended: count(suspended), backlog: count(backlog) },
    ...(concurrency !== undefined ? { concurrency } : {}),
    utilisation,
    utilisationText: concurrency ? `${count(pending)} / ${count(concurrency)} running · ${percent(utilisation)}` : null,
    ...(q.oldestEnqueuedAt !== undefined ? { oldestEnqueuedAt: q.oldestEnqueuedAt } : {}),
    oldestWaitMs,
    oldestWaitText: oldestWaitMs === null ? null : duration(oldestWaitMs),
    waitSince: oldestWaitMs === null ? null : now - oldestWaitMs,
    health,
    healthReason,
    healthWait,
    limitsKnown: q.limits !== undefined,
    limitsText: limitsText(q.limits),
  };
}

/** A threshold as people say it: "1m", "10m", not "1m 0s". */
function roundDuration(ms: number): string {
  return duration(ms).replace(/ 0(?:s|m|h)$/, '');
}

export function limitsText(l: QueueStats['limits']): string {
  if (!l) return 'limits unknown';
  const parts: string[] = [];
  if (l.concurrency !== undefined) parts.push(`concurrency ${count(l.concurrency)}`);
  if (l.workerConcurrency !== undefined) parts.push(`worker ${count(l.workerConcurrency)}`);
  if (l.rateLimit) parts.push(`${count(l.rateLimit.max)}/${period(l.rateLimit.periodSec)}`);
  if (l.partitioned) parts.push('partitioned');
  return parts.length ? parts.join(' · ') : 'no limits';
}

function period(sec: number): string {
  if (sec === 1) return 's';
  if (sec === 60) return 'min';
  if (sec === 3600) return 'h';
  if (sec === 86400) return 'day';
  if (sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec % 60 === 0) return `${sec / 60}min`;
  return `${sec}s`;
}

/** Internal queue last; then bad, warn, ok; then larger backlog, more running, name. */
export function compareQueueRows(a: QueueRow, b: QueueRow): number {
  return (
    Number(a.internal) - Number(b.internal) ||
    HEALTH_RANK[a.health] - HEALTH_RANK[b.health] ||
    b.backlog - a.backlog ||
    b.pending - a.pending ||
    a.name.localeCompare(b.name)
  );
}

/**
 * What the queues page shows, minus the clock: the stored stats plus each queue's health and which
 * wait it reports. The wait durations themselves tick in the browser (data-since), so a refresh that
 * only moved the clock answers 204.
 */
export function queuesFingerprintInput(stats: QueueStats[], vm: QueuesViewModel): unknown {
  return [stats, vm.rows.map((r) => [r.name, r.health, r.healthWait?.before ?? null, r.healthWait?.after ?? null])];
}

export function queuesViewModel(stats: QueueStats[], now: number, thresholds: Partial<QueueThresholds> = {}): QueuesViewModel {
  const t = { ...DEFAULT_QUEUE_THRESHOLDS, ...thresholds };
  const rows = stats.map((q) => queueRow(q, now, t)).sort(compareQueueRows);
  const total = (k: 'enqueued' | 'delayed' | 'pending' | 'suspended' | 'backlog') => rows.reduce((a, r) => a + r[k], 0);
  const totals = {
    queues: rows.length,
    enqueued: total('enqueued'),
    delayed: total('delayed'),
    pending: total('pending'),
    suspended: total('suspended'),
    backlog: total('backlog'),
    unhealthy: rows.filter((r) => r.health !== 'ok').length,
  };
  let health: Health = 'ok';
  for (const r of rows) {
    if (r.internal && r.health !== 'bad') continue;
    if (HEALTH_RANK[r.health] < HEALTH_RANK[health]) health = r.health;
  }
  const maxBacklog = Math.max(0, ...rows.map((r) => r.backlog));
  const backlogBars: BarListItem[] = rows.map((r) => ({
    label: r.name,
    value: r.counts.backlog,
    share: maxBacklog > 0 ? r.backlog / maxBacklog : 0,
    shareText: totals.backlog > 0 ? percent(r.backlog / totals.backlog) : '—',
    meta: r.utilisationText ?? r.limitsText,
    // Amber is the Enqueued status colour; queue health never borrows it.
    tone: r.health === 'bad' ? 'tone-error' : 'tone-accent',
    dim: r.internal,
    title: `${r.name}: ${r.counts.enqueued} enqueued, ${r.counts.delayed} delayed, ${r.counts.pending} running, ${r.counts.suspended} suspended`,
  }));
  const oldest = rows.reduce<QueueRow | undefined>((a, r) => (r.oldestWaitMs !== null && (!a || (a.oldestWaitMs ?? 0) < r.oldestWaitMs) ? r : a), undefined);
  return {
    rows,
    totals: {
      ...totals,
      oldest: oldest ? { name: oldest.name, waitText: oldest.oldestWaitText ?? '–', since: oldest.waitSince } : null,
      attentionText: totals.unhealthy === 0 ? 'All queues healthy' : `${count(totals.unhealthy)} ${totals.unhealthy === 1 ? 'needs' : 'need'} attention`,
      text: { enqueued: count(totals.enqueued), delayed: count(totals.delayed), pending: count(totals.pending), suspended: count(totals.suspended), backlog: count(totals.backlog) },
    },
    health,
    backlogBars,
    showBacklog: rows.length >= 2,
    empty: rows.length === 0,
  };
}
