import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { Config } from '../config.js';
import type { AuditBegin, AuditFinish, AuditStore } from '../audit/index.js';
import { redact } from '../audit/index.js';
import { buildCapabilities } from '../sysdb/capabilities.js';
import type { Capabilities, StepRow, SysDbReader, WorkflowDetail, WorkflowRow } from '../sysdb/types.js';
import { ALL_REQUIRED_COLUMNS, checkActionCapability, minimumFor, REQUIRED_COLUMNS } from './columns.js';
import type { WorkflowActionsClient } from './client.js';
import { createActionService, DISABLED_REASON, UnknownAppError, WorkflowNotFoundError, type AuditEntry } from './index.js';
import { buttonStates, presentCapabilities } from './availability.js';
import { buildPlan, defaultForkStartStep, forkStartSteps, normalizeParams, type PlanInput } from './plan.js';

const fixture = (v: number) =>
  buildCapabilities(
    readFileSync(new URL(`../sysdb/fixtures/columns-v${v}.txt`, import.meta.url), 'utf8')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean),
    v,
  );
const caps108 = fixture(108);
const caps136 = fixture(136);

const payload = (text: string | null = null, serialization: string | null = null) => ({ text, serialization });
function wf(status: string, extra: Partial<WorkflowDetail> = {}): WorkflowDetail {
  return {
    id: 'wf-1',
    status,
    name: 'checkout',
    appVersion: 'v-abc',
    createdAt: 1,
    recoveryAttempts: 0,
    inputs: payload('{"json":[1]}', 'js_superjson'),
    output: payload(),
    error: payload(),
    ...extra,
  };
}
const step = (functionId: number, name: string, failed = false, childWorkflowId?: string): StepRow => ({
  functionId,
  name,
  output: payload(failed ? null : '"x"'),
  error: payload(failed ? '{"message":"boom"}' : null),
  childWorkflowId,
});
const TS_STEPS = [step(0, 'reserveInventory'), step(1, 'chargeCard'), step(2, 'DBOS.setEvent'), step(3, 'sendReceipt')];
const PY_STEPS = [step(1, 'reserveInventory'), step(2, 'chargeCard'), step(3, 'DBOS.setEvent'), step(4, 'sendReceipt')];

const input = (kind: PlanInput['kind'], status: string, extra: Partial<PlanInput> = {}): PlanInput => ({
  kind,
  appId: 'app',
  actionsEnabled: true,
  caps: caps136,
  workflow: wf(status),
  steps: TS_STEPS,
  children: 0,
  ...extra,
});

describe('capability gate (columns the 5.7 client writes)', () => {
  it('every required column exists in schema 136', () => {
    expect(ALL_REQUIRED_COLUMNS.filter((c) => !caps136.columns.has(c))).toEqual([]);
    for (const k of ['cancel', 'resume', 'fork'] as const) expect(checkActionCapability(k, caps136)).toEqual({ ok: true });
  });

  it('schema 108 (TS 4.27 / Py 2.31) lacks columns for every action, with a precise reason', () => {
    const cancel = checkActionCapability('cancel', caps108);
    const resume = checkActionCapability('resume', caps108);
    const fork = checkActionCapability('fork', caps108);
    expect(cancel).toMatchObject({ ok: false, missing: ['workflow_status.suspend_key', 'workflow_status.result_waiter_ids'] });
    expect(resume).toMatchObject({ ok: false, missing: ['workflow_status.suspend_key', 'workflow_status.archive_pending'] });
    expect(fork).toMatchObject({ ok: false, missing: ['workflow_input.workflow_uuid', 'workflow_input.inputs', 'operation_outputs.retention_timestamp'] });
    expect(!cancel.ok && cancel.reason).toBe(
      'app schema 108 lacks workflow_status.suspend_key, workflow_status.result_waiter_ids; the pinned DBOS client (@dbos-inc/dbos-sdk 5.7.0) writes these, so cancel needs schema ≥ 136 (DBOS TS ≥ 5.7 / Python ≥ 3.7.0). Upgrade the app\'s DBOS SDK and restart it to migrate.',
    );
    expect(!resume.ok && resume.reason).toContain('resume needs schema ≥ 134 (DBOS TS ≥ 5.7 / Python ≥ 3.7.0)');
    expect(!fork.ok && fork.reason).toContain('fork needs schema ≥ 110 (DBOS TS ≥ 5.0 / Python ≥ 3.0.0)');
  });

  it('every column the gate needs is one the 108 schema has, except the listed newer ones', () => {
    const missing108 = ALL_REQUIRED_COLUMNS.filter((c) => !caps108.columns.has(c));
    expect(missing108.sort()).toEqual(
      [
        'operation_outputs.retention_timestamp',
        'workflow_input.inputs',
        'workflow_input.workflow_uuid',
        'workflow_status.archive_pending',
        'workflow_status.result_waiter_ids',
        'workflow_status.suspend_key',
      ].sort(),
    );
    expect(minimumFor('cancel').migration).toBe(136);
  });

  it('refuses sharded schemas', () => {
    const sharded: Capabilities = { ...caps136, isSharded: true };
    expect(checkActionCapability('cancel', sharded)).toMatchObject({ ok: false });
  });

  it('required lists are non-empty and table-qualified', () => {
    for (const cols of Object.values(REQUIRED_COLUMNS)) for (const c of cols) expect(c).toMatch(/^[a-z_]+\.[a-z_]+$/);
  });
});

