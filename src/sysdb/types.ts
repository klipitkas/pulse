// Shared contract between the SQL adapter (src/sysdb/adapter.ts), the decoder (src/decode/)
// and the web layer (src/web/).
// All timestamps are epoch milliseconds (DBOS stores BIGINT epoch ms, not timestamptz).

/** Status values from py:dbos/_sys_db.py WorkflowStatusString and docs/explanations/system-tables.md. */
export const KNOWN_STATUSES = [
  'PENDING',
  'ENQUEUED',
  'DELAYED',
  'SUSPENDED',
  'SUCCESS',
  'ERROR',
  'MAX_RECOVERY_ATTEMPTS_EXCEEDED',
  'CANCELLED',
] as const;
export type KnownStatus = (typeof KNOWN_STATUSES)[number];
/** Unknown future statuses are passed through as-is. */
export type Status = KnownStatus | (string & {});

export const ACTIVE_STATUSES: readonly KnownStatus[] = ['ENQUEUED', 'PENDING', 'DELAYED', 'SUSPENDED'];
export const TERMINAL_STATUSES: readonly KnownStatus[] = ['SUCCESS', 'ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', 'CANCELLED'];
export const FAILED_STATUSES: readonly KnownStatus[] = ['ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'];

/** ENQUEUED, PENDING, DELAYED or SUSPENDED: not finished yet. */
export const isActive = (s: Status | string): boolean => (ACTIVE_STATUSES as readonly string[]).includes(s);
/** ERROR or MAX_RECOVERY_ATTEMPTS_EXCEEDED. */
export const isFailed = (s: Status | string): boolean => (FAILED_STATUSES as readonly string[]).includes(s);

/** The queue every SDK uses for resumes/recovery (ts:src/utils.ts:72, py:dbos/_utils.py:14). */
export const INTERNAL_QUEUE_NAME = '_dbos_internal_queue';

export interface Capabilities {
  /** dbos_migrations.version; null if the table is empty/missing. */
  schemaVersion: number | null;
  /** schemaVersion >= 100 (shared migration base, py:dbos/_migration.py SHARED_MIGRATION_BASE). */
  supported: boolean;
  /** workflow_input / workflow_output tables exist (migration 109). */
  hasPayloadTables: boolean;
  /** workflow_status.inputs/output/error columns exist (legacy payload location). */
  hasLegacyPayloadColumns: boolean;
  hasCompletedAt: boolean;
  hasStartedAt: boolean;
  /** operation_outputs.started_at_epoch_ms / completed_at_epoch_ms */
  hasStepTimings: boolean;
  hasApplicationName: boolean;
  hasQueuesTable: boolean;
  hasEventsHistory: boolean;
  hasStreams: boolean;
  hasSerializationColumn: boolean;
  hasParentWorkflowId: boolean;
  hasForkedFrom: boolean;
  /** Every table has shard_key: DBOS Enterprise sharding, unsupported. */
  isSharded: boolean;
  /** Set of "table.column" strings present, for checks not covered above. */
  columns: ReadonlySet<string>;
}

export interface WorkflowFilter {
  status?: Status[];
  name?: string[];
  queue?: string[];
  appVersion?: string[];
  executor?: string[];
  idPrefix?: string;
  /** created_at >= createdFrom */
  createdFrom?: number;
  /** created_at < createdTo */
  createdTo?: number;
  parentId?: string;
}

export interface Page<T> {
  rows: T[];
  /** Opaque keyset cursor for the next page; undefined when there are no more rows. */
  next?: string;
}

export interface WorkflowRow {
  id: string;
  status: Status;
  name: string;
  className?: string;
  configName?: string;
  queue?: string;
  executor?: string;
  appVersion?: string;
  applicationName?: string;
  createdAt: number;
  updatedAt?: number;
  startedAt?: number;
  completedAt?: number;
  recoveryAttempts: number;
  parentId?: string;
  forkedFrom?: string;
  /** delay_until_epoch_ms: for DELAYED, when it becomes runnable; for SUSPENDED, when it is re-enqueued. */
  delayUntil?: number;
}

/** A payload exactly as stored. Decoding is done by src/decode, never by the adapter. */
export interface RawPayload {
  text: string | null;
  serialization: string | null;
}

export interface WorkflowDetail extends WorkflowRow {
  inputs: RawPayload;
  output: RawPayload;
  error: RawPayload;
  timeoutMs?: number;
  deadlineAt?: number;
  priority?: number;
  dedupId?: string;
  suspendKey?: string;
  authenticatedUser?: string;
  attributes?: unknown;
}

export interface StepRow {
  functionId: number;
  name: string;
  output: RawPayload;
  error: RawPayload;
  childWorkflowId?: string;
  startedAt?: number;
  completedAt?: number;
}

