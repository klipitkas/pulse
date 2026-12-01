// SQL builders for the DBOS system tables. Together with capabilities.ts this is the only place
// that knows DBOS table/column names. Every statement is a postgres.js
// tagged template: values are bind parameters, identifiers go through sql()/sql.identifier(), and
// optional columns are chosen from the capability set, never from version numbers.
//
// The builders only build; adapter.ts runs them and maps rows. Unit tests inspect `.text`.
//
// Table/column provenance (all verified to exist at schema ≥ 100 in TS v4.27 and Py 2.31.1, unless
// marked otherwise): ts:src/sysdb_migrations/internal/migrations.ts and py:dbos/_migration.py.

import type { Fragment, ISql, PendingQuery, Row } from 'postgres';
import { FAILED_STATUSES, TERMINAL_STATUSES, type Capabilities, type DistinctField, type WorkflowFilter } from './types.js';
import { escapeLike, type CursorKey } from './query-helpers.js';

export interface QueryCtx {
  sql: ISql;
  schema: string;
  caps: Capabilities;
  /** Scope to (application_name = X OR application_name IS NULL), as the SDK's observability queries do. */
  applicationName?: string | undefined;
}

/** Caps on result sizes for the per-workflow reads, which the interface returns unpaged. */
export const MAX_STEPS = 5000;
export const MAX_CHILDREN = 1000;
export const MAX_EVENTS = 1000;
export const MAX_EVENT_HISTORY = 5000;
export const MAX_MESSAGES = 1000;
export const MAX_QUEUES = 1000;
export const MAX_DISTINCT = 200;
export const MAX_DURATION_NAMES = 20;
/** distinctValues looks at this window of created_at only (see distinctValuesQuery). */
export const DISTINCT_WINDOW_MS = 7 * 24 * 3_600_000;

type Q = PendingQuery<Row[]>;

const has = (ctx: QueryCtx, table: string, column: string) => ctx.caps.columns.has(`${table}.${column}`);
const table = (ctx: QueryCtx, name: string) => ctx.sql.identifier(ctx.schema, name);

/** `alias.column` when the column exists, else NULL (so the row keeps its shape). */
function opt(ctx: QueryCtx, alias: string, tableName: string, column: string): Fragment {
  const { sql } = ctx;
  return has(ctx, tableName, column) ? sql`${sql(alias)}.${sql(column)}` : sql`NULL`;
}

function andAll(ctx: QueryCtx, conds: (Fragment | false | null | undefined)[]): Fragment {
  const { sql } = ctx;
  const kept = conds.filter((c): c is Fragment => !!c);
  return kept.length ? sql`WHERE ${sql`AND`.join(kept)}` : sql``;
}

/**
 * The SDK's app scoping (ts:src/system_database.ts appNameFilter/observabilityFilter): rows owned by the
 * app plus unclaimed rows. Only when configured and the table has application_name (migrations 100-104).
 */
function appScope(ctx: QueryCtx, alias: string, tableName: string): Fragment | false {
  const { sql } = ctx;
  if (!ctx.applicationName || !has(ctx, tableName, 'application_name')) return false;
  const col = sql`${sql(alias)}.application_name`;
  return sql`(${col} = ${ctx.applicationName} OR ${col} IS NULL)`;
}

/** List-view columns of workflow_status (alias ws). No payload columns. */
export function workflowRowColumns(ctx: QueryCtx): Fragment {
  const { sql } = ctx;
  const o = (c: string) => opt(ctx, 'ws', 'workflow_status', c);
  return sql`
    ws.workflow_uuid, ws.status, ws.name,
    ${o('class_name')} AS class_name, ${o('config_name')} AS config_name,
    ${o('queue_name')} AS queue_name, ${o('executor_id')} AS executor_id,
    ${o('application_version')} AS application_version, ${o('application_name')} AS application_name,
    ws.created_at, ws.updated_at,
    ${o('started_at_epoch_ms')} AS started_at_epoch_ms, ${o('completed_at')} AS completed_at,
    ${o('recovery_attempts')} AS recovery_attempts,
    ${o('parent_workflow_id')} AS parent_workflow_id, ${o('forked_from')} AS forked_from,
    ${o('delay_until_epoch_ms')} AS delay_until_epoch_ms`;
}