describe('plan: cancel', () => {
  it.each(['PENDING', 'ENQUEUED', 'DELAYED', 'SUSPENDED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'])('allows %s', (s) => {
    const p = buildPlan(input('cancel', s));
    expect(p.allowed).toBe(true);
    expect(p.clientCall).toBe('client.cancelWorkflow("wf-1", { cancelChildren: false })');
    expect(p.effects[0]).toContain(`from ${s} to CANCELLED`);
  });
  it.each(['SUCCESS', 'ERROR', 'CANCELLED'])('is a no-op on %s, and says so', (s) => {
    const p = buildPlan(input('cancel', s));
    expect(p.allowed).toBe(false);
    expect(p.reason).toContain(`already ${s}`);
    expect(p.reason).toContain('do nothing');
  });
  it('shows the cascade and child count', () => {
    const p = buildPlan(input('cancel', 'PENDING', { children: 3 }), { cancelChildren: true });
    expect(p.clientCall).toContain('cancelChildren: true');
    expect(p.effects.join(' ')).toContain('3 direct children');
    expect(p.options).toEqual({ children: 3, cancelChildren: true });
    expect(buildPlan(input('cancel', 'PENDING', { children: 2 })).warnings?.[0]).toContain('2 child workflows');
  });
});

describe('plan: resume', () => {
  it.each(['CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'])('allows %s without warnings', (s) => {
    const p = buildPlan(input('resume', s));
    expect(p.allowed).toBe(true);
    expect(p.warnings).toBeUndefined();
    expect(p.clientCall).toBe('client.resumeWorkflow("wf-1")');
    expect(p.effects[0]).toContain('"_dbos_internal_queue"');
    expect(p.requires?.[0]).toContain('"v-abc"');
  });
  it.each(['SUCCESS', 'ERROR'])('refuses %s (the SDK leaves it unchanged)', (s) => {
    const p = buildPlan(input('resume', s));
    expect(p.allowed).toBe(false);
    expect(p.reason).toContain('fork it');
  });
  it.each(['PENDING', 'ENQUEUED'])('allows active %s with a double-run warning', (s) => {
    const p = buildPlan(input('resume', s));
    expect(p.allowed).toBe(true);
    expect(p.warnings?.[0]).toContain('run twice');
  });
  it('keeps the row’s own queue', () => {
    const p = buildPlan(input('resume', 'CANCELLED', { workflow: wf('CANCELLED', { queue: 'reports' }) }));
    expect(p.effects[0]).toContain('"reports"');
    expect(p.effects[0]).toContain('limits');
  });
});

