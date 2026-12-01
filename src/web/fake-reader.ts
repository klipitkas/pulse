// In-memory SysDbReader for development, screenshots (PULSE_FAKE=1) and web tests.
// Deterministic for a given seed and `now`; when `live` is on, it slowly advances with the
// wall clock (new workflows arrive, running ones finish) so polling has something to show.
import { ALL_REQUIRED_COLUMNS } from '../actions/columns.js';
import { decodeCursor, encodeCursor, fillBuckets, overviewBuckets } from '../sysdb/query-helpers.js';
import { workflowVersionOf } from '../sysdb/version.js';
import {
  isActive,
  isFailed,
  INTERNAL_QUEUE_NAME,
  type EventRow,
  type MessageRow,
  type RawPayload,
  type StepRow,
  type Capabilities,
  type DistinctField,
  type OverviewRange,
  type OverviewStats,
  type Page,
  type QueueStats,
  type Status,
  type SysDbReader,
  type WorkflowDetail,
  type WorkflowFilter,
  type WorkflowRow,
  type WorkflowVersion,
} from '../sysdb/types.js';

export interface FakeReaderOptions {
  seed?: number;
  count?: number;
  /** Reference time; defaults to Date.now() at construction. */
  now?: number;
  /** Advance with the wall clock. Off by default so tests are stable. */
  live?: boolean;
  /** Extra rows, merged in as-is. */
  extra?: WorkflowRow[];
  /** Make every call reject with this error (error-state tests). */
  failWith?: Error;
  /** Pretend to be an old (schema 108) system DB without the columns the actions client needs. */
  oldSchema?: boolean;
}

const NAMES: [string, string | undefined][] = [
  ['processOrder', 'OrderWorkflows'],
  ['chargeCard', 'Payments'],
  ['sendReceiptEmail', 'Notifications'],
  ['syncInventory', 'InventorySync'],
  ['generateMonthlyReport', 'Reports'],
  ['researchAgent', 'AgentWorkflows'],
  ['resizeUploadedImage', undefined],
  ['refundOrder', 'OrderWorkflows'],
  ['nightlyCleanup', undefined],
  ['onboardCustomer', 'Customers'],
];
const QUEUES = ['payments', 'emails', 'reports', 'agents', INTERNAL_QUEUE_NAME];
const VERSIONS = ['5f2c9a1e4b7d0c38', 'a91d3e07c6b25f84', '0c7be42d91a6f3e5'];
const EXECUTORS = ['local', 'worker-7f2a', 'worker-b31c', 'worker-e09d'];

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rnd: () => number, xs: readonly T[]): T {
  return xs[Math.floor(rnd() * xs.length)] as T;
}

