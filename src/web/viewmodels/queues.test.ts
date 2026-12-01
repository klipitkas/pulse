import { describe, expect, it } from 'vitest';
import type { QueueStats } from '../../sysdb/types.js';
import { limitsText, queueRow, queuesViewModel } from './queues.js';

const NOW = Date.UTC(2026, 11, 1, 12);
const q = (name: string, o: Partial<QueueStats> = {}): QueueStats => ({ name, enqueued: 0, delayed: 0, pending: 0, suspended: 0, ...o });

describe('queueRow health', () => {
  it('is ok with a short wait', () => {
    expect(queueRow(q('a', { enqueued: 2, oldestEnqueuedAt: NOW - 59_000 }), NOW).health).toBe('ok');
  });
  it('warns over 1 minute and is bad over 10 minutes', () => {
    expect(queueRow(q('a', { enqueued: 1, oldestEnqueuedAt: NOW - 61_000 }), NOW)).toMatchObject({ health: 'warn', oldestWaitText: '1m 1s' });
    expect(queueRow(q('a', { enqueued: 1, oldestEnqueuedAt: NOW - 600_000 }), NOW).health).toBe('warn');
    expect(queueRow(q('a', { enqueued: 1, oldestEnqueuedAt: NOW - 600_001 }), NOW).health).toBe('bad');
  });
  it('warns at the concurrency limit only with a backlog', () => {
    const full = { pending: 2, limits: { concurrency: 2, partitioned: false } };
    expect(queueRow(q('a', full), NOW)).toMatchObject({ health: 'ok', utilisation: 1, utilisationText: '2 / 2 running · 100%' });
    expect(queueRow(q('a', { ...full, enqueued: 3, oldestEnqueuedAt: NOW - 40_000 }), NOW)).toMatchObject({ health: 'warn', healthReason: 'At concurrency limit (2): 3 waiting, oldest 40s' });
  });
  it('states the threshold a slow or stuck wait crossed', () => {
    expect(queueRow(q('a', { enqueued: 1, oldestEnqueuedAt: NOW - 61_000 }), NOW).healthReason).toBe('Oldest enqueued workflow has waited 1m 1s (slow after 1m)');
    expect(queueRow(q('a', { enqueued: 1, oldestEnqueuedAt: NOW - 3_600_000 }), NOW).healthReason).toBe('Oldest enqueued workflow has waited 1h 0m (stuck after 10m)');
  });
  it('ignores a stale oldestEnqueuedAt when nothing is enqueued', () => {
    expect(queueRow(q('a', { oldestEnqueuedAt: NOW - 3_600_000 }), NOW)).toMatchObject({ health: 'ok', oldestWaitMs: null });
  });
  it('has no utilisation without a known concurrency', () => {
    expect(queueRow(q('a', { pending: 5 }), NOW)).toMatchObject({ utilisation: null, utilisationText: null, limitsKnown: false, limitsText: 'limits unknown' });
  });
});

describe('queueRow: delayed waits', () => {
  const NOW_ = 1_000_000_000;
  const base = { name: 'q', enqueued: 0, delayed: 2, pending: 0, suspended: 0 };
  it('ignores delayed workflows that are not due yet or within the 1 min grace', () => {
    expect(queueRow({ ...base, oldestDelayedUntil: NOW_ + 60_000 }, NOW_).health).toBe('ok');
    expect(queueRow({ ...base, oldestDelayedUntil: NOW_ - 30_000 }, NOW_).oldestWaitMs).toBeNull();
  });
  it('counts overdue delayed workflows as waiting', () => {
    const warn = queueRow({ ...base, oldestDelayedUntil: NOW_ - 2 * 60_000 }, NOW_);
    expect(warn.health).toBe('warn');
    expect(warn.healthReason).toContain('overdue');
    expect(queueRow({ ...base, oldestDelayedUntil: NOW_ - 11 * 60_000 }, NOW_).health).toBe('bad');
  });
  it('uses the longer of the enqueued wait and the delayed overdue time', () => {
    const r = queueRow({ ...base, enqueued: 1, oldestEnqueuedAt: NOW_ - 5 * 60_000, oldestDelayedUntil: NOW_ - 2 * 60_000 }, NOW_);
    expect(r.oldestWaitMs).toBe(5 * 60_000);
    expect(r.healthReason).toContain('enqueued');
  });
});