/**
 * Everything the detail page shows, minus the payloads (md5 of each instead): cheap to read on every
 * live check, and enough to fingerprint the page. md5 values are of the stored text; null = no value.
 */
export interface WorkflowVersion {
  status: string;
  updatedAt?: number;
  startedAt?: number;
  completedAt?: number;
  recoveryAttempts: number;
  queue?: string;
  executor?: string;
  delayUntil?: number;
  suspendKey?: string;
  deadlineAt?: number;
  priority?: number;
  inputs: string | null;
  output: string | null;
  error: string | null;
  /** [functionId, completedAt, md5(output), md5(error), childWorkflowId] */
  steps: [number, number | null, number | null, number | null, string | null][];
  /** [id, status, completedAt] */
  children: [string, string, number | null][];
  /** [key, md5(value), history length (null without the history table)] */
  events: [string, string | null, number | null][];
  /** [topic, createdAt, consumed, md5(message)] */
  messages: [string, number, boolean | null, string | null][];
}

export interface EventRow {
  key: string;
  value: RawPayload;
  history?: { functionId: number; value: RawPayload }[];
}

export interface MessageRow {
  topic: string;
  message: RawPayload;
  createdAt: number;
  consumed?: boolean;
  consumedByStep?: number;
}

export interface QueueStats {
  name: string;
  enqueued: number;
  delayed: number;
  pending: number;
  suspended: number;
  oldestEnqueuedAt?: number;
  /** min(delay_until_epoch_ms) over DELAYED rows: the earliest a delayed workflow becomes runnable. */
  oldestDelayedUntil?: number;
  limits?: {
    concurrency?: number;
    workerConcurrency?: number;
    rateLimit?: { max: number; periodSec: number };
    partitioned: boolean;
  };
}

export type OverviewRange = '24h' | '7d';

export interface OverviewStats {
  range: OverviewRange;
  buckets: { t: number; byStatus: Record<string, number> }[];
  /** (ERROR + MAX_RECOVERY_ATTEMPTS_EXCEEDED) / terminal, 0..1; null when no terminal workflows. */
  failureRate: number | null;
  /** Top names by terminal count. `failed` = ERROR + MAX_RECOVERY_ATTEMPTS_EXCEEDED for that name. */
  durations: { name: string; count: number; failed: number; p50: number; p95: number }[];
  /** Percentiles over all terminal workflows in range (one percentile_cont, not merged per name); null when none. */
  overall: OverviewPercentiles;
  /** PENDING right now (not range-bound). */
  runningNow: number;
  /** The window of the same length immediately before, when asked for with comparePrevious. */
  previous?: {
    total: number;
    byStatus: Record<string, number>;
    buckets: { t: number; byStatus: Record<string, number> }[];
    overall: OverviewPercentiles;
  };
}

export interface OverviewPercentiles {
  p50: number | null;
  p95: number | null;
  /** Terminal workflows the percentiles were computed over. */
  count: number;
}

export interface OverviewOptions {
  /** Also compute `previous` (one extra window in the same statements). */
  comparePrevious?: boolean;
}

export type DistinctField = 'name' | 'queue' | 'appVersion' | 'executor';

export interface SysDbReader {
  capabilities(): Promise<Capabilities>;
  statusCounts(f: WorkflowFilter): Promise<Record<string, number>>;
  listWorkflows(f: WorkflowFilter, cursor?: string, limit?: number): Promise<Page<WorkflowRow>>;
  getWorkflow(id: string): Promise<WorkflowDetail | null>;
  /**
   * With `{ payloads: false }`, output is null and error text is '' when set: enough for step pickers.
   * With `{ payloads: 'failed' }`, every error, but outputs only of failed steps and sleeps.
   */
  listSteps(id: string, opts?: { payloads?: boolean | 'failed' }): Promise<StepRow[]>;
  /** One step with its payloads, or null. */
  getStep(id: string, functionId: number): Promise<StepRow | null>;
  /** The detail page's live version (no payloads), or null when the workflow doesn't exist. */
  workflowVersion(id: string): Promise<WorkflowVersion | null>;
  listChildren(id: string): Promise<WorkflowRow[]>;
  listEvents(id: string): Promise<EventRow[]>;
  listMessages(id: string): Promise<MessageRow[]>;
  queues(): Promise<QueueStats[]>;
  overview(range: OverviewRange, opts?: OverviewOptions): Promise<OverviewStats>;
  distinctValues(field: DistinctField): Promise<string[]>;
  /** Opaque token that changes when workflow data changes. Must be very cheap: called about once per second per app, shared by all viewers. */
  changeToken(): Promise<string>;
  close(): Promise<void>;
}

/** Thrown for unsupported system databases (pre-100 schema, sharded, missing tables). */
export class UnsupportedSchemaError extends Error {
  override name = 'UnsupportedSchemaError';
}
