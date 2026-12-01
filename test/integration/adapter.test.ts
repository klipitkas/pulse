// Runs every SysDbReader method against the real demo apps from compose.yaml (see env.ts).
// The demo apps keep creating workflows while this runs, so assertions either pin a time window
// (createdTo = a moment before the test) or allow for growth.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createReadOnlyPool, createSysDbReader } from '../../src/sysdb/adapter.js';
import { overviewBuckets, OVERVIEW_LAYOUT } from '../../src/sysdb/query-helpers.js';
import { UnsupportedSchemaError, type SysDbReader, type WorkflowFilter, type WorkflowRow } from '../../src/sysdb/types.js';
import { overviewInputFromStats } from '../../src/web/viewmodels/from-reader.js';
import { overviewViewModel } from '../../src/web/viewmodels/overview.js';
import { adminUrl, DEMO_APPS, isNewSchema, PG_HOST, PG_PORT, readOnlyUrl, unreachableReason } from './env.js';

const skipReason = await unreachableReason(readOnlyUrl(DEMO_APPS[0]!.database));
if (skipReason) {
  // Straight to stderr: vitest drops console output of a file whose tests are all skipped.
  process.stderr.write(
    `\n[adapter.test] SKIPPED: Postgres for the demo apps is not reachable at ${PG_HOST}:${PG_PORT} (${skipReason}).\n` +
      `Start it with \`docker compose up -d --build\` and wait for the demo apps to create workflows.\n`,
  );
}

const sum = (counts: Record<string, number>) => Object.values(counts).reduce((a, b) => a + b, 0);
const byKeyDesc = (a: WorkflowRow, b: WorkflowRow) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