describe('plan: fork', () => {
  it('valid start steps come from the recorded steps (TS from 0, Python from 1)', () => {
    expect(forkStartSteps(TS_STEPS)).toEqual([0, 1, 2, 3, 4]);
    expect(forkStartSteps(PY_STEPS)).toEqual([1, 2, 3, 4, 5]);
    expect(forkStartSteps([])).toEqual([0]);
    expect(defaultForkStartStep(PY_STEPS)).toBe(1);
    expect(defaultForkStartStep([step(1, 'a'), step(2, 'b', true)])).toBe(2);
  });
  it('forks a SUCCESS workflow from a middle step', () => {
    const p = buildPlan(input('fork', 'SUCCESS'), { startStep: 2 });
    expect(p.allowed).toBe(true);
    expect(p.clientCall).toBe('client.forkWorkflow("wf-1", 2)');
    expect(p.effects.join('\n')).toContain('Copies 2 recorded steps with function_id < 2 (0 reserveInventory, 1 chargeCard)');
    expect(p.effects.join('\n')).toContain('Runs again from step 2 (DBOS.setEvent): 2 recorded steps');
    expect(p.options?.steps).toHaveLength(4);
    expect(p.requires?.[0]).toContain('"v-abc"');
  });
  it('Python step 1 copies nothing; step 0 is not offered', () => {
    const py = input('fork', 'SUCCESS', { steps: PY_STEPS });
    expect(buildPlan(py, { startStep: 1 }).effects.join('\n')).toContain('Copies no steps');
    const bad = buildPlan(py, { startStep: 0 });
    expect(bad.allowed).toBe(false);
    expect(bad.reason).toContain('choose one of: 1, 2, 3, 4, 5');
  });
  it('rejects out-of-range steps and reports a version change', () => {
    expect(buildPlan(input('fork', 'ERROR'), { startStep: 9 }).allowed).toBe(false);
    const p = buildPlan(input('fork', 'ERROR'), { startStep: 1, applicationVersion: 'v-new' });
    expect(p.clientCall).toBe('client.forkWorkflow("wf-1", 1, { applicationVersion: "v-new" })');
    expect(p.requires?.[0]).toContain('"v-new"');
    expect(p.effects.join(' ')).toContain('instead of the original\'s "v-abc"');
  });
  it('warns about copied child workflows', () => {
    const p = buildPlan(input('fork', 'SUCCESS', { steps: [step(0, 'start', false, 'child-1'), step(1, 'b')] }), { startStep: 1 });
    expect(p.warnings?.[0]).toContain('child workflows');
  });
});

describe('plan: gating precedence', () => {
  it('disabled beats everything, capability beats status', () => {
    expect(buildPlan(input('cancel', 'SUCCESS', { actionsEnabled: false, caps: caps108 })).reason).toBe(DISABLED_REASON);
    expect(buildPlan(input('cancel', 'SUCCESS', { caps: caps108 })).reason).toContain('app schema 108 lacks');
    expect(buildPlan(input('cancel', 'PENDING', { caps: caps108 })).allowed).toBe(false);
  });
});

describe('normalizeParams', () => {
  it('validates untrusted input', () => {
    expect(normalizeParams('fork', {}, { requireStartStep: true })).toEqual({ error: 'startStep is required for fork' });
    expect(normalizeParams('fork', { startStep: -1 })).toHaveProperty('error');
    expect(normalizeParams('fork', { startStep: 1.5 })).toHaveProperty('error');
    expect(normalizeParams('fork', { startStep: '2' as unknown as number })).toHaveProperty('error');
    expect(normalizeParams('fork', { startStep: 2, applicationVersion: 'a\nb' })).toHaveProperty('error');
    expect(normalizeParams('fork', { startStep: 2, applicationVersion: '' })).toEqual({ params: { startStep: 2 } });
    expect(normalizeParams('cancel', { cancelChildren: 'yes' as unknown as boolean })).toHaveProperty('error');
    expect(normalizeParams('resume', { startStep: 3, cancelChildren: true })).toEqual({ params: {} });
  });
});

describe('redact', () => {
  it('strips credentials', () => {
    expect(redact('connect postgres://pulse_actions:s3cret@db:5432/x failed')).toBe('connect postgres://***@db:5432/x failed');
    expect(redact('password=hunter2 host=x')).toBe('password=*** host=x');
  });
});

// ---------- service with fakes ----------

class FakeAudit implements AuditStore {
  rows = new Map<string, AuditEntry>();
  log: string[] = [];
  failMigrate = false;
  async migrate() {
    if (this.failMigrate) throw new Error('permission denied for database demo');
  }
  async begin(e: AuditBegin) {
    const id = `a${this.rows.size + 1}`;
    this.rows.set(id, { id, at: Date.now(), ...e, status: 'pending' });
    this.log.push(`begin ${id}`);
    return id;
  }
  async finish(id: string, r: AuditFinish) {
    const row = this.rows.get(id)!;
    this.rows.set(id, { ...row, ...r });
    this.log.push(`finish ${id} ${r.status}`);
  }
  async record(e: AuditBegin, r: AuditFinish) {
    const id = `a${this.rows.size + 1}`;
    this.rows.set(id, { id, at: Date.now(), ...e, ...r });
    this.log.push(`record ${id} ${r.status}`);
    return id;
  }
  async list() {
    return [...this.rows.values()].reverse();
  }
  async close() {}
}

