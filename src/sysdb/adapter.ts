// SysDbReader over a DBOS system database.
// Reads only. The SQL lives in queries.ts and capabilities.ts; this file owns the pool,
// the capability cache, and mapping rows to the camelCase contract in types.ts.

import postgres, { type Sql } from 'postgres';
import type { AppConfig } from '../config.js';
import { assertSupported, introspectCapabilities, readSchemaVersion } from './capabilities.js';
import {
  clampLimit,
  compact,
  decodeCursor,
  encodeCursor,
  fillBuckets,
  optText,
  overviewBuckets,
  toNumber,
} from './query-helpers.js';
import {
  changeCountersQuery,
  changeFallbackQuery,
  distinctValuesQuery,
  getStepQuery,
  getWorkflowQuery,
  listChildrenQuery,
  listEventHistoryQuery,
  listEventsQuery,
  listMessagesQuery,
  listStepsQuery,
  listWorkflowsQuery,
  overviewBucketsQuery,
  overviewDurationsQuery,
  overviewOverallQuery,
  queueCountsQuery,
  queueLimitsQuery,
  runningNowQuery,
  statusCountsQuery,
  workflowVersionQuery,
  type QueryCtx,
} from './queries.js';
import {
  FAILED_STATUSES,
  TERMINAL_STATUSES,
  type Capabilities,
  type EventRow,
  type MessageRow,
  type OverviewPercentiles,
  type OverviewStats,
  type QueueStats,
  type RawPayload,
  type StepRow,
  type SysDbReader,
  type WorkflowDetail,
  type WorkflowRow,
  type WorkflowVersion,
} from './types.js';

export interface SysDbReaderOptions {
  /** statement_timeout for every query on the pool, ms. */
  queryTimeoutMs: number;
  /** Pool size; small by design (default 4). */
  maxConnections?: number;
  /** How long overview() results are reused, ms (ARCHITECTURE §2: 30 s per app/range). 0 disables. */
  overviewCacheMs?: number;
}

/** changeToken() runs on its own 1-connection pool with this statement_timeout. */
export const CHANGE_TOKEN_TIMEOUT_MS = 1000;

/** Re-check dbos_migrations.version at most this often. */
export const VERSION_CHECK_MS = 60_000;
/** Re-introspect columns at least this often even if the version is unchanged. */
export const CAPABILITIES_TTL_MS = 10 * 60_000;

/**
 * A lazily connecting pool where every session is read-only and time-limited. The settings are sent
 * as startup parameters on each connection, so they hold for every statement, including ones the
 * caller didn't write (exported so tests can check that writes are refused).
 */
export function createReadOnlyPool(url: string, opts: { queryTimeoutMs: number; maxConnections?: number }): Sql {
  return postgres(url, {
    max: opts.maxConnections ?? 4,
    idle_timeout: 60,
    connect_timeout: 10,
    onnotice: false,
    connection: {
      application_name: 'pulse',
      statement_timeout: opts.queryTimeoutMs,
      default_transaction_read_only: true,
    },
  });
}

type DbRow = Record<string, unknown>;

const payload = (text: unknown, serialization: unknown): RawPayload => ({
  text: typeof text === 'string' ? text : null,
  serialization: typeof serialization === 'string' ? serialization : null,
});

export function mapWorkflowRow(r: DbRow): WorkflowRow {
  return compact<WorkflowRow>({
    id: String(r.workflow_uuid),
    status: String(r.status ?? ''),
    name: String(r.name ?? ''),
    className: optText(r.class_name),
    configName: optText(r.config_name),
    queue: optText(r.queue_name),
    executor: optText(r.executor_id),
    appVersion: optText(r.application_version),
    applicationName: optText(r.application_name),
    createdAt: toNumber(r.created_at) ?? 0,
    updatedAt: toNumber(r.updated_at),
    startedAt: toNumber(r.started_at_epoch_ms),
    completedAt: toNumber(r.completed_at),
    recoveryAttempts: toNumber(r.recovery_attempts) ?? 0,
    parentId: optText(r.parent_workflow_id),
    forkedFrom: optText(r.forked_from),
    delayUntil: toNumber(r.delay_until_epoch_ms),
  });
}

export function mapWorkflowDetail(r: DbRow): WorkflowDetail {
  return compact<WorkflowDetail>({
    ...mapWorkflowRow(r),
    inputs: payload(r.inputs, r.serialization),
    output: payload(r.output, r.serialization),
    error: payload(r.error, r.serialization),
    timeoutMs: toNumber(r.workflow_timeout_ms),
    deadlineAt: toNumber(r.workflow_deadline_epoch_ms),
    priority: toNumber(r.priority),
    dedupId: optText(r.deduplication_id),
    suspendKey: optText(r.suspend_key),
    authenticatedUser: optText(r.authenticated_user),
    attributes: r.attributes ?? undefined,
  });
}