/** WHERE conditions for a WorkflowFilter on workflow_status ws. Empty arrays mean "no filter". */
export function filterConditions(ctx: QueryCtx, f: WorkflowFilter, opts: { omitStatus?: boolean } = {}): Fragment[] {
  const { sql } = ctx;
  const conds: (Fragment | false)[] = [appScope(ctx, 'ws', 'workflow_status')];
  const anyOf = (column: string, values: readonly string[] | undefined) => {
    if (!values?.length) return;
    conds.push(has(ctx, 'workflow_status', column) ? sql`ws.${sql(column)} = ANY(${values}::text[])` : sql`FALSE`);
  };
  if (!opts.omitStatus) anyOf('status', f.status);
  anyOf('name', f.name);
  anyOf('queue_name', f.queue);
  anyOf('application_version', f.appVersion);
  anyOf('executor_id', f.executor);
  // Prefix match on the PK. `\` is the escape character and is escaped itself.
  if (f.idPrefix) conds.push(sql`ws.workflow_uuid LIKE ${`${escapeLike(f.idPrefix)}%`} ESCAPE '\\'`);
  if (f.createdFrom !== undefined) conds.push(sql`ws.created_at >= ${f.createdFrom}`);
  if (f.createdTo !== undefined) conds.push(sql`ws.created_at < ${f.createdTo}`);
  if (f.parentId !== undefined) {
    // Without parent_workflow_id no row can have a parent.
    conds.push(ctx.caps.hasParentWorkflowId ? sql`ws.parent_workflow_id = ${f.parentId}` : sql`FALSE`);
  }
  return conds.filter((c): c is Fragment => !!c);
}

/** One page, newest first; fetches limit + 1 rows so the caller can tell whether there is a next page. */
export function listWorkflowsQuery(ctx: QueryCtx, f: WorkflowFilter, after: CursorKey | undefined, limit: number): Q {
  const { sql } = ctx;
  const conds = filterConditions(ctx, f);
  if (after) conds.push(sql`(ws.created_at, ws.workflow_uuid) < (${after.createdAt}::bigint, ${after.id}::text)`);
  return sql`
    SELECT ${workflowRowColumns(ctx)}
    FROM ${table(ctx, 'workflow_status')} ws
    ${andAll(ctx, conds)}
    ORDER BY ws.created_at DESC, ws.workflow_uuid DESC
    LIMIT ${limit + 1}`;
}

export function statusCountsQuery(ctx: QueryCtx, f: WorkflowFilter): Q {
  const { sql } = ctx;
  return sql`
    SELECT ws.status, count(*) AS n
    FROM ${table(ctx, 'workflow_status')} ws
    ${andAll(ctx, filterConditions(ctx, f, { omitStatus: true }))}
    GROUP BY ws.status`;
}

/**
 * Payload expression as the SDK reads it (ts:src/system_database.ts listWorkflows,
 * `COALESCE(wi.inputs, workflow_status.inputs)`): the 109 payload table first, then the legacy column.
 */
function payloadExpr(ctx: QueryCtx, newAlias: string, newTable: string, column: string): Fragment {
  const { sql } = ctx;
  const inNew = has(ctx, newTable, column);
  const inLegacy = has(ctx, 'workflow_status', column);
  const n = sql`${sql(newAlias)}.${sql(column)}`;
  const l = sql`ws.${sql(column)}`;
  if (inNew && inLegacy) return sql`COALESCE(${n}, ${l})`;
  if (inNew) return n;
  if (inLegacy) return l;
  return sql`NULL`;
}