function fakeReader(detail: WorkflowDetail | null, caps = caps136, steps = TS_STEPS, children: WorkflowRow[] = []): SysDbReader {
  return {
    capabilities: async () => caps,
    getWorkflow: async () => detail,
    listSteps: async () => steps,
    listChildren: async () => children,
    distinctValues: async () => ['v-abc'],
  } as unknown as SysDbReader;
}

function setup(opts: { enabled?: boolean; detail?: WorkflowDetail | null; caps?: Capabilities; clientError?: Error } = {}) {
  const audit = new FakeAudit();
  const calls: string[] = [];
  let created = 0;
  const client: WorkflowActionsClient = {
    async cancelWorkflow(id, o) {
      calls.push(`cancel ${id} ${o?.cancelChildren}`);
      audit.log.push('call');
      if (opts.clientError) throw opts.clientError;
    },
    async resumeWorkflow(id) {
      calls.push(`resume ${id}`);
      audit.log.push('call');
    },
    async forkWorkflow(id, s, o) {
      calls.push(`fork ${id} ${s} ${o?.applicationVersion}`);
      audit.log.push('call');
      return 'new-wf';
    },
    async destroy() {
      calls.push('destroy');
    },
  };
  const config = {
    actionsEnabled: opts.enabled ?? true,
    queryTimeoutMs: 1000,
    apps: [{ id: 'app', name: 'App', databaseUrl: 'postgres://ro:pw@h/db', actionsDatabaseUrl: 'postgres://act:pw@h/db', schema: 'dbos' }],
  } as unknown as Config;
  const auditUrls: string[] = [];
  const svc = createActionService(config, {
    readerFor: () => fakeReader(opts.detail === undefined ? wf('PENDING') : opts.detail, opts.caps),
    clientFactory: async () => {
      created++;
      return client;
    },
    auditFactory: (url) => {
      auditUrls.push(url);
      return audit;
    },
  });
  return { svc, audit, calls, auditUrls, created: () => created };
}