async function waitFor<T>(what: string, fn: () => Promise<T | undefined>, timeoutMs = 90_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for the demo app: ${what}`);
    await new Promise((r) => setTimeout(r, 2000));
  }
}

describe.skipIf(!!skipReason).each(DEMO_APPS)('SysDbReader on $id (DBOS $language $dbosVersion)', (app) => {
  let reader: SysDbReader;
  /** A moment before the test: rows created before it don't change order or membership. */
  let T: number;

  const first = async (f: WorkflowFilter) => (await reader.listWorkflows(f, undefined, 1)).rows[0];

  beforeAll(async () => {
    reader = createSysDbReader(
      { id: app.id, name: app.id, databaseUrl: readOnlyUrl(app.database), schema: 'dbos' },
      { queryTimeoutMs: 10_000, overviewCacheMs: 0 },
    );
    // A freshly started stack needs a little while to produce each kind of workflow.
    await waitFor('15 workflows, a finished checkout and a finished fanOut', async () => {
      const total = sum(await reader.statusCounts({}));
      const checkout = await first({ name: ['checkout'], status: ['SUCCESS'] });
      const fanOut = await first({ name: ['fanOut'], status: ['SUCCESS', 'ERROR'] });
      return total >= 15 && checkout && fanOut ? true : undefined;
    });
    T = Date.now() - 1000;
  });

  afterAll(async () => {
    await reader?.close();
  });

  it('capabilities match the DBOS version', async () => {
    const caps = await reader.capabilities();
    expect(caps.supported).toBe(true);
    expect(caps.isSharded).toBe(false);
    expect(caps.schemaVersion).toBeGreaterThanOrEqual(100);
    // TS 4.27 and Py 2.31.1 predate 109_workflow_payload_tables; 5.7 / 3.7.0 have it.
    expect(caps.hasPayloadTables).toBe(isNewSchema(app));
    expect(caps.schemaVersion! >= 109).toBe(isNewSchema(app));
    expect(caps.hasLegacyPayloadColumns).toBe(true);
    expect(caps).toMatchObject({ hasApplicationName: true, hasStepTimings: true, hasQueuesTable: true, hasEventsHistory: true });
    // Cached: the same object until the version check interval passes.
    expect(await reader.capabilities()).toBe(caps);
  });

  it('paginates with no duplicates or gaps across 3 pages', async () => {
    const f: WorkflowFilter = { createdTo: T };
    const p1 = await reader.listWorkflows(f, undefined, 5);
    expect(p1.rows).toHaveLength(5);
    expect(p1.next).toBeDefined();
    const p2 = await reader.listWorkflows(f, p1.next, 5);
    const p3 = await reader.listWorkflows(f, p2.next, 5);
    const paged = [...p1.rows, ...p2.rows, ...p3.rows];
    const all = (await reader.listWorkflows(f, undefined, 15)).rows;
    expect(paged.map((r) => r.id)).toEqual(all.map((r) => r.id));
    expect(new Set(paged.map((r) => r.id)).size).toBe(15);
    expect([...paged].sort(byKeyDesc).map((r) => r.id)).toEqual(paged.map((r) => r.id));
  });

  it('maps list rows without payloads and with numeric timestamps', async () => {
    const { rows } = await reader.listWorkflows({ createdTo: T }, undefined, 20);
    for (const r of rows) {
      expect(typeof r.createdAt).toBe('number');
      expect(r.createdAt).toBeLessThan(T);
      expect(typeof r.recoveryAttempts).toBe('number');
      expect(r).not.toHaveProperty('inputs');
      expect(r).not.toHaveProperty('output');
      for (const v of Object.values(r)) expect(v).not.toBeUndefined();
    }
  });

  it('treats a bad cursor as the first page and clamps the limit', async () => {
    const f: WorkflowFilter = { createdTo: T };
    const firstPage = await reader.listWorkflows(f, undefined, 3);
    expect((await reader.listWorkflows(f, 'not-a-cursor!', 3)).rows).toEqual(firstPage.rows);
    expect((await reader.listWorkflows(f, Buffer.from('["x",1]').toString('base64url'), 3)).rows).toEqual(firstPage.rows);
    expect((await reader.listWorkflows(f, undefined, 10_000)).rows.length).toBeLessThanOrEqual(200);
  });

  it('filters narrow the list', async () => {
    const base: WorkflowFilter = { createdTo: T };
    const check = async (f: WorkflowFilter, pred: (r: WorkflowRow) => boolean) => {
      const { rows } = await reader.listWorkflows({ ...base, ...f }, undefined, 50);
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) expect(pred(r), JSON.stringify(r)).toBe(true);
      return rows;
    };
    await check({ status: ['SUCCESS'] }, (r) => r.status === 'SUCCESS');
    await check({ name: ['checkout', 'fanOut'] }, (r) => r.name === 'checkout' || r.name === 'fanOut');
    const one = (await reader.listWorkflows(base, undefined, 1)).rows[0]!;
    const prefix = one.id.slice(0, Math.max(3, one.id.length - 3));
    const byPrefix = await check({ idPrefix: prefix }, (r) => r.id.startsWith(prefix));
    expect(byPrefix.map((r) => r.id)).toContain(one.id);
    expect((await reader.listWorkflows({ ...base, idPrefix: '%' })).rows).toHaveLength(0); // LIKE metacharacters are literal
    const from = one.createdAt - 60_000;
    await check({ createdFrom: from }, (r) => r.createdAt >= from && r.createdAt < T);
    if (one.appVersion) await check({ appVersion: [one.appVersion] }, (r) => r.appVersion === one.appVersion);
    if (one.executor) await check({ executor: [one.executor] }, (r) => r.executor === one.executor);
    expect((await reader.listWorkflows({ ...base, name: ['no-such-workflow'] })).rows).toHaveLength(0);
  });

  it('statusCounts ignores the status filter and agrees with other filters', async () => {
    const all = await reader.statusCounts({ createdTo: T });
    // Statuses move on while the apps run, but the number of rows created before T does not.
    expect(sum(await reader.statusCounts({ createdTo: T, status: ['ERROR'] }))).toBe(sum(all));
    const checkout = await reader.statusCounts({ createdTo: T, name: ['checkout'] });
    expect(sum(checkout)).toBeGreaterThan(0);
    expect(sum(checkout)).toBeLessThan(sum(all));
  });

  it('getWorkflow returns payloads for a SUCCESS workflow, and null for an unknown ID', async () => {
    const wf = (await first({ name: ['checkout'], status: ['SUCCESS'] }))!;
    const d = (await reader.getWorkflow(wf.id))!;
    expect(d.id).toBe(wf.id);
    expect(d.status).toBe('SUCCESS');
    expect(d.output.text).not.toBeNull();
    expect(d.inputs.text).not.toBeNull();
    expect(d.error.text).toBeNull();
    expect(d.output.serialization).toBe(d.inputs.serialization);
    expect(d.completedAt).toBeGreaterThanOrEqual(d.createdAt);
    expect(await reader.getWorkflow('pulse-no-such-workflow')).toBeNull();
  });

  it('getWorkflow returns the error of a failed workflow', async () => {
    const wf = (await first({ name: ['failingPayment'], status: ['ERROR'] }))!;
    expect(wf).toBeDefined();
    const d = (await reader.getWorkflow(wf.id))!;
    expect(d.error.text).not.toBeNull();
  });

  it('lists steps of a multi-step workflow in order', async () => {
    const wf = (await first({ name: ['checkout'], status: ['SUCCESS'] }))!;
    const steps = await reader.listSteps(wf.id);
    expect(steps.length).toBeGreaterThanOrEqual(3);
    const ids = steps.map((s) => s.functionId);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of steps) {
      expect(s.name).not.toBe('');
      if (s.startedAt !== undefined && s.completedAt !== undefined) expect(s.completedAt).toBeGreaterThanOrEqual(s.startedAt);
    }
    expect(steps.some((s) => s.startedAt !== undefined)).toBe(true);
    expect(await reader.listSteps('pulse-no-such-workflow')).toEqual([]);
  });

  it('links children to their parent', async () => {
    const parent = (await first({ name: ['fanOut'], status: ['SUCCESS', 'ERROR'] }))!;
    const children = await reader.listChildren(parent.id);
    expect(children.length).toBeGreaterThan(0);
    expect(new Set(children.map((c) => c.id)).size).toBe(children.length);
    for (const c of children) {
      expect(c.name).toBe('childTask');
      expect(c.parentId).toBe(parent.id);
    }
    const steps = await reader.listSteps(parent.id);
    for (const s of steps) if (s.childWorkflowId) expect(children.map((c) => c.id)).toContain(s.childWorkflowId);
    const viaFilter = (await reader.listWorkflows({ parentId: parent.id })).rows;
    expect(viaFilter.map((c) => c.id).sort()).toEqual(children.map((c) => c.id).sort());
  });

  it('lists events with history', async () => {
    const wf = (await first({ name: ['checkout'], status: ['SUCCESS'] }))!;
    const events = await reader.listEvents(wf.id);
    const status = events.find((e) => e.key === 'status');
    expect(status).toBeDefined();
    expect(status!.value.text).not.toBeNull();
    expect(status!.history?.length).toBeGreaterThanOrEqual(1);
    expect(status!.history!.at(-1)!.value.text).toBe(status!.value.text);
  });

  it('lists messages sent to a workflow', async () => {
    // The demo answers ~65% of approvals 5-30 s after starting them; a fresh stack may need a moment.
    const msgs = await waitFor(
      'an approval workflow with a message',
      async () => {
        const { rows } = await reader.listWorkflows({ name: ['approval'] }, undefined, 30);
        const found = (await Promise.all(rows.map((r) => reader.listMessages(r.id)))).flat();
        return found.length ? found : undefined;
      },
      50_000,
    );
    for (const m of msgs) {
      expect(m.topic).toBe('approval');
      expect(m.message.text).not.toBeNull();
      expect(typeof m.createdAt).toBe('number');
    }
  });

  it('reports queue stats', async () => {
    const queues = await reader.queues();
    expect(queues.length).toBeGreaterThan(0);
    const reports = queues.find((q) => q.name === 'reports');
    expect(reports).toBeDefined();
    for (const q of queues) {
      for (const n of [q.enqueued, q.pending, q.delayed, q.suspended]) expect(Number.isInteger(n) && n >= 0).toBe(true);
      if (q.enqueued > 0) expect(q.oldestEnqueuedAt).toBeLessThanOrEqual(Date.now());
      if (q.delayed > 0) expect(typeof q.oldestDelayedUntil).toBe('number');
      else expect(q.oldestDelayedUntil).toBeUndefined();
      if (q.limits) expect(typeof q.limits.partitioned).toBe('boolean');
    }
  });

  it.each(['24h', '7d'] as const)('overview %s buckets sum to the counts in range', async (range) => {
    const { from, to } = overviewBuckets(range, Date.now());
    const before = sum(await reader.statusCounts({ createdFrom: from, createdTo: to }));
    const o = await reader.overview(range);
    const after = sum(await reader.statusCounts({ createdFrom: from, createdTo: to }));
    expect(o.range).toBe(range);
    expect(o.buckets).toHaveLength(OVERVIEW_LAYOUT[range].count);
    expect(o.buckets[0]!.t).toBe(from);
    const total = o.buckets.reduce((a, b) => a + sum(b.byStatus), 0);
    expect(total).toBeGreaterThanOrEqual(before);
    expect(total).toBeLessThanOrEqual(after);
    expect(o.failureRate).not.toBeNull();
    expect(o.failureRate!).toBeGreaterThan(0); // the demo always has failing payments
    expect(o.failureRate!).toBeLessThan(1);
    expect(o.durations.length).toBeGreaterThan(0);
    expect(o.durations.length).toBeLessThanOrEqual(20);
    for (const d of o.durations) {
      expect(d.count).toBeGreaterThan(0);
      expect(d.p50).toBeGreaterThanOrEqual(0);
      expect(d.p95).toBeGreaterThanOrEqual(d.p50);
    }
    expect(o.durations.map((d) => d.count)).toEqual([...o.durations.map((d) => d.count)].sort((a, b) => b - a));
    expect(o.previous).toBeUndefined();
  });

  it.each(['24h', '7d'] as const)('overview %s: failed per name, overall percentiles, running now, previous period', async (range) => {
    const pendingBefore = (await reader.statusCounts({ status: ['PENDING'] })).PENDING ?? 0;
    const o = await reader.overview(range, { comparePrevious: true });
    const pendingAfter = (await reader.statusCounts({ status: ['PENDING'] })).PENDING ?? 0;

    // failed per name: failingPayment always fails, checkout never does.
    for (const d of o.durations) {
      expect(d.failed).toBeGreaterThanOrEqual(0);
      expect(d.failed).toBeLessThanOrEqual(d.count);
    }
    const fp = o.durations.find((d) => d.name === 'failingPayment');
    if (fp) expect(fp.failed).toBe(fp.count);
    const co = o.durations.find((d) => d.name === 'checkout');
    if (co) expect(co.failed).toBe(0);

    // Overall percentiles: over every terminal workflow, so the count matches the per-name counts
    // (the demo has fewer than 20 names), give or take workflows finishing between the statements.
    expect(o.overall.count).toBeGreaterThan(0);
    expect(o.overall.p50).not.toBeNull();
    expect(o.overall.p95!).toBeGreaterThanOrEqual(o.overall.p50!);
    const perName = o.durations.reduce((a, d) => a + d.count, 0);
    expect(Math.abs(o.overall.count - perName)).toBeLessThanOrEqual(Math.max(5, perName * 0.05));

    // Running now: PENDING, between two snapshots give or take churn.
    expect(Number.isInteger(o.runningNow) && o.runningNow >= 0).toBe(true);
    expect(o.runningNow).toBeGreaterThanOrEqual(Math.min(pendingBefore, pendingAfter) - 10);
    expect(o.runningNow).toBeLessThanOrEqual(Math.max(pendingBefore, pendingAfter) + 10);

    // Previous window: same layout shifted back one span; its rows are in the past, so counts are stable.
    const { from, to } = overviewBuckets(range, Date.now());
    const span = to - from;
    const prev = o.previous!;
    expect(prev).toBeDefined();
    expect(prev.buckets).toHaveLength(o.buckets.length);
    prev.buckets.forEach((b, i) => expect(b.t).toBe(o.buckets[i]!.t - span));
    const prevCounts = await reader.statusCounts({ createdFrom: from - span, createdTo: from });
    expect(prev.total).toBe(sum(prevCounts));
    expect(prev.byStatus).toEqual(prevCounts);
    expect(prev.buckets.reduce((a, b) => a + sum(b.byStatus), 0)).toBe(prev.total);
    if (prev.overall.count === 0) expect(prev.overall.p95).toBeNull();

    // End to end through the view-model adapter.
    const vm = overviewViewModel(overviewInputFromStats(o));
    expect(vm.tiles.map((t) => t.key)).toEqual(expect.arrayContaining(['running', 'p95']));
  });

  it('returns bounded distinct values for the filter dropdowns', async () => {
    const names = await reader.distinctValues('name');
    expect(names).toEqual(expect.arrayContaining(['checkout', 'fanOut', 'childTask']));
    expect(new Set(names).size).toBe(names.length);
    expect(await reader.distinctValues('queue')).toContain('reports');
    expect((await reader.distinctValues('appVersion')).length).toBeGreaterThan(0);
    expect((await reader.distinctValues('executor')).length).toBeGreaterThan(0);
  });

  it('changeToken is stable at rest per call and changes as the demo app writes', async () => {
    const [a, b] = await Promise.all([reader.changeToken(), reader.changeToken()]);
    expect(a).toBe(b); // concurrent callers share one check
    expect(a).toMatch(/^[sf]:/);
    // The demo app ticks every 2-5 s; stats counters lag writes by ~1-2 s.
    await waitFor('a new change token', async () => ((await reader.changeToken()) !== a ? true : undefined), 15_000);
  });

  it('scopes to application_name (rows of that app, or unclaimed)', async () => {
    const unscoped = sum(await reader.statusCounts({ createdTo: T }));
    const own = createSysDbReader(
      { id: app.id, name: app.id, databaseUrl: readOnlyUrl(app.database), schema: 'dbos', applicationName: app.id },
      { queryTimeoutMs: 10_000 },
    );
    const other = createSysDbReader(
      { id: app.id, name: app.id, databaseUrl: readOnlyUrl(app.database), schema: 'dbos', applicationName: 'pulse-other-app' },
      { queryTimeoutMs: 10_000 },
    );
    try {
      // The demo apps set DBOS name = APP_NAME = the app id, so every row belongs to it.
      expect(sum(await own.statusCounts({ createdTo: T }))).toBe(unscoped);
      expect(sum(await other.statusCounts({ createdTo: T }))).toBeLessThan(unscoped);
    } finally {
      await Promise.all([own.close(), other.close()]);
    }
  });

  it('refuses a schema without DBOS tables with UnsupportedSchemaError', async () => {
    const r = createSysDbReader(
      { id: app.id, name: app.id, databaseUrl: readOnlyUrl(app.database), schema: 'pulse_no_such_schema' },
      { queryTimeoutMs: 10_000 },
    );
    try {
      expect((await r.capabilities()).supported).toBe(false);
      await expect(r.listWorkflows({})).rejects.toBeInstanceOf(UnsupportedSchemaError);
    } finally {
      await r.close();
    }
  });

  it('read-only sessions: writes fail even for a superuser, and the session settings are applied', async () => {
    const update = (sql: postgres.Sql) => sql`UPDATE dbos.workflow_status SET updated_at = updated_at WHERE FALSE`;
    // The reader's own pool settings, on a superuser URL: default_transaction_read_only refuses the write.
    const admin = createReadOnlyPool(adminUrl(app.database), { queryTimeoutMs: 1234, maxConnections: 1 });
    // And as the read-only role Pulse is meant to use.
    const ro = createReadOnlyPool(readOnlyUrl(app.database), { queryTimeoutMs: 1234, maxConnections: 1 });
    try {
      await expect(update(admin)).rejects.toMatchObject({ code: '25006' }); // read_only_sql_transaction
      await expect(update(ro)).rejects.toMatchObject({ code: expect.stringMatching(/^(25006|42501)$/) });
      const [s] = await admin`SELECT current_setting('statement_timeout') AS st, current_setting('application_name') AS an,
        current_setting('default_transaction_read_only') AS ro`;
      expect(s).toEqual({ st: '1234ms', an: 'pulse', ro: 'on' });
    } finally {
      await Promise.all([admin.end(), ro.end()]);
    }
  });
});