describe('limitsText', () => {
  it('lists the known limits', () => {
    expect(limitsText({ concurrency: 1, workerConcurrency: 2, rateLimit: { max: 10, periodSec: 60 }, partitioned: false })).toBe('concurrency 1 · worker 2 · 10/min');
    expect(limitsText({ rateLimit: { max: 5, periodSec: 30 }, partitioned: true })).toBe('5/30s · partitioned');
    expect(limitsText({ partitioned: false })).toBe('no limits');
    expect(limitsText(undefined)).toBe('limits unknown');
  });
});

describe('queuesViewModel', () => {
  const stats = [
    q('_dbos_internal_queue', { enqueued: 50, oldestEnqueuedAt: NOW - 3_600_000 }),
    q('small', { enqueued: 1, oldestEnqueuedAt: NOW }),
    q('big', { enqueued: 10, delayed: 5, oldestEnqueuedAt: NOW }),
    q('slow', { enqueued: 1, oldestEnqueuedAt: NOW - 120_000 }),
    q('stuck', { enqueued: 1, oldestEnqueuedAt: NOW - 3_600_000 }),
    q('idle', { limits: { concurrency: 4, partitioned: false } }),
  ];
  const vm = queuesViewModel(stats, NOW);

  it('sorts unhealthy first, then backlog, internal last', () => {
    expect(vm.rows.map((r) => r.name)).toEqual(['stuck', 'slow', 'big', 'small', 'idle', '_dbos_internal_queue']);
    expect(vm.rows.at(-1)).toMatchObject({ internal: true, health: 'bad' });
    expect(vm.backlogBars.at(-1)).toMatchObject({ dim: true });
  });
  it('totals across queues', () => {
    expect(vm.totals).toMatchObject({ queues: 6, enqueued: 63, delayed: 5, backlog: 68, unhealthy: 3 });
    expect(vm.totals.text.backlog).toBe('68');
    expect(vm.health).toBe('bad');
  });
  it('scales backlog bars to the longest backlog', () => {
    expect(vm.backlogBars.find((b) => b.label === '_dbos_internal_queue')!.share).toBe(1);
    expect(vm.backlogBars.find((b) => b.label === 'idle')).toMatchObject({ share: 0, meta: '0 / 4 running · 0%' });
  });
  it('handles no queues', () => {
    expect(queuesViewModel([], NOW)).toMatchObject({ empty: true, showBacklog: false, health: 'ok', rows: [], totals: { backlog: 0, attentionText: 'All queues healthy' } });
  });
  it('says how many queues need attention, in agreement', () => {
    expect(vm.totals.attentionText).toBe('3 need attention');
    expect(queuesViewModel([q('a', { enqueued: 1, oldestEnqueuedAt: NOW - 120_000 })], NOW).totals.attentionText).toBe('1 needs attention');
  });
  it('shows the backlog card only with two or more queues, never in amber', () => {
    expect(vm.showBacklog).toBe(true);
    expect(queuesViewModel([q('only', { enqueued: 9 })], NOW).showBacklog).toBe(false);
    expect(vm.backlogBars.map((b) => b.tone)).not.toContain('tone-enqueued');
  });
  it('lets an internal queue warn without raising page health', () => {
    expect(queuesViewModel([q('_dbos_internal_queue', { enqueued: 1, oldestEnqueuedAt: NOW - 120_000 })], NOW).health).toBe('ok');
  });
});