/** Full row for the detail page, by ID. ID-keyed reads are not app-scoped (as in the SDK's listWorkflows). */
export function getWorkflowQuery(ctx: QueryCtx, id: string): Q {
  const { sql } = ctx;
  const o = (c: string) => opt(ctx, 'ws', 'workflow_status', c);
  const joinInput = has(ctx, 'workflow_input', 'inputs');
  const joinOutput = has(ctx, 'workflow_output', 'output');
  return sql`
    SELECT ${workflowRowColumns(ctx)},
      ${payloadExpr(ctx, 'wi', 'workflow_input', 'inputs')} AS inputs,
      ${payloadExpr(ctx, 'wo', 'workflow_output', 'output')} AS output,
      ${payloadExpr(ctx, 'wo', 'workflow_output', 'error')} AS error,
      ${o('serialization')} AS serialization,
      ${o('workflow_timeout_ms')} AS workflow_timeout_ms,
      ${o('workflow_deadline_epoch_ms')} AS workflow_deadline_epoch_ms,
      ${o('priority')} AS priority,
      ${o('deduplication_id')} AS deduplication_id,
      ${o('suspend_key')} AS suspend_key,
      ${o('authenticated_user')} AS authenticated_user,
      ${o('attributes')} AS attributes
    FROM ${table(ctx, 'workflow_status')} ws
    ${joinInput ? sql`LEFT JOIN ${table(ctx, 'workflow_input')} wi ON wi.workflow_uuid = ws.workflow_uuid` : sql``}
    ${joinOutput ? sql`LEFT JOIN ${table(ctx, 'workflow_output')} wo ON wo.workflow_uuid = ws.workflow_uuid` : sql``}
    WHERE ws.workflow_uuid = ${id}
    LIMIT 1`;
}

/**
 * Completed steps, one row each in operation_outputs, ordered by function_id (which starts at 0 in TS
 * and 1 in Python, so never assume the start; dbos-docs:docs/explanations/system-tables.md).
 */
export function listStepsQuery(ctx: QueryCtx, id: string, payloads: boolean | 'failed' = true): Q {
  const { sql } = ctx;
  const o = (c: string) => opt(ctx, 'oo', 'operation_outputs', c);
  const timings = ctx.caps.hasStepTimings;
  // Without payloads (action plans): only whether a step failed, not its output or error.
  // 'failed' (the detail page, whose step bodies load on demand): the error of every step, and the
  // output only of failed steps (rendered open) and sleeps (their output is the wake-up time).
  const sleep = has(ctx, 'operation_outputs', 'function_name') ? sql`oo.function_name ILIKE '%sleep%'` : sql`FALSE`;
  const values =
    payloads === 'failed'
      ? sql`CASE WHEN oo.error IS NOT NULL OR ${sleep} THEN oo.output END AS output, oo.error`
      : payloads
        ? sql`oo.output, oo.error`
        : sql`NULL AS output, CASE WHEN oo.error IS NULL THEN NULL ELSE '' END AS error`;
  return sql`
    SELECT oo.function_id, ${o('function_name')} AS function_name, ${values},
      ${o('child_workflow_id')} AS child_workflow_id, ${o('serialization')} AS serialization,
      ${timings ? sql`oo.started_at_epoch_ms` : sql`NULL`} AS started_at_epoch_ms,
      ${timings ? sql`oo.completed_at_epoch_ms` : sql`NULL`} AS completed_at_epoch_ms
    FROM ${table(ctx, 'operation_outputs')} oo
    WHERE oo.workflow_uuid = ${id}
    ORDER BY oo.function_id
    LIMIT ${MAX_STEPS}`;
}

/** One step with its payloads (a step body loaded on demand). */
export function getStepQuery(ctx: QueryCtx, id: string, functionId: number): Q {
  const { sql } = ctx;
  const o = (c: string) => opt(ctx, 'oo', 'operation_outputs', c);
  const timings = ctx.caps.hasStepTimings;
  return sql`
    SELECT oo.function_id, ${o('function_name')} AS function_name, oo.output, oo.error,
      ${o('child_workflow_id')} AS child_workflow_id, ${o('serialization')} AS serialization,
      ${timings ? sql`oo.started_at_epoch_ms` : sql`NULL`} AS started_at_epoch_ms,
      ${timings ? sql`oo.completed_at_epoch_ms` : sql`NULL`} AS completed_at_epoch_ms
    FROM ${table(ctx, 'operation_outputs')} oo
    WHERE oo.workflow_uuid = ${id} AND oo.function_id = ${functionId}
    LIMIT 1`;
}