describe('ActionService', () => {
  it('refuses when disabled without touching any database', async () => {
    const t = setup({ enabled: false });
    expect(await t.svc.execute('app', 'cancel', 'wf-1', {}, 'alice')).toEqual({ ok: false, error: DISABLED_REASON });
    expect(t.auditUrls).toEqual([]);
    expect(t.created()).toBe(0);
    expect(await t.svc.recentAudit('app')).toEqual([]);
    const p = await t.svc.plan('app', 'cancel', 'wf-1');
    expect(p).toMatchObject({ allowed: false, reason: DISABLED_REASON });
  });

  it('audit lifecycle: pending row before the call, then ok', async () => {
    const t = setup();
    const r = await t.svc.execute('app', 'cancel', 'wf-1', { cancelChildren: true }, 'alice');
    expect(r).toEqual({ ok: true, auditId: 'a1', newWorkflowId: undefined });
    expect(t.audit.log).toEqual(['begin a1', 'call', 'finish a1 ok']);
    expect(t.audit.rows.get('a1')).toMatchObject({
      actor: 'alice',
      action: 'cancel',
      status: 'ok',
      params: { cancelChildren: true, statusBefore: 'PENDING', clientCall: 'client.cancelWorkflow("wf-1", { cancelChildren: true })' },
    });
    expect(t.auditUrls).toEqual(['postgres://act:pw@h/db']);
    expect(JSON.stringify([...t.audit.rows.values()])).not.toContain('pw@');
  });

  it('records client errors (redacted) and keeps the client lazy and shared', async () => {
    const t = setup({ clientError: new Error('connect to postgres://act:pw@h/db refused') });
    const r = await t.svc.execute('app', 'cancel', 'wf-1', {}, 'bob');
    expect(r).toMatchObject({ ok: false, auditId: 'a1', error: 'connect to postgres://***@h/db refused' });
    expect(t.audit.rows.get('a1')).toMatchObject({ status: 'error', error: 'connect to postgres://***@h/db refused' });
    await t.svc.execute('app', 'cancel', 'wf-1', {}, 'bob');
    expect(t.created()).toBe(1);
    await t.svc.close();
    expect(t.calls.at(-1)).toBe('destroy');
  });

  it('fork returns the new id and passes the version', async () => {
    const t = setup({ detail: wf('SUCCESS') });
    const r = await t.svc.execute('app', 'fork', 'wf-1', { startStep: 2, applicationVersion: 'v2' }, 'alice');
    expect(r).toMatchObject({ ok: true, newWorkflowId: 'new-wf' });
    expect(t.calls).toEqual(['fork wf-1 2 v2']);
    expect(t.audit.rows.get('a1')).toMatchObject({ newWorkflowId: 'new-wf', params: { startStep: 2, applicationVersion: 'v2' } });
  });

  it('re-checks status, capability and params, auditing each refusal without calling DBOS', async () => {
    const done = setup({ detail: wf('SUCCESS') });
    expect(await done.svc.execute('app', 'resume', 'wf-1', {}, 'x')).toMatchObject({ ok: false, auditId: 'a1' });
    const old = setup({ caps: caps108 });
    expect((await old.svc.execute('app', 'cancel', 'wf-1', {}, 'x')).error).toContain('app schema 108 lacks');
    const bad = setup({ detail: wf('SUCCESS') });
    expect((await bad.svc.execute('app', 'fork', 'wf-1', { startStep: 99 }, 'x')).error).toContain('not valid');
    expect((await bad.svc.execute('app', 'fork', 'wf-1', {}, 'x')).error).toBe('startStep is required for fork');
    for (const t of [done, old, bad]) {
      expect(t.calls).toEqual([]);
      expect([...t.audit.rows.values()].every((r) => r.status === 'error' && r.error?.startsWith('refused: '))).toBe(true);
    }
  });

  it('does not run an action it cannot audit', async () => {
    const t = setup();
    t.audit.failMigrate = true;
    const r = await t.svc.execute('app', 'cancel', 'wf-1', {}, 'x');
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Action not run');
    expect(t.calls).toEqual([]);
  });

  it('unknown app / workflow', async () => {
    const t = setup({ detail: null });
    await expect(t.svc.plan('nope', 'cancel', 'wf-1')).rejects.toBeInstanceOf(UnknownAppError);
    await expect(t.svc.plan('app', 'cancel', 'wf-1')).rejects.toBeInstanceOf(WorkflowNotFoundError);
    expect(await t.svc.execute('app', 'cancel', 'wf-1', {}, 'x')).toMatchObject({ ok: false, error: 'Workflow wf-1 not found in app app' });
  });
});

describe('presentCapabilities / buttonStates', () => {
  /** caps136 minus the columns only `kind` needs. */
  const without = (kind: 'cancel' | 'resume' | 'fork'): Capabilities => {
    const others = new Set(Object.entries(REQUIRED_COLUMNS).flatMap(([k, cols]) => (k === kind ? [] : cols)));
    const drop = REQUIRED_COLUMNS[kind].filter((c) => !others.has(c));
    return { ...caps136, columns: new Set([...caps136.columns].filter((c) => !drop.includes(c))) };
  };
  it('all, none and off', () => {
    expect(presentCapabilities(caps136, 'ts').level).toBe('all');
    expect(presentCapabilities(caps108, 'py').short).toContain("Actions aren't available for this app. It runs an older DBOS Python version");
    expect(presentCapabilities(caps136, 'ts', false).level).toBe('off');
    expect(buttonStates(presentCapabilities(caps136, 'ts', false), 'PENDING').every((b) => b.reason === DISABLED_REASON)).toBe(true);
  });
  it('a partial set names what works instead of reading as unavailable', () => {
    const a = presentCapabilities(without('resume'), 'ts');
    expect(a.level).toBe('partial');
    expect(a.available).toEqual(['cancel', 'fork']);
    expect(a.short).toMatch(/^Only cancel and fork are available/);
    expect(buttonStates(a, 'PENDING').map((b) => b.allowed)).toEqual([true, false, true]);
  });
  it('status rules come from plan.ts', () => {
    const states = buttonStates(presentCapabilities(caps136, 'ts'), 'SUCCESS');
    expect(states.map((b) => [b.kind, b.allowed, b.why])).toEqual([['cancel', false, 'status'], ['resume', false, 'status'], ['fork', true, undefined]]);
  });
});