function uuid(rnd: () => number): string {
  const hex = Array.from({ length: 32 }, () => Math.floor(rnd() * 16).toString(16)).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export { encodeCursor };

/** The SQL adapter's keyset order: created_at DESC, workflow_uuid DESC. */
function byNewest(a: WorkflowRow, b: WorkflowRow): number {
  return b.createdAt - a.createdAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

export class FakeReader implements SysDbReader {
  readonly #rows: WorkflowRow[] = [];
  readonly #rnd: () => number;
  readonly #live: boolean;
  readonly #failWith: Error | undefined;
  readonly #oldSchema: boolean;
  #clock: number;

  constructor(opts: FakeReaderOptions = {}) {
    this.#rnd = mulberry32(opts.seed ?? 42);
    this.#clock = opts.now ?? Date.now();
    this.#live = opts.live ?? false;
    this.#failWith = opts.failWith;
    this.#oldSchema = opts.oldSchema ?? false;
    const count = opts.count ?? 480;
    for (let i = 0; i < count; i++) {
      // Skew towards recent: most rows in the last day, a tail across the week.
      const age = this.#rnd() < 0.55 ? this.#rnd() ** 1.6 * DAY : this.#rnd() * 7 * DAY;
      this.#rows.push(this.#makeRow(this.#clock - age));
    }
    this.#rows.push(...(opts.extra ?? []));
    this.#rows.sort(byNewest);
    // Parent/child edges: some receipt emails are children of an earlier order.
    for (let i = 0; i < this.#rows.length; i++) {
      const c = this.#rows[i] as WorkflowRow;
      if (c.name !== 'sendReceiptEmail' || this.#rnd() > 0.6) continue;
      const parent = this.#rows.slice(i + 1, i + 8).find((p) => p.name === 'processOrder' && !p.parentId);
      if (parent) c.parentId = parent.id;
    }
  }

  #makeRow(createdAt: number): WorkflowRow {
    const rnd = this.#rnd;
    const age = this.#clock - createdAt;
    const [name, className] = pick(rnd, NAMES);
    const queued = rnd() < 0.45;
    let status: Status;
    const r = rnd();
    if (age < 20 * MIN && r < 0.5) status = pick(rnd, ['PENDING', 'PENDING', 'ENQUEUED', 'ENQUEUED', 'DELAYED', 'SUSPENDED']);
    else if (r < 0.82) status = 'SUCCESS';
    else if (r < 0.9) status = 'ERROR';
    else if (r < 0.92) status = 'MAX_RECOVERY_ATTEMPTS_EXCEEDED';
    else if (r < 0.95) status = 'CANCELLED';
    else if (r < 0.97) status = 'SUSPENDED';
    else status = queued ? 'ENQUEUED' : 'PENDING';
    const queue = queued || status === 'ENQUEUED' || status === 'DELAYED' ? pick(rnd, QUEUES.slice(0, 4)) : rnd() < 0.05 ? QUEUES[4] : undefined;
    const startedAt = status === 'ENQUEUED' || status === 'DELAYED' ? undefined : Math.min(createdAt + Math.floor(rnd() * (queue ? 40_000 : 300)), this.#clock);
    const runtime = name === 'researchAgent' ? 30_000 + rnd() * 25 * MIN : name === 'generateMonthlyReport' ? 5_000 + rnd() * 90_000 : 40 + rnd() * 4_000;
    let completedAt = startedAt !== undefined ? startedAt + Math.floor(runtime) : undefined;
    // Would finish in the future: it is still running.
    if (completedAt !== undefined && completedAt > this.#clock && !isActive(status)) status = 'PENDING';
    if (isActive(status)) completedAt = undefined;
    // 1 = normal first run (0 while still enqueued); > 1 means it was recovered after a crash.
    const recoveryAttempts =
      status === 'MAX_RECOVERY_ATTEMPTS_EXCEEDED' ? 101 : status === 'ENQUEUED' || status === 'DELAYED' ? 0 : rnd() < 0.04 ? 2 + Math.floor(rnd() * 3) : 1;
    const row: WorkflowRow = {
      id: uuid(rnd),
      status,
      name,
      createdAt: Math.floor(createdAt),
      updatedAt: completedAt ?? Math.floor(createdAt),
      recoveryAttempts,
      executor: pick(rnd, EXECUTORS),
      appVersion: age > 3 * DAY ? (VERSIONS[2] as string) : age > DAY ? (VERSIONS[1] as string) : (VERSIONS[0] as string),
    };
    if (className) row.className = className;
    if (queue) row.queue = queue;
    if (startedAt !== undefined) row.startedAt = Math.floor(startedAt);
    if (completedAt !== undefined) row.completedAt = completedAt;
    return row;
  }

  /** Live mode: add ~1 workflow every 4 s and finish running ones. */
  #advance(): void {
    if (!this.#live) return;
    const now = Date.now();
    while (this.#clock + 4_000 <= now) {
      this.#clock += 4_000;
      // New arrivals start active; the loop below finishes them over the next ticks.
      const row = this.#makeRow(this.#clock - this.#rnd() * 3_000);
      const queued = row.queue !== undefined && row.queue !== INTERNAL_QUEUE_NAME;
      row.status = queued && this.#rnd() < 0.5 ? 'ENQUEUED' : 'PENDING';
      row.recoveryAttempts = row.status === 'ENQUEUED' ? 0 : 1;
      delete row.completedAt;
      if (row.status === 'ENQUEUED') delete row.startedAt;
      this.#rows.unshift(row);
      for (const r of this.#rows.slice(0, 40)) {
        if ((r.status === 'PENDING' || r.status === 'ENQUEUED') && this.#rnd() < 0.15) {
          r.startedAt ??= this.#clock - Math.floor(this.#rnd() * 3_000);
          r.status = this.#rnd() < 0.88 ? 'SUCCESS' : 'ERROR';
          r.completedAt = this.#clock;
        }
      }
    }
    this.#rows.sort(byNewest);
  }

  #check(): void {
    if (this.#failWith) throw this.#failWith;
    this.#advance();
  }

  #matches(r: WorkflowRow, f: WorkflowFilter): boolean {
    if (f.status?.length && !f.status.includes(r.status)) return false;
    if (f.name?.length && !f.name.includes(r.name)) return false;
    if (f.queue?.length && !(r.queue && f.queue.includes(r.queue))) return false;
    if (f.appVersion?.length && !(r.appVersion && f.appVersion.includes(r.appVersion))) return false;
    if (f.executor?.length && !(r.executor && f.executor.includes(r.executor))) return false;
    if (f.idPrefix && !r.id.startsWith(f.idPrefix)) return false;
    if (f.createdFrom !== undefined && r.createdAt < f.createdFrom) return false;
    if (f.createdTo !== undefined && r.createdAt >= f.createdTo) return false;
    if (f.parentId !== undefined && r.parentId !== f.parentId) return false;
    return true;
  }

  async capabilities(): Promise<Capabilities> {
    this.#check();
    return {
      schemaVersion: this.#oldSchema ? 108 : 112,
      supported: true,
      hasPayloadTables: true,
      hasLegacyPayloadColumns: false,
      hasCompletedAt: true,
      hasStartedAt: true,
      hasStepTimings: true,
      hasApplicationName: true,
      hasQueuesTable: true,
      hasEventsHistory: true,
      hasStreams: true,
      hasSerializationColumn: true,
      hasParentWorkflowId: true,
      hasForkedFrom: true,
      isSharded: false,
      // The fake system DB has every column the pinned actions client needs.
      columns: new Set(this.#oldSchema ? [] : ALL_REQUIRED_COLUMNS),
    };
  }

  async statusCounts(f: WorkflowFilter): Promise<Record<string, number>> {
    this.#check();
    const out: Record<string, number> = {};
    for (const r of this.#rows) if (this.#matches(r, f)) out[r.status] = (out[r.status] ?? 0) + 1;
    return out;
  }

  async listWorkflows(f: WorkflowFilter, cursor?: string, limit = 50): Promise<Page<WorkflowRow>> {
    this.#check();
    let rows = this.#rows.filter((r) => this.#matches(r, f));
    // Like the SQL adapter, an unreadable cursor serves the first page.
    const key = decodeCursor(cursor);
    if (key) rows = rows.filter((r) => r.createdAt < key.createdAt || (r.createdAt === key.createdAt && r.id < key.id));
    const page = rows.slice(0, limit).map((r) => ({ ...r }));
    const last = page.at(-1);
    return rows.length > limit && last ? { rows: page, next: encodeCursor(last) } : { rows: page };
  }

  async getWorkflow(id: string): Promise<WorkflowDetail | null> {
    this.#check();
    const r = this.#rows.find((x) => x.id === id);
    if (!r) return null;
    return { ...r, ...fakePayloads(r) };
  }

  async listSteps(id: string): Promise<StepRow[]> {
    this.#check();
    const r = this.#rows.find((x) => x.id === id);
    if (!r) return [];
    const children = this.#rows.filter((c) => c.parentId === id);
    return fakeSteps(r, children, this.#clock);
  }

  async getStep(id: string, functionId: number): Promise<StepRow | null> {
    return (await this.listSteps(id)).find((s) => s.functionId === functionId) ?? null;
  }

  async workflowVersion(id: string): Promise<WorkflowVersion | null> {
    const wf = await this.getWorkflow(id);
    if (!wf) return null;
    const [steps, children, events, messages] = await Promise.all([this.listSteps(id), this.listChildren(id), this.listEvents(id), this.listMessages(id)]);
    return workflowVersionOf(wf, steps, children, events, messages);
  }

  async listChildren(id: string): Promise<WorkflowRow[]> {
    this.#check();
    return this.#rows.filter((r) => r.parentId === id);
  }

  async listEvents(id: string): Promise<EventRow[]> {
    this.#check();
    const r = this.#rows.find((x) => x.id === id);
    if (!r || (r.name !== 'researchAgent' && r.name !== 'processOrder')) return [];
    return r.name === 'researchAgent'
      ? [{ key: 'progress', value: pj({ pct: r.status === 'SUCCESS' ? 100 : 60, phase: 'summarise' }), history: [{ functionId: 2, value: pj({ pct: 20 }) }, { functionId: 5, value: pj({ pct: 60 }) }] }]
      : [{ key: 'payment_status', value: pj(r.status === 'ERROR' ? 'declined' : 'captured') }];
  }

  async listMessages(id: string): Promise<MessageRow[]> {
    this.#check();
    const r = this.#rows.find((x) => x.id === id);
    if (!r || r.status !== 'SUSPENDED') return [];
    return [{ topic: 'approval', message: { text: JSON.stringify({ approved: false, by: 'ops@example.com' }), serialization: 'portable_json' }, createdAt: r.createdAt + 5_000, consumed: false }];
  }

  /** Dev/test stand-in for DBOSClient: apply an action to the in-memory rows. */
  applyAction(kind: 'cancel' | 'resume' | 'fork', id: string, params: { startStep?: number; cancelChildren?: boolean; applicationVersion?: string }): string | undefined {
    const r = this.#rows.find((x) => x.id === id);
    if (!r) throw new Error(`Workflow ${id} not found`);
    const now = Math.max(Date.now(), this.#clock);
    this.#bumps++;
    if (kind === 'cancel') {
      const cancel = (w: WorkflowRow) => {
        if (['SUCCESS', 'ERROR', 'CANCELLED'].includes(w.status)) return;
        w.status = 'CANCELLED';
        w.completedAt = now;
      };
      cancel(r);
      if (params.cancelChildren) this.#rows.filter((c) => c.parentId === id).forEach(cancel);
      return undefined;
    }
    if (kind === 'resume') {
      r.status = 'ENQUEUED';
      r.queue = INTERNAL_QUEUE_NAME;
      delete r.completedAt;
      return undefined;
    }
    const copy: WorkflowRow = { ...r, id: uuid(this.#rnd), status: 'ENQUEUED', createdAt: now, updatedAt: now, recoveryAttempts: 0, forkedFrom: r.id, queue: INTERNAL_QUEUE_NAME };
    delete copy.completedAt;
    delete copy.startedAt;
    delete copy.parentId;
    if (params.applicationVersion) copy.appVersion = params.applicationVersion;
    this.#rows.unshift(copy);
    return copy.id;
  }

  async queues(): Promise<QueueStats[]> {
    this.#check();
    const limits: Record<string, QueueStats['limits']> = {
      payments: { concurrency: 4, partitioned: false },
      emails: { workerConcurrency: 10, rateLimit: { max: 100, periodSec: 60 }, partitioned: false },
      reports: { concurrency: 1, partitioned: false },
      agents: { concurrency: 8, workerConcurrency: 2, partitioned: true },
    };
    return QUEUES.map((name) => {
      const rows = this.#rows.filter((r) => r.queue === name);
      const n = (s: string) => rows.filter((r) => r.status === s).length;
      const enq = rows.filter((r) => r.status === 'ENQUEUED');
      const del = rows.filter((r) => r.status === 'DELAYED');
      const q: QueueStats = { name, enqueued: n('ENQUEUED'), delayed: n('DELAYED'), pending: n('PENDING'), suspended: n('SUSPENDED') };
      if (enq.length) q.oldestEnqueuedAt = Math.min(...enq.map((r) => r.createdAt));
      if (del.length) q.oldestDelayedUntil = Math.min(...del.map((r) => r.createdAt + 5 * MIN));
      if (limits[name]) q.limits = limits[name];
      return q;
    });
  }

  async overview(range: OverviewRange, opts?: { comparePrevious?: boolean }): Promise<OverviewStats> {
    this.#check();
    const now = Math.max(Date.now(), this.#clock);
    // Same bucket layout as the SQL adapter.
    const { sizeMs, starts, from, to } = overviewBuckets(range, now);
    const span = to - from;
    const window = (shift: number) => {
      const rows = this.#rows.filter((r) => r.createdAt >= from - shift && r.createdAt < to - shift);
      const { buckets, byStatus } = fillBuckets(
        starts.map((t) => t - shift),
        sizeMs,
        rows.map((r) => ({ t: Math.floor(r.createdAt / sizeMs) * sizeMs, status: r.status, n: 1 })),
      );
      const terminal = rows.filter((r) => r.completedAt !== undefined);
      const durs = terminal.map((r) => (r.completedAt as number) - (r.startedAt ?? r.createdAt));
      return { rows, buckets, byStatus, terminal, overall: percentiles(durs) };
    };
    const cur = window(0);
    const failed = (rs: WorkflowRow[]) => rs.filter((r) => isFailed(r.status)).length;
    const names = [...new Set(cur.terminal.map((r) => r.name))];
    const durations = names
      .map((name) => {
        const rs = cur.terminal.filter((r) => r.name === name);
        const p = percentiles(rs.map((r) => (r.completedAt as number) - (r.startedAt ?? r.createdAt)));
        return { name, count: rs.length, failed: failed(rs), p50: p.p50 ?? 0, p95: p.p95 ?? 0 };
      })
      .sort((a, b) => b.count - a.count);
    const stats: OverviewStats = {
      range,
      buckets: cur.buckets,
      failureRate: cur.terminal.length ? failed(cur.terminal) / cur.terminal.length : null,
      durations,
      overall: cur.overall,
      runningNow: this.#rows.filter((r) => r.status === 'PENDING').length,
    };
    if (opts?.comparePrevious) {
      const prev = window(span);
      stats.previous = { total: prev.rows.length, byStatus: prev.byStatus, buckets: prev.buckets, overall: prev.overall };
    }
    return stats;
  }

  async distinctValues(field: DistinctField): Promise<string[]> {
    this.#check();
    const set = new Set<string>();
    for (const r of this.#rows) {
      const v = field === 'name' ? r.name : field === 'queue' ? r.queue : field === 'appVersion' ? r.appVersion : r.executor;
      if (v) set.add(v);
    }
    return [...set].sort();
  }

  /** Changes whenever the data does (every 4 s in live mode, or on bump()). */
  async changeToken(): Promise<string> {
    this.#check();
    this.tokenCalls++;
    return `${this.#clock}:${this.#rows.length}:${this.#bumps}`;
  }

  /** Tests: force the change token to move. */
  bump(): void {
    this.#bumps++;
  }

  tokenCalls = 0;
  #bumps = 0;

  async close(): Promise<void> {}
}

// ---------------------------------------------------------------- synthetic payloads and steps

const pj = (v: unknown): RawPayload => ({ text: JSON.stringify(v), serialization: 'portable_json' });
const NONE: RawPayload = { text: null, serialization: null };

const LLM_TEXT = [
  '## Findings',
  '',
  'The three vendors differ mainly in how they price overage. Vendor A bills per 1,000 requests with a',
  'monthly floor; Vendor B uses committed-use tiers with a 20% discount above 10M requests; Vendor C is',
  'flat-rate but throttles above the plan limit instead of billing for it.',
  '',
  'For our traffic profile (spiky, 4-6M requests/month, 3x peaks around launches) Vendor B is cheapest on',
  'average but worst in a launch month; Vendor C is predictable but the throttling would have cost us two',
  'incidents last quarter. Recommendation: Vendor A with a negotiated floor, revisit in six months.',
  '',
  '### Sources',
  '- Pricing pages captured 2026-11-30',
  '- Internal traffic export (Grafana, last 90 days)',
].join('\n');

function fakePayloads(r: WorkflowRow): Pick<WorkflowDetail, 'inputs' | 'output' | 'error'> {
  const terminalOk = r.status === 'SUCCESS';
  const failed = r.status === 'ERROR' || r.status === 'MAX_RECOVERY_ATTEMPTS_EXCEEDED';
  if (r.name === 'nightlyCleanup') {
    // A Python app's default serializer: base64(pickle). Detected, never unpickled.
    const pickle = Buffer.from([0x80, 0x04, 0x95, 0x1a, ...Buffer.from('builtins dict cleanup ok 42 rows')]).toString('base64');
    return { inputs: { text: pickle, serialization: 'py_pickle' }, output: terminalOk ? { text: pickle, serialization: 'py_pickle' } : NONE, error: NONE };
  }
  const inputs =
    r.name === 'researchAgent'
      ? pj([{ question: 'Which API gateway vendor should we pick for 2027?', depth: 'thorough', maxSources: 12 }])
      : pj([{ orderId: `ord_${r.id.slice(0, 6)}`, customer: { id: 'cus_8812', tier: 'gold' }, items: [{ sku: 'TSHIRT-M', qty: 2, price: 1900 }, { sku: 'MUG', qty: 1, price: 1200 }], currency: 'EUR' }]);
  const output = terminalOk ? (r.name === 'researchAgent' ? pj(LLM_TEXT) : pj({ ok: true, chargeId: `ch_${r.id.slice(-8)}`, total: 5000 })) : NONE;
  const error = failed ? pj({ name: 'PaymentDeclinedError', message: 'Card was declined (insufficient_funds)', code: 'card_declined', data: { attempt: r.recoveryAttempts } }) : NONE;
  return { inputs, output, error };
}

function fakeSteps(r: WorkflowRow, children: WorkflowRow[], now: number): StepRow[] {
  const start = r.startedAt ?? r.createdAt;
  const end = r.completedAt ?? now;
  const names =
    r.name === 'researchAgent'
      ? ['plan', 'searchWeb', 'searchWeb', 'fetchPage', 'fetchPage', 'llm.summarise', 'llm.critique', 'llm.final']
      : r.name === 'processOrder'
        ? ['validateOrder', 'reserveInventory', 'chargeCard', 'DBOS.startWorkflow', 'DBOS.getResult', 'markPaid']
        : ['load', 'process', 'save'];
  const pending = r.status === 'PENDING' || r.status === 'SUSPENDED';
  const failed = r.status === 'ERROR' || r.status === 'MAX_RECOVERY_ATTEMPTS_EXCEEDED';
  const count = r.status === 'ENQUEUED' || r.status === 'DELAYED' ? 0 : pending ? Math.ceil(names.length / 2) : failed ? Math.min(3, names.length) : names.length;
  const span = Math.max(end - start, 1);
  const child = children[0];
  const steps: StepRow[] = [];
  for (let i = 0; i < count; i++) {
    const a = start + (span * i) / Math.max(names.length, 1);
    const b = start + (span * (i + 0.85)) / Math.max(names.length, 1);
    const name = names[i] as string;
    const isLast = i === count - 1;
    const step: StepRow = {
      functionId: i,
      name,
      output: failed && isLast ? NONE : name.startsWith('llm.') && i === names.length - 1 ? pj(LLM_TEXT) : pj({ step: name, ok: true }),
      error: failed && isLast ? pj({ name: 'PaymentDeclinedError', message: 'Card was declined (insufficient_funds)' }) : NONE,
      startedAt: Math.floor(a),
      completedAt: Math.floor(b),
    };
    if (child && (name === 'DBOS.startWorkflow' || name === 'DBOS.getResult')) step.childWorkflowId = child.id;
    steps.push(step);
  }
  return steps;
}

function percentiles(values: number[]): { p50: number | null; p95: number | null; count: number } {
  if (values.length === 0) return { p50: null, p95: null, count: 0 };
  const v = [...values].sort((a, b) => a - b);
  const at = (q: number) => v[Math.min(v.length - 1, Math.floor(q * (v.length - 1)))] as number;
  return { p50: at(0.5), p95: at(0.95), count: v.length };
}