export function mapStepRow(r: DbRow): StepRow {
  return compact<StepRow>({
    functionId: toNumber(r.function_id) ?? 0,
    name: String(r.function_name ?? ''),
    output: payload(r.output, r.serialization),
    error: payload(r.error, r.serialization),
    childWorkflowId: optText(r.child_workflow_id),
    startedAt: toNumber(r.started_at_epoch_ms),
    completedAt: toNumber(r.completed_at_epoch_ms),
  });
}

/**
 * At most `max` concurrent calls; the rest wait in order. A finishing call hands its slot straight to
 * the next waiter, so the limit holds however callers interleave.
 */
export function semaphore(max: number): <T>(fn: () => Promise<T>) => Promise<T> {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async (fn) => {
    if (active < max) active++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active--;
    }
  };
}

const jsonList = <T>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : []);

export function mapWorkflowVersion(r: DbRow): WorkflowVersion {
  const md5 = (v: unknown) => (typeof v === 'string' ? v : null);
  return compact<WorkflowVersion>({
    status: String(r.status ?? ''),
    updatedAt: toNumber(r.updated_at),
    startedAt: toNumber(r.started_at_epoch_ms),
    completedAt: toNumber(r.completed_at),
    recoveryAttempts: toNumber(r.recovery_attempts) ?? 0,
    queue: optText(r.queue_name),
    executor: optText(r.executor_id),
    delayUntil: toNumber(r.delay_until_epoch_ms),
    suspendKey: optText(r.suspend_key),
    deadlineAt: toNumber(r.workflow_deadline_epoch_ms),
    priority: toNumber(r.priority),
    inputs: md5(r.inputs),
    output: md5(r.output),
    error: md5(r.error),
    steps: jsonList(r.steps),
    children: jsonList(r.children),
    events: jsonList(r.events),
    messages: jsonList(r.messages),
  });
}

