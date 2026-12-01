// Workflow actions against the real demo apps (compose.yaml), through DBOSClient 5.7.0 as `pulse_actions`.
// New schemas (TS 5.7, Py 3.7.0 = schema 136): cancel → resume → the app's own executor picks it up, and fork from a
// middle step runs to completion. The TS client acting on Python workflows is the cross-language proof.
// Old schemas (TS 4.27, Py 2.31.1 = schema 108): every action is refused by the capability gate.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../../src/config.js';
import { createActionService, type ActionKind, type ActionService } from '../../src/actions/index.js';
import { createSysDbReader } from '../../src/sysdb/adapter.js';
import type { SysDbReader } from '../../src/sysdb/types.js';
import { actionsUrl, adminUrl, DEMO_APPS, isNewSchema, PG_HOST, PG_PORT, readOnlyUrl, unreachableReason, type DemoApp } from './env.js';

const skipReason = await unreachableReason(actionsUrl(DEMO_APPS[0]!.database));
if (skipReason) {
  process.stderr.write(
    `\n[actions.test] SKIPPED: Postgres for the demo apps is not reachable as pulse_actions at ${PG_HOST}:${PG_PORT} (${skipReason}).\n` +
      'Start it with `docker compose up -d --build`; apply grants with `docker compose exec -T postgres bash -s < docker/postgres/init.sh`.\n',
  );
}

const NEW = DEMO_APPS.filter(isNewSchema);
const OLD = DEMO_APPS.filter((a) => !isNewSchema(a));
const evidence = (line: string) => process.stderr.write(`[actions.test] ${line}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const config = {
  host: '127.0.0.1',
  port: 0,
  actionsEnabled: true,
  auth: { mode: 'none' },
  queryTimeoutMs: 10_000,
  pollIntervalS: 5,
  apps: DEMO_APPS.map((a) => ({ id: a.id, name: a.id, databaseUrl: readOnlyUrl(a.database), actionsDatabaseUrl: actionsUrl(a.database), schema: 'dbos' })),
} as Config;

let service: ActionService;
const readers = new Map<string, SysDbReader>();
const admins = new Map<string, postgres.Sql>();
const readerFor = (id: string) => readers.get(id)!;
const admin = (app: DemoApp) => admins.get(app.id)!;

beforeAll(() => {
  if (skipReason) return;
  for (const a of config.apps) readers.set(a.id, createSysDbReader(a, { queryTimeoutMs: 10_000, overviewCacheMs: 0 }));
  for (const a of DEMO_APPS) admins.set(a.id, postgres(adminUrl(a.database), { max: 2, onnotice: false }));
  service = createActionService(config, { readerFor });
});

afterAll(async () => {
  if (skipReason) return;
  await service.close();
  await Promise.all([...readers.values()].map((r) => r.close()));
  await Promise.all([...admins.values()].map((s) => s.end({ timeout: 2 })));
});

interface StatusRow {
  status: string;
  started_at_epoch_ms: string | null;
  executor_id: string | null;
  queue_name: string | null;
}
const statusOf = async (app: DemoApp, id: string) =>
  (await admin(app)<StatusRow[]>`SELECT status, started_at_epoch_ms::text, executor_id, queue_name FROM dbos.workflow_status WHERE workflow_uuid = ${id}`)[0];

/** Polls until `done(status)`; returns the distinct statuses seen, in order. */
async function watch(app: DemoApp, id: string, done: (s: string) => boolean, timeoutMs: number): Promise<string[]> {
  const seen: string[] = [];
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const s = (await statusOf(app, id))!.status;
    if (seen.at(-1) !== s) seen.push(s);
    if (done(s)) return seen;
    if (Date.now() > deadline) throw new Error(`${app.id}: ${id} still ${s} after ${timeoutMs} ms (seen ${seen.join(' → ')})`);
    await sleep(250);
  }
}

async function waitForRows<T>(what: string, fn: () => Promise<T[]>, timeoutMs = 90_000): Promise<T[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const rows = await fn();
    if (rows.length) return rows;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for the demo app: ${what}`);
    await sleep(2000);
  }
}

async function auditFor(app: DemoApp, workflowId: string) {
  return service.recentAudit(app.id, { workflowId, limit: 50 });
}