/**
 * What the detail page shows, without the payloads: status and timing columns, md5 of each payload
 * (computed in SQL, so no payload leaves the database), step/child/event/message metadata. One
 * statement, so a live check holds one pool connection. The live fingerprint is computed from this;
 * the full read runs only when it moved. Payload columns are read the way getWorkflowQuery reads them
 * (the 109 payload tables first, then the legacy columns), so it is correct on every schema.
 */
export function workflowVersionQuery(ctx: QueryCtx, id: string): Q {
  const { sql } = ctx;
  const o = (c: string) => opt(ctx, 'ws', 'workflow_status', c);
  const joinInput = has(ctx, 'workflow_input', 'inputs');
  const joinOutput = has(ctx, 'workflow_output', 'output');
  const timings = ctx.caps.hasStepTimings;
  const md5 = (f: Fragment) => sql`md5((${f})::text)`;
  const childSources: Fragment[] = [];
  if (ctx.caps.hasParentWorkflowId) childSources.push(sql`SELECT p.workflow_uuid FROM ${table(ctx, 'workflow_status')} p WHERE p.parent_workflow_id = ${id}`);
  if (has(ctx, 'operation_outputs', 'child_workflow_id')) {
    childSources.push(sql`SELECT c.child_workflow_id FROM ${table(ctx, 'operation_outputs')} c WHERE c.workflow_uuid = ${id} AND c.child_workflow_id IS NOT NULL`);
  }
  const childIds = childSources.length ? sql`UNION`.join(childSources) : sql`SELECT NULL::text WHERE FALSE`;
  const historyJoin = ctx.caps.hasEventsHistory
    ? sql`LEFT JOIN (SELECT key, count(*) AS history FROM ${table(ctx, 'workflow_events_history')} WHERE workflow_uuid = ${id} GROUP BY key) h ON h.key = ev.key`
    : sql``;
  const historyCol = ctx.caps.hasEventsHistory ? sql`coalesce(h.history, 0)` : sql`NULL`;
  return sql`
    SELECT ws.status, ws.updated_at, ${o('started_at_epoch_ms')} AS started_at_epoch_ms, ${o('completed_at')} AS completed_at,
      ${o('recovery_attempts')} AS recovery_attempts, ${o('queue_name')} AS queue_name, ${o('executor_id')} AS executor_id,
      ${o('delay_until_epoch_ms')} AS delay_until_epoch_ms, ${o('suspend_key')} AS suspend_key,
      ${o('workflow_deadline_epoch_ms')} AS workflow_deadline_epoch_ms, ${o('priority')} AS priority,
      ${md5(payloadExpr(ctx, 'wi', 'workflow_input', 'inputs'))} AS inputs,
      ${md5(payloadExpr(ctx, 'wo', 'workflow_output', 'output'))} AS output,
      ${md5(payloadExpr(ctx, 'wo', 'workflow_output', 'error'))} AS error,
      (SELECT json_agg(json_build_array(s.function_id, s.completed_at, s.output, s.error, s.child_workflow_id) ORDER BY s.function_id)
        FROM (SELECT oo.function_id, ${timings ? sql`oo.completed_at_epoch_ms` : sql`NULL::bigint`} AS completed_at,
                octet_length(oo.output) AS output, octet_length(oo.error) AS error, ${opt(ctx, 'oo', 'operation_outputs', 'child_workflow_id')} AS child_workflow_id
              FROM ${table(ctx, 'operation_outputs')} oo WHERE oo.workflow_uuid = ws.workflow_uuid
              ORDER BY oo.function_id LIMIT ${MAX_STEPS}) s) AS steps,
      (SELECT json_agg(json_build_array(c.workflow_uuid, c.status, c.completed_at) ORDER BY c.created_at, c.workflow_uuid)
        FROM (SELECT cs.workflow_uuid, cs.status, ${opt(ctx, 'cs', 'workflow_status', 'completed_at')} AS completed_at, cs.created_at
              FROM ${table(ctx, 'workflow_status')} cs WHERE cs.workflow_uuid IN (${childIds}) AND cs.workflow_uuid <> ws.workflow_uuid
              ORDER BY cs.created_at, cs.workflow_uuid LIMIT ${MAX_CHILDREN}) c) AS children,
      (SELECT json_agg(json_build_array(e.key, e.value, e.history) ORDER BY e.key)
        FROM (SELECT ev.key, md5(ev.value) AS value, ${historyCol} AS history
              FROM ${table(ctx, 'workflow_events')} ev
              ${historyJoin}
              WHERE ev.workflow_uuid = ws.workflow_uuid
              ORDER BY ev.key LIMIT ${MAX_EVENTS}) e) AS events,
      (SELECT json_agg(json_build_array(m.topic, m.created_at_epoch_ms, m.consumed, m.message) ORDER BY m.created_at_epoch_ms, m.message_uuid)
        FROM (SELECT n.topic, n.created_at_epoch_ms, n.message_uuid, ${opt(ctx, 'n', 'notifications', 'consumed')} AS consumed, md5(n.message) AS message
              FROM ${table(ctx, 'notifications')} n WHERE n.destination_uuid = ws.workflow_uuid
              ORDER BY n.created_at_epoch_ms, n.message_uuid LIMIT ${MAX_MESSAGES}) m) AS messages
    FROM ${table(ctx, 'workflow_status')} ws
    ${joinInput ? sql`LEFT JOIN ${table(ctx, 'workflow_input')} wi ON wi.workflow_uuid = ws.workflow_uuid` : sql``}
    ${joinOutput ? sql`LEFT JOIN ${table(ctx, 'workflow_output')} wo ON wo.workflow_uuid = ws.workflow_uuid` : sql``}
    WHERE ws.workflow_uuid = ${id}
    LIMIT 1`;
}