export function createSysDbReader(app: AppConfig, opts: SysDbReaderOptions): SysDbReader {
  const sql = createReadOnlyPool(app.databaseUrl, opts);
  // The once-a-second live check gets its own connection and timeout, so it never queues behind (or
  // starves) page queries, and needs no transaction to scope a set_config.
  const tokenSql = createReadOnlyPool(app.databaseUrl, { queryTimeoutMs: CHANGE_TOKEN_TIMEOUT_MS, maxConnections: 1 });
  const schema = app.schema;
  const overviewCacheMs = opts.overviewCacheMs ?? 30_000;
  // Scans that grow with the table (status counts, overview aggregates, distinct values, ID-prefix
  // search) get at most half the pool, so the cheap index reads behind a page or a live refresh (the
  // first page of the list, detail reads) never queue behind them.
  const heavy = semaphore(Math.max(1, Math.floor((opts.maxConnections ?? 4) / 2)));

  // ---- capability cache ----
  let cached: { caps: Capabilities; introspectedAt: number; checkedAt: number } | undefined;
  let inflight: Promise<Capabilities> | undefined;

  async function introspect(): Promise<Capabilities> {
    const caps = await introspectCapabilities(sql, schema);
    const now = Date.now();
    cached = { caps, introspectedAt: now, checkedAt: now };
    return caps;
  }

  async function revalidate(current: NonNullable<typeof cached>): Promise<Capabilities> {
    const version = current.caps.columns.has('dbos_migrations.version') ? await readSchemaVersion(sql, schema) : null;
    if (version !== current.caps.schemaVersion) return introspect();
    current.checkedAt = Date.now();
    return current.caps;
  }

  function capabilities(): Promise<Capabilities> {
    const now = Date.now();
    const fresh = cached && now - cached.introspectedAt < CAPABILITIES_TTL_MS ? cached : undefined;
    if (fresh && now - fresh.checkedAt < VERSION_CHECK_MS) return Promise.resolve(fresh.caps);
    // One refresh at a time; concurrent callers share it.
    inflight ??= (fresh ? revalidate(fresh) : introspect()).finally(() => {
      inflight = undefined;
    });
    if (!fresh) return inflight;
    // Stale-while-revalidate: only the version check is due, so serve the cached columns now and
    // let the check (and a re-introspect after a migration) finish in the background.
    inflight.catch(() => {});
    return Promise.resolve(fresh.caps);
  }

  /** Capabilities for a data query: throws UnsupportedSchemaError for schemas Pulse can't read. */
  async function ctx(): Promise<QueryCtx> {
    const caps = await capabilities();
    assertSupported(caps, schema);
    return { sql, schema, caps, applicationName: app.applicationName };
  }

  // Single-flight: concurrent callers share one in-flight check, so it never holds more than one connection.
  let tokenInflight: Promise<string> | undefined;
  async function computeChangeToken(): Promise<string> {
    const c = await ctx();
    const counters = await changeCountersQuery({ sql: tokenSql, schema });
    // No rows (no visible stats) or all zero (track_counts off): use the fallback.
    if (counters.some((r) => toNumber(r.n))) {
      return `s:${counters.map((r) => `${String(r.relname)}=${String(r.n)}`).join(',')}`;
    }
    const [r] = await changeFallbackQuery({ ...c, sql: tokenSql });
    return `f:${String(r?.max_created ?? '')}:${String(r?.active ?? '')}`;
  }

  async function computeOverview(range: OverviewStats['range'], comparePrevious: boolean): Promise<OverviewStats> {
    const c = await ctx();
    const { sizeMs, starts, from, to } = overviewBuckets(range, Date.now());
    const span = to - from;
    // With comparePrevious, the bucket and overall statements cover [from - span, to) in one scan each.
    const qFrom = comparePrevious ? from - span : from;
    const [bucketRows, durationRows, overallRows, runningRows] = await Promise.all([
      heavy(() => overviewBucketsQuery(c, qFrom, to, sizeMs)),
      heavy(() => overviewDurationsQuery(c, from, to)),
      heavy(() => overviewOverallQuery(c, qFrom, from, to)),
      runningNowQuery(c),
    ]);

    const rows = bucketRows.map((r) => ({ t: toNumber(r.t) ?? 0, status: String(r.status), n: toNumber(r.n) ?? 0 }));
    const cur = fillBuckets(starts, sizeMs, rows);
    const sumOf = (byStatus: Record<string, number>, statuses: readonly string[]) =>
      statuses.reduce((a, s) => a + (byStatus[s] ?? 0), 0);
    const terminal = sumOf(cur.byStatus, TERMINAL_STATUSES);
    const percentiles = (isCur: boolean): OverviewPercentiles => {
      const r = overallRows.find((x) => x.cur === isCur);
      return { p50: toNumber(r?.p50) ?? null, p95: toNumber(r?.p95) ?? null, count: toNumber(r?.n) ?? 0 };
    };

    const stats: OverviewStats = {
      range,
      buckets: cur.buckets,
      failureRate: terminal > 0 ? sumOf(cur.byStatus, FAILED_STATUSES) / terminal : null,
      durations: durationRows.map((r) => ({
        name: String(r.name ?? ''),
        count: toNumber(r.n) ?? 0,
        failed: toNumber(r.failed) ?? 0,
        p50: toNumber(r.p50) ?? 0,
        p95: toNumber(r.p95) ?? 0,
      })),
      overall: percentiles(true),
      runningNow: toNumber(runningRows[0]?.n) ?? 0,
    };
    if (comparePrevious) {
      const prev = fillBuckets(
        starts.map((t) => t - span),
        sizeMs,
        rows,
      );
      stats.previous = { total: prev.total, byStatus: prev.byStatus, buckets: prev.buckets, overall: percentiles(false) };
    }
    return stats;
  }

  /** Keyed by `${range}:${comparePrevious}`. Holds the promise, so concurrent requests share one computation. */
  const overviewCache = new Map<string, { at: number; stats: Promise<OverviewStats> }>();

  return {
    capabilities,

    async statusCounts(f) {
      const c = await ctx();
      const rows = await heavy(() => statusCountsQuery(c, f));
      const out: Record<string, number> = {};
      for (const r of rows) out[String(r.status)] = toNumber(r.n) ?? 0;
      return out;
    },

    async listWorkflows(f, cursor, limit) {
      const n = clampLimit(limit);
      const c = await ctx();
      const query = () => listWorkflowsQuery(c, f, decodeCursor(cursor), n);
      // An ID prefix can't use the primary key (no text_pattern_ops), so it scans: a heavy read.
      const rows = await (f.idPrefix ? heavy(query) : query());
      const page = rows.slice(0, n).map(mapWorkflowRow);
      const last = page.at(-1);
      return rows.length > n && last ? { rows: page, next: encodeCursor({ createdAt: last.createdAt, id: last.id }) } : { rows: page };
    },

    async getWorkflow(id) {
      const rows = await getWorkflowQuery(await ctx(), id);
      return rows[0] ? mapWorkflowDetail(rows[0]) : null;
    },

    async listSteps(id, opts) {
      return (await listStepsQuery(await ctx(), id, opts?.payloads ?? true)).map(mapStepRow);
    },

    async getStep(id, functionId) {
      const rows = await getStepQuery(await ctx(), id, functionId);
      return rows[0] ? mapStepRow(rows[0]) : null;
    },

    async workflowVersion(id) {
      const rows = await workflowVersionQuery(await ctx(), id);
      return rows[0] ? mapWorkflowVersion(rows[0]) : null;
    },

    async listChildren(id) {
      return (await listChildrenQuery(await ctx(), id)).map(mapWorkflowRow);
    },

    async listEvents(id) {
      const c = await ctx();
      const historyQuery = listEventHistoryQuery(c, id);
      const [events, history] = await Promise.all([listEventsQuery(c, id), historyQuery ?? Promise.resolve(undefined)]);
      const byKey = new Map<string, { functionId: number; value: RawPayload }[]>();
      for (const h of history ?? []) {
        const key = String(h.key);
        const list = byKey.get(key) ?? [];
        list.push({ functionId: toNumber(h.function_id) ?? 0, value: payload(h.value, h.serialization) });
        byKey.set(key, list);
      }
      return events.map((e): EventRow => {
        const key = String(e.key);
        return compact<EventRow>({ key, value: payload(e.value, e.serialization), history: history ? (byKey.get(key) ?? []) : undefined });
      });
    },

    async listMessages(id) {
      const rows = await listMessagesQuery(await ctx(), id);
      return rows.map((r) =>
        compact<MessageRow>({
          // Kept as stored: the SDKs write '__null__topic__' for "no topic" (ts migrations send_message).
          topic: String(r.topic ?? ''),
          message: payload(r.message, r.serialization),
          createdAt: toNumber(r.created_at_epoch_ms) ?? 0,
          consumed: typeof r.consumed === 'boolean' ? r.consumed : undefined,
          consumedByStep: toNumber(r.consumed_by_function_id),
        }),
      );
    },

    async queues() {
      const c = await ctx();
      const limitsQuery = queueLimitsQuery(c);
      const [counts, limits] = await Promise.all([queueCountsQuery(c), limitsQuery ?? Promise.resolve([])]);
      const byName = new Map<string, QueueStats>();
      for (const r of counts) {
        const name = String(r.name);
        byName.set(
          name,
          compact<QueueStats>({
            name,
            enqueued: toNumber(r.enqueued) ?? 0,
            pending: toNumber(r.pending) ?? 0,
            delayed: toNumber(r.delayed) ?? 0,
            suspended: toNumber(r.suspended) ?? 0,
            oldestEnqueuedAt: toNumber(r.oldest_enqueued_at),
            oldestDelayedUntil: toNumber(r.oldest_delayed_until),
          }),
        );
      }
      // Registered queues with nothing in flight are listed too, with zero counts.
      for (const r of limits) {
        const name = String(r.name);
        const stats = byName.get(name) ?? { name, enqueued: 0, pending: 0, delayed: 0, suspended: 0 };
        const max = toNumber(r.rate_limit_max);
        const periodSec = toNumber(r.rate_limit_period_sec);
        stats.limits = compact({
          concurrency: toNumber(r.concurrency),
          workerConcurrency: toNumber(r.worker_concurrency),
          rateLimit: max !== undefined && periodSec !== undefined ? { max, periodSec } : undefined,
          partitioned: r.partition_queue === true,
        });
        byName.set(name, stats);
      }
      return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
    },

    overview(range, opts = {}) {
      const comparePrevious = opts.comparePrevious === true;
      const cacheKey = `${range}:${comparePrevious}`;
      const hit = overviewCache.get(cacheKey);
      if (hit && Date.now() - hit.at < overviewCacheMs) return hit.stats;
      const stats = computeOverview(range, comparePrevious);
      if (overviewCacheMs > 0) {
        const entry = { at: Date.now(), stats };
        overviewCache.set(cacheKey, entry);
        // A failure isn't cached.
        stats.catch(() => {
          if (overviewCache.get(cacheKey) === entry) overviewCache.delete(cacheKey);
        });
      }
      return stats;
    },

    async distinctValues(field) {
      const c = await ctx();
      const q = distinctValuesQuery(c, field, Date.now());
      if (!q) return [];
      return (await heavy(() => q)).map((r) => String(r.v));
    },

    changeToken() {
      tokenInflight ??= computeChangeToken().finally(() => {
        tokenInflight = undefined;
      });
      return tokenInflight;
    },

    async close() {
      await Promise.all([sql.end({ timeout: 5 }), tokenSql.end({ timeout: 5 })]);
    },
  };
}