describe.skipIf(!!skipReason).each(NEW)('actions on $id (DBOS $language $dbosVersion, schema 136)', (app) => {
  it('plan allows all three actions where the status permits', async () => {
    const [w] = await waitForRows('a SUCCESS checkout', () => admin(app)<{ id: string }[]>`
      SELECT workflow_uuid AS id FROM dbos.workflow_status WHERE name = 'checkout' AND status = 'SUCCESS' ORDER BY created_at DESC LIMIT 1`);
    const fork = await service.plan(app.id, 'fork', w!.id);
    expect(fork.allowed, fork.reason).toBe(true);
    // Python's function_id starts at 1, TS's at 0: the offered steps are the recorded ones.
    expect(fork.options?.steps?.[0]?.functionId).toBe(app.language === 'py' ? 1 : 0);
    const cancel = await service.plan(app.id, 'cancel', w!.id);
    expect(cancel.allowed).toBe(false);
    expect(cancel.reason).toContain('already SUCCESS');
    const resume = await service.plan(app.id, 'resume', w!.id);
    expect(resume.allowed).toBe(false);
  });

  it('cancels an ENQUEUED workflow, which then stays off the queue until resumed', { timeout: 60_000 }, async () => {
    const candidates = await waitForRows('ENQUEUED buildReport', () => admin(app)<{ id: string }[]>`
      SELECT workflow_uuid AS id FROM dbos.workflow_status
      WHERE name = 'buildReport' AND status = 'ENQUEUED' ORDER BY created_at DESC LIMIT 5`);
    let id: string | undefined;
    for (const c of candidates) {
      const r = await service.execute(app.id, 'cancel', c.id, { cancelChildren: false }, 'integration-test');
      if (r.ok && (await statusOf(app, c.id))?.status === 'CANCELLED') {
        id = c.id;
        break;
      }
    }
    expect(id, 'cancel an ENQUEUED workflow').toBeDefined();
    await sleep(3000);
    expect((await statusOf(app, id!))?.status).toBe('CANCELLED');

    const r = await service.execute(app.id, 'resume', id!, {}, 'integration-test');
    expect(r.ok, r.error).toBe(true);
    const after = await statusOf(app, id!);
    expect(['ENQUEUED', 'PENDING', 'SUCCESS']).toContain(after?.status);
    expect(after?.queue_name).toBe('reports');
    evidence(`${app.id}: ENQUEUED ${id} → cancel → CANCELLED (held 3 s) → resume → ${after?.status} on queue reports`);

    const audit = await auditFor(app, id!);
    expect(audit.map((a) => `${a.action}:${a.status}`)).toEqual(expect.arrayContaining(['cancel:ok', 'resume:ok']));
  });

  it('cancels a running (PENDING) workflow; resume is picked up by the app’s own executor', { timeout: 150_000 }, async () => {
    // approval waits up to 90 s in recv and reminder sleeps 10–40 s: both stay PENDING long enough to cancel.
    let id: string | undefined;
    const deadline = Date.now() + 60_000;
    while (!id && Date.now() < deadline) {
      const candidates = await admin(app)<{ id: string }[]>`
        SELECT workflow_uuid AS id FROM dbos.workflow_status
        WHERE name IN ('approval', 'reminder') AND status = 'PENDING'
          AND created_at > (EXTRACT(EPOCH FROM now()) * 1000 - 20000)
        ORDER BY created_at DESC LIMIT 5`;
      for (const c of candidates) {
        const plan = await service.plan(app.id, 'cancel', c.id);
        if (!plan.allowed) continue;
        const r = await service.execute(app.id, 'cancel', c.id, { cancelChildren: false }, 'integration-test');
        expect(r.ok, r.error).toBe(true);
        if ((await statusOf(app, c.id))?.status === 'CANCELLED') {
          id = c.id;
          break;
        }
      }
      if (!id) await sleep(2000);
    }
    expect(id, 'found a PENDING approval/reminder to cancel').toBeDefined();
    const before = await statusOf(app, id!);

    const resumePlan = await service.plan(app.id, 'resume', id!);
    expect(resumePlan.allowed, resumePlan.reason).toBe(true);
    expect(resumePlan.requires?.[0]).toContain('must be up');
    const t0 = Date.now();
    const r = await service.execute(app.id, 'resume', id!, {}, 'integration-test');
    expect(r.ok, r.error).toBe(true);
    const immediately = (await statusOf(app, id!))!.status;
    const seen = await watch(app, id!, (s) => s === 'PENDING' || s === 'SUCCESS' || s === 'ERROR', 60_000);
    const picked = await statusOf(app, id!);
    // started_at_epoch_ms is the dequeue time: resume clears it, the executor's dequeue sets it again.
    expect(Number(picked?.started_at_epoch_ms)).toBeGreaterThanOrEqual(t0 - 1000);
    expect(picked?.executor_id).toBeTruthy();
    evidence(
      `${app.id}: PENDING ${id} → cancel → ${before?.status} → resume (TS DBOSClient 5.7) → ${[immediately, ...seen.filter((s, i) => i > 0 || s !== immediately)].join(' → ')}; ` +
        `dequeued by executor ${picked?.executor_id} after ${Date.now() - t0} ms on ${picked?.queue_name}`,
    );

    const audit = await auditFor(app, id!);
    expect(audit.filter((a) => a.status === 'ok').map((a) => a.action)).toEqual(expect.arrayContaining(['cancel', 'resume']));
    expect(audit.some((a) => a.status === 'pending')).toBe(false);
  });

  it('forks a SUCCESS multi-step workflow from a middle step; the fork copies earlier steps and completes', { timeout: 120_000 }, async () => {
    const [w] = await waitForRows('a recent SUCCESS checkout', () => admin(app)<{ id: string }[]>`
      SELECT workflow_uuid AS id FROM dbos.workflow_status
      WHERE name = 'checkout' AND status = 'SUCCESS' AND created_at > (EXTRACT(EPOCH FROM now()) * 1000 - 600000)
      ORDER BY created_at DESC LIMIT 1`);
    const steps = await readerFor(app.id).listSteps(w!.id);
    expect(steps.length).toBeGreaterThanOrEqual(3);
    const startStep = steps[Math.floor(steps.length / 2)]!.functionId;
    const plan = await service.plan(app.id, 'fork', w!.id, { startStep });
    expect(plan.allowed, plan.reason).toBe(true);

    const t0 = Date.now();
    const r = await service.execute(app.id, 'fork', w!.id, { startStep }, 'integration-test');
    expect(r.ok, r.error).toBe(true);
    const forkId = r.newWorkflowId!;
    expect(forkId).toBeTruthy();

    const [row] = await admin(app)<{ forked_from: string; name: string }[]>`
      SELECT forked_from, name FROM dbos.workflow_status WHERE workflow_uuid = ${forkId}`;
    expect(row).toEqual({ forked_from: w!.id, name: 'checkout' });

    const seen = await watch(app, forkId, (s) => s === 'SUCCESS' || s === 'ERROR', 60_000);
    expect(seen.at(-1)).toBe('SUCCESS');

    type Op = { function_id: number; function_name: string; output: string | null; serialization: string | null; completed_at_epoch_ms: string };
    const ops = (id: string) => admin(app)<Op[]>`
      SELECT function_id, function_name, output, serialization, completed_at_epoch_ms::text
      FROM dbos.operation_outputs WHERE workflow_uuid = ${id} ORDER BY function_id`;
    const [orig, forked] = await Promise.all([ops(w!.id), ops(forkId)]);
    // Steps before startStep are byte-for-byte copies, including completion times (not re-run).
    const copied = forked.filter((o) => o.function_id < startStep);
    expect(copied).toEqual(orig.filter((o) => o.function_id < startStep));
    // Steps from startStep on ran again in the fork, after it was created.
    const rerun = forked.filter((o) => o.function_id >= startStep);
    expect(rerun.map((o) => o.function_name)).toEqual(orig.filter((o) => o.function_id >= startStep).map((o) => o.function_name));
    expect(rerun.every((o) => Number(o.completed_at_epoch_ms) >= t0 - 1000)).toBe(true);
    expect(forked.map((o) => o.function_id)).toEqual(orig.map((o) => o.function_id));
    evidence(
      `${app.id}: fork ${w!.id} from step ${startStep} → ${forkId}: ${seen.join(' → ')} in ${Date.now() - t0} ms; ` +
        `copied [${copied.map((o) => `${o.function_id}:${o.function_name}`).join(', ')}], re-ran [${rerun.map((o) => `${o.function_id}:${o.function_name}`).join(', ')}]`,
    );

    const audit = await auditFor(app, w!.id);
    expect(audit.find((a) => a.action === 'fork' && a.status === 'ok')?.newWorkflowId).toBe(forkId);
  });
});

describe.skipIf(!!skipReason).each(OLD)('actions on $id (DBOS $language $dbosVersion, schema 108)', (app) => {
  it('refuses every action with the capability reason, and audits the refusal', async () => {
    const [w] = await waitForRows('a PENDING or SUCCESS workflow', () => admin(app)<{ id: string }[]>`
      SELECT workflow_uuid AS id FROM dbos.workflow_status ORDER BY created_at DESC LIMIT 1`);
    for (const kind of ['cancel', 'resume', 'fork'] as ActionKind[]) {
      const plan = await service.plan(app.id, kind, w!.id);
      expect(plan.allowed).toBe(false);
      expect(plan.reason).toMatch(/^app schema 108 lacks /);
      evidence(`${app.id} ${kind}: ${plan.reason}`);
    }
    const r = await service.execute(app.id, 'cancel', w!.id, {}, 'integration-test');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('workflow_status.suspend_key');
    const audit = await auditFor(app, w!.id);
    expect(audit[0]).toMatchObject({ id: r.auditId, action: 'cancel', status: 'error' });
  });
});