/** Children: rows whose parent_workflow_id is this workflow, plus child_workflow_id from its steps. */
export function listChildrenQuery(ctx: QueryCtx, id: string): Q {
  const { sql } = ctx;
  const sources: Fragment[] = [];
  if (ctx.caps.hasParentWorkflowId) {
    sources.push(sql`SELECT p.workflow_uuid FROM ${table(ctx, 'workflow_status')} p WHERE p.parent_workflow_id = ${id}`);
  }
  if (has(ctx, 'operation_outputs', 'child_workflow_id')) {
    sources.push(
      sql`SELECT oo.child_workflow_id FROM ${table(ctx, 'operation_outputs')} oo WHERE oo.workflow_uuid = ${id} AND oo.child_workflow_id IS NOT NULL`,
    );
  }
  // UNION (not UNION ALL) dedupes an ID found both ways; IN () dedupes again against the status rows.
  const ids = sources.length ? sql`UNION`.join(sources) : sql`SELECT NULL::text WHERE FALSE`;
  return sql`
    SELECT ${workflowRowColumns(ctx)}
    FROM ${table(ctx, 'workflow_status')} ws
    WHERE ws.workflow_uuid IN (${ids})
    ORDER BY ws.created_at, ws.workflow_uuid
    LIMIT ${MAX_CHILDREN}`;
}

export function listEventsQuery(ctx: QueryCtx, id: string): Q {
  const { sql } = ctx;
  return sql`
    SELECT ev.key, ev.value, ${opt(ctx, 'ev', 'workflow_events', 'serialization')} AS serialization
    FROM ${table(ctx, 'workflow_events')} ev
    WHERE ev.workflow_uuid = ${id}
    ORDER BY ev.key
    LIMIT ${MAX_EVENTS}`;
}

