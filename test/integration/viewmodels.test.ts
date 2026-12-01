// Feeds real adapter output (compose demo apps, see env.ts) through the Queues and Overview view-models
// and the charts, checking the result is sane: no NaN, totals that add up, valid health levels.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSysDbReader } from '../../src/sysdb/adapter.js';
import type { SysDbReader } from '../../src/sysdb/types.js';
import { StackedBars } from '../../src/web/charts/index.js';
import { overviewViewModel, queuesViewModel } from '../../src/web/viewmodels/index.js';
import { DEMO_APPS, PG_HOST, PG_PORT, readOnlyUrl, unreachableReason } from './env.js';

const up = (await unreachableReason(readOnlyUrl(DEMO_APPS[0]!.database))) === undefined;
if (!up) process.stderr.write(`\n[viewmodels.test] SKIPPED: Postgres for the demo apps is not reachable at ${PG_HOST}:${PG_PORT}.\n`);

const noNaN = (v: unknown) => expect(JSON.stringify(v, (_k, x) => (typeof x === 'number' && !Number.isFinite(x) ? `BAD:${x}` : x))).not.toMatch(/BAD:|NaN/);

describe.skipIf(!up).each(DEMO_APPS)('view-models on $id', (app) => {
  let reader: SysDbReader;
  beforeAll(() => {
    reader = createSysDbReader({ id: app.id, name: app.id, databaseUrl: readOnlyUrl(app.database), schema: 'dbos' }, { queryTimeoutMs: 10_000, overviewCacheMs: 0 });
  });
  afterAll(async () => reader?.close());

  it('queues', async () => {
    const stats = await reader.queues();
    const now = Date.now();
    const vm = queuesViewModel(stats, now);
    noNaN(vm);
    expect(vm.rows).toHaveLength(stats.length);
    const raw = (k: 'enqueued' | 'delayed' | 'pending' | 'suspended') => stats.reduce((a, q) => a + q[k], 0);
    expect(vm.totals).toMatchObject({ enqueued: raw('enqueued'), delayed: raw('delayed'), pending: raw('pending'), suspended: raw('suspended') });
    for (const r of vm.rows) {
      expect(['ok', 'warn', 'bad']).toContain(r.health);
      expect(r.limitsText).not.toBe('');
      if (r.utilisation !== null) expect(r.utilisation).toBeGreaterThanOrEqual(0);
    }
    const internal = vm.rows.findIndex((r) => r.internal);
    if (internal >= 0) expect(vm.rows.slice(internal).every((r) => r.internal)).toBe(true);
  });

  it('overview 24h', async () => {
    const stats = await reader.overview('24h');
    const vm = overviewViewModel({ stats });
    noNaN(vm);
    expect(vm.chart.buckets).toHaveLength(24);
    const rawTotal = stats.buckets.reduce((a, b) => a + Object.values(b.byStatus).reduce((x, y) => x + y, 0), 0);
    expect(vm.totals.all).toBe(rawTotal);
    expect(vm.chart.buckets.reduce((a, b) => a + b.values.reduce((x, y) => x + y, 0), 0)).toBe(rawTotal);
    const rate = vm.tiles.find((t) => t.key === 'failureRate')!.value;
    if (stats.failureRate === null) expect(rate).toBeNull();
    else expect(rate).toBeCloseTo(stats.failureRate, 10);
    expect(vm.workflows.length).toBeLessThanOrEqual(20);
    // Sorted by most failures first, then volume (UX review P2-18; see workflowRows in viewmodels/overview.ts).
    for (let i = 1; i < vm.workflows.length; i++) {
      const prev = vm.workflows[i - 1]!;
      const cur = vm.workflows[i]!;
      const pf = prev.failed ?? 0;
      const cf = cur.failed ?? 0;
      expect(pf > cf || (pf === cf && prev.count >= cur.count)).toBe(true);
    }
    const html = String(await StackedBars({ series: vm.chart.series, buckets: vm.chart.buckets, label: vm.chart.label }).toString());
    expect(html).not.toMatch(/NaN|style=/);
  });
});