/** Every value an event key had, by the step that set it (workflow_events_history, pre-100 in both SDKs). */
export function listEventHistoryQuery(ctx: QueryCtx, id: string): Q | undefined {
  const { sql } = ctx;
  if (!ctx.caps.hasEventsHistory) return undefined;
  return sql`
    SELECT h.key, h.function_id, h.value, ${opt(ctx, 'h', 'workflow_events_history', 'serialization')} AS serialization
    FROM ${table(ctx, 'workflow_events_history')} h
    WHERE h.workflow_uuid = ${id}
    ORDER BY h.key, h.function_id
    LIMIT ${MAX_EVENT_HISTORY}`;
}

/**
 * Messages sent to this workflow (notifications.destination_uuid). `consumed` is pre-100;
 * consumed_by_function_id is migration 121 (TS 5.x / Py 3.x only).
 */
export function listMessagesQuery(ctx: QueryCtx, id: string): Q {
  const { sql } = ctx;
  const o = (c: string) => opt(ctx, 'n', 'notifications', c);
  return sql`
    SELECT n.topic, n.message, n.created_at_epoch_ms,
      ${o('consumed')} AS consumed, ${o('consumed_by_function_id')} AS consumed_by_function_id,
      ${o('serialization')} AS serialization
    FROM ${table(ctx, 'notifications')} n
    WHERE n.destination_uuid = ${id}
    ORDER BY n.created_at_epoch_ms, n.message_uuid
    LIMIT ${MAX_MESSAGES}`;
}

/**
 * The active statuses (ACTIVE_STATUSES) as literal OR arms, not `= ANY($1)`: the planner can only
 * use the partial indexes (idx_workflow_status_in_flight[_v2] for ENQUEUED/PENDING,
 * idx_workflow_status_delayed, idx_workflow_status_suspended) when it can prove their predicates,
 * which needs constants. The values are fixed strings, never user input.
 */
function activeStatusLiteral(ctx: QueryCtx): Fragment {
  return ctx.sql`(ws.status IN ('ENQUEUED', 'PENDING') OR ws.status = 'DELAYED' OR ws.status = 'SUSPENDED')`;
}

/**
 * In-flight counts per queue: queue_name plus an active status, exactly the SDK's `queuesOnly` filter
 * (ts:src/system_database.ts listWorkflows). Served by idx_workflow_status_in_flight_v2 for ENQUEUED/PENDING.
 */
export function queueCountsQuery(ctx: QueryCtx): Q {
  const { sql } = ctx;
  const count = (s: string) => sql`count(*) FILTER (WHERE ws.status = ${s})`;
  return sql`
    SELECT ws.queue_name AS name,
      ${count('ENQUEUED')} AS enqueued, ${count('PENDING')} AS pending,
      ${count('DELAYED')} AS delayed, ${count('SUSPENDED')} AS suspended,
      min(ws.created_at) FILTER (WHERE ws.status = 'ENQUEUED') AS oldest_enqueued_at,
      ${has(ctx, 'workflow_status', 'delay_until_epoch_ms') ? sql`min(ws.delay_until_epoch_ms) FILTER (WHERE ws.status = 'DELAYED')` : sql`NULL`} AS oldest_delayed_until
    FROM ${table(ctx, 'workflow_status')} ws
    ${andAll(ctx, [sql`ws.queue_name IS NOT NULL`, activeStatusLiteral(ctx), appScope(ctx, 'ws', 'workflow_status')])}
    GROUP BY ws.queue_name
    ORDER BY ws.queue_name
    LIMIT ${MAX_QUEUES}`;
}

/**
 * Configured limits from the `queues` table (pre-100 in both SDKs; application_name from 101).
 * Queues declared only in code may have no row (older SDKs never wrote one), so this can be empty.
 */
export function queueLimitsQuery(ctx: QueryCtx): Q | undefined {
  const { sql } = ctx;
  if (!ctx.caps.hasQueuesTable) return undefined;
  const o = (c: string) => opt(ctx, 'q', 'queues', c);
  return sql`
    SELECT q.name, ${o('concurrency')} AS concurrency, ${o('worker_concurrency')} AS worker_concurrency,
      ${o('rate_limit_max')} AS rate_limit_max, ${o('rate_limit_period_sec')} AS rate_limit_period_sec,
      ${o('partition_queue')} AS partition_queue
    FROM ${table(ctx, 'queues')} q
    ${andAll(ctx, [appScope(ctx, 'q', 'queues')])}
    ORDER BY q.name
    LIMIT ${MAX_QUEUES}`;
}

/**
 * Workflows created in [from, to), counted per (bucket start, status). Bucket = floor(created_at / size) * size.
 * With comparePrevious the caller passes from = start of the previous window, so one statement (one
 * created_at index range scan) covers both windows; the caller splits buckets at the current start.
 */
export function overviewBucketsQuery(ctx: QueryCtx, from: number, to: number, sizeMs: number): Q {
  const { sql } = ctx;
  return sql`
    SELECT (ws.created_at / ${sizeMs}::bigint) * ${sizeMs}::bigint AS t, ws.status, count(*) AS n
    FROM ${table(ctx, 'workflow_status')} ws
    ${andAll(ctx, [sql`ws.created_at >= ${from}`, sql`ws.created_at < ${to}`, appScope(ctx, 'ws', 'workflow_status')])}
    GROUP BY 1, 2`;
}

/**
 * Duration of a terminal workflow: end - start, where
 *  - end = completed_at (shared schemas have it since TS/Py pre-100 history, but it is a late column);
 *    when it is missing or NULL we use updated_at, which a terminal transition also stamps.
 *  - start = started_at_epoch_ms (set at dequeue for queued workflows, NULL for direct starts), else created_at.
 */
function durationExpr(ctx: QueryCtx): Fragment {
  const { sql } = ctx;
  const end = ctx.caps.hasCompletedAt ? sql`COALESCE(ws.completed_at, ws.updated_at)` : sql`ws.updated_at`;
  const start = ctx.caps.hasStartedAt ? sql`COALESCE(ws.started_at_epoch_ms, ws.created_at)` : sql`ws.created_at`;
  return sql`GREATEST(${end} - ${start}, 0)`;
}

function terminalIn(ctx: QueryCtx, from: number, to: number): Fragment {
  const { sql } = ctx;
  return andAll(ctx, [
    sql`ws.created_at >= ${from}`,
    sql`ws.created_at < ${to}`,
    sql`ws.status = ANY(${TERMINAL_STATUSES}::text[])`,
    appScope(ctx, 'ws', 'workflow_status'),
  ]);
}

/** p50/p95 duration and failed count per workflow name, for terminal workflows created in [from, to); top names by count. */
export function overviewDurationsQuery(ctx: QueryCtx, from: number, to: number): Q {
  const { sql } = ctx;
  return sql`
    SELECT g.name, g.n, g.failed, g.p[1] AS p50, g.p[2] AS p95
    FROM (
      SELECT d.name, count(*) AS n,
        count(*) FILTER (WHERE d.status = ANY(${FAILED_STATUSES}::text[])) AS failed,
        percentile_cont(ARRAY[0.5, 0.95]) WITHIN GROUP (ORDER BY d.ms) AS p
      FROM (
        SELECT ws.name, ws.status, ${durationExpr(ctx)} AS ms
        FROM ${table(ctx, 'workflow_status')} ws
        ${terminalIn(ctx, from, to)}
      ) d
      GROUP BY d.name
    ) g
    ORDER BY g.n DESC, g.name
    LIMIT ${MAX_DURATION_NAMES}`;
}

/**
 * Overall p50/p95 over all terminal workflows created in [from, to) (percentiles can't be merged
 * from per-name values). Rows are grouped by window: `cur` is true for created_at >= curFrom, so
 * passing from = previous window start covers both windows in one statement.
 */
export function overviewOverallQuery(ctx: QueryCtx, from: number, curFrom: number, to: number): Q {
  const { sql } = ctx;
  return sql`
    SELECT g.cur, g.n, g.p[1] AS p50, g.p[2] AS p95
    FROM (
      SELECT (ws.created_at >= ${curFrom}::bigint) AS cur, count(*) AS n,
        percentile_cont(ARRAY[0.5, 0.95]) WITHIN GROUP (ORDER BY ${durationExpr(ctx)}) AS p
      FROM ${table(ctx, 'workflow_status')} ws
      ${terminalIn(ctx, from, to)}
      GROUP BY 1
    ) g`;
}

/** PENDING right now, app-scoped. Served by the partial index idx_workflow_status_pending (status = 'PENDING'). */
export function runningNowQuery(ctx: QueryCtx): Q {
  const { sql } = ctx;
  return sql`
    SELECT count(*) AS n
    FROM ${table(ctx, 'workflow_status')} ws
    ${andAll(ctx, [sql`ws.status = 'PENDING'`, appScope(ctx, 'ws', 'workflow_status')])}`;
}

/** Tables whose writes mean "something a viewer sees changed". */
export const CHANGE_TABLES = ['workflow_status', 'operation_outputs', 'workflow_events', 'notifications'] as const;

/**
 * Change detection from the cumulative statistics views: catalog-only, no table scans, no DBOS
 * semantics. The counters are per table, i.e. DB-wide, so on a shared system DB with
 * applicationName set this over-notifies (another app's writes also change the token). That is
 * acceptable: a spurious refresh costs one re-render. Counters lag writes by up to ~1-2 s
 * (stats are flushed at transaction end / every PGSTAT_MIN_INTERVAL).
 */
export function changeCountersQuery(ctx: Pick<QueryCtx, 'sql' | 'schema'>): Q {
  const { sql } = ctx;
  return sql`
    SELECT relname, n_tup_ins + n_tup_upd + n_tup_del AS n
    FROM pg_stat_user_tables
    WHERE schemaname = ${ctx.schema} AND relname = ANY(${CHANGE_TABLES}::text[])
    ORDER BY relname`;
}

/**
 * Fallback when the counters are unavailable (no rows, or track_counts off so they stay 0):
 * newest created_at (workflow_status_created_at_index) plus the number of active workflows
 * (idx_workflow_status_in_flight_v2 for ENQUEUED/PENDING). Misses some changes (e.g. a step
 * completing), but catches new workflows and every status transition into or out of active.
 */
export function changeFallbackQuery(ctx: QueryCtx): Q {
  const { sql } = ctx;
  const scope = appScope(ctx, 'ws', 'workflow_status');
  const scopeAnd = scope ? sql`AND ${scope}` : sql``;
  return sql`
    SELECT
      (SELECT max(ws.created_at) FROM ${table(ctx, 'workflow_status')} ws WHERE TRUE ${scopeAnd}) AS max_created,
      (SELECT count(*) FROM ${table(ctx, 'workflow_status')} ws WHERE ${activeStatusLiteral(ctx)} ${scopeAnd}) AS active`;
}

const DISTINCT_COLUMNS: Record<DistinctField, string> = {
  name: 'name',
  queue: 'queue_name',
  appVersion: 'application_version',
  executor: 'executor_id',
};

/**
 * Values for the filter dropdowns, most recently used first, at most 200.
 * Bounded to workflows created in the last 7 days: a full DISTINCT over workflow_status is a
 * sequential scan on large tables (only created_at is indexed for all four columns), while the
 * window uses workflow_status_created_at_index. Older values can still be typed into the filter.
 * Returns undefined when the column does not exist.
 */
export function distinctValuesQuery(ctx: QueryCtx, field: DistinctField, now: number): Q | undefined {
  const { sql } = ctx;
  const column = DISTINCT_COLUMNS[field];
  if (!has(ctx, 'workflow_status', column)) return undefined;
  const col = sql`ws.${sql(column)}`;
  return sql`
    SELECT ${col} AS v
    FROM ${table(ctx, 'workflow_status')} ws
    ${andAll(ctx, [sql`ws.created_at >= ${now - DISTINCT_WINDOW_MS}`, sql`${col} IS NOT NULL`, sql`${col} <> ''`, appScope(ctx, 'ws', 'workflow_status')])}
    GROUP BY ${col}
    ORDER BY max(ws.created_at) DESC, ${col}
    LIMIT ${MAX_DISTINCT}`;
}
