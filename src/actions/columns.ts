// The columns the pinned @dbos-inc/dbos-sdk 5.7.0 DBOSClient touches for each action, read from its SQL.
// Citations are `ts:<path>:<line>` at tag v5.7 of dbos-inc/dbos-transact-ts (identical to the installed
// node_modules/@dbos-inc/dbos-sdk/dist/src/system_database.js). If the pinned version changes, re-derive this file.

import type { Capabilities } from '../sysdb/types.js';
import type { ActionKind } from './types.js';

/**
 * cancelWorkflow(id, {cancelChildren}) → SystemDatabase.cancelWorkflows (ts:src/system_database.ts:2692):
 *  - #cancelWorkflows (:2711): UPDATE workflow_status SET status, owner_xid, deduplication_id, started_at_epoch_ms,
 *    suspend_key, updated_at, completed_at WHERE workflow_uuid = ANY(..) AND status NOT IN (CANCELLED, SUCCESS, ERROR).
 *    (archive_pending only when the client has a workflowArchive (:1295); Pulse never passes one.)
 *  - #completeWakingWaiters (:2261-2285): on Postgres the UPDATE runs with RETURNING workflow_uuid, result_waiter_ids,
 *    then wakes waiters: UPDATE workflow_status SET delay_until_epoch_ms = CASE WHEN status/suspend_key … (#wakeSet).
 *  - cancelChildren: directChildrenTxn (:2917-2926) SELECT workflow_uuid WHERE parent_workflow_id = ANY($1).
 */
const CANCEL = [
  'workflow_status.workflow_uuid',
  'workflow_status.status',
  'workflow_status.owner_xid',
  'workflow_status.deduplication_id',
  'workflow_status.started_at_epoch_ms',
  'workflow_status.suspend_key',
  'workflow_status.updated_at',
  'workflow_status.completed_at',
  'workflow_status.result_waiter_ids',
  'workflow_status.delay_until_epoch_ms',
  'workflow_status.parent_workflow_id',
];

/**
 * resumeWorkflow(id) → SystemDatabase.resumeWorkflows (ts:src/system_database.ts:2733-2780): in one transaction,
 * SELECT workflow_uuid (existence, else DBOSNonExistentWorkflowError), then UPDATE workflow_status SET status = ENQUEUED,
 * owner_xid, queue_name = COALESCE($queue, queue_name, '_dbos_internal_queue'), queue_partition_key, recovery_attempts = 0,
 * workflow_deadline_epoch_ms, deduplication_id, started_at_epoch_ms, suspend_key, updated_at, completed_at,
 * archive_pending WHERE … AND status NOT IN (SUCCESS, ERROR).
 */
const RESUME = [
  'workflow_status.workflow_uuid',
  'workflow_status.status',
  'workflow_status.owner_xid',
  'workflow_status.queue_name',
  'workflow_status.queue_partition_key',
  'workflow_status.recovery_attempts',
  'workflow_status.workflow_deadline_epoch_ms',
  'workflow_status.deduplication_id',
  'workflow_status.started_at_epoch_ms',
  'workflow_status.suspend_key',
  'workflow_status.updated_at',
  'workflow_status.completed_at',
  'workflow_status.archive_pending',
];

/**
 * forkWorkflow(id, startStep, {applicationVersion}) → workflow_management.forkWorkflow (ts:src/workflow_management.ts:57)
 * → SystemDatabase.bulkForkWorkflows (ts:src/system_database.ts:3226-3460), one transaction:
 *  - SELECT the source status row LEFT JOIN workflow_input (COALESCE(wi.inputs, ws.inputs)).
 *  - INSERT workflow_status (insertCols, :3271) and workflow_input (workflow_uuid, inputs).
 *  - UPDATE workflow_status SET was_forked_from = TRUE (:3351).
 *  - for startStep > 0 (:3360): INSERT … SELECT copies of operation_outputs, streams, workflow_events_history with
 *    function_id < startStep, and the latest workflow_events per key from that history.
 */
const FORK = [
  'workflow_status.workflow_uuid',
  'workflow_status.status',
  'workflow_status.name',
  'workflow_status.class_name',
  'workflow_status.config_name',
  'workflow_status.application_id',
  'workflow_status.authenticated_user',
  'workflow_status.authenticated_roles',
  'workflow_status.assumed_role',
  'workflow_status.inputs',
  'workflow_status.serialization',
  'workflow_status.application_version',
  'workflow_status.attributes',
  'workflow_status.application_name',
  'workflow_status.queue_name',
  'workflow_status.queue_partition_key',
  'workflow_status.priority',
  'workflow_status.forked_from',
  'workflow_status.was_forked_from',
  'workflow_input.workflow_uuid',
  'workflow_input.inputs',
  'operation_outputs.workflow_uuid',
  'operation_outputs.function_id',
  'operation_outputs.output',
  'operation_outputs.error',
  'operation_outputs.serialization',
  'operation_outputs.function_name',
  'operation_outputs.child_workflow_id',
  'operation_outputs.started_at_epoch_ms',
  'operation_outputs.completed_at_epoch_ms',
  'operation_outputs.application_name',
  'operation_outputs.retention_timestamp',
  'streams.workflow_uuid',
  'streams.key',
  'streams.value',
  'streams.serialization',
  'streams.offset',
  'streams.function_id',
  'workflow_events_history.workflow_uuid',
  'workflow_events_history.function_id',
  'workflow_events_history.key',
  'workflow_events_history.value',
  'workflow_events_history.serialization',
  'workflow_events.workflow_uuid',
  'workflow_events.key',
  'workflow_events.value',
  'workflow_events.serialization',
];

export const REQUIRED_COLUMNS: Readonly<Record<ActionKind, readonly string[]>> = { cancel: CANCEL, resume: RESUME, fork: FORK };

/** Every column any action needs (unit tests check it against the 108/136 fixtures). */
export const ALL_REQUIRED_COLUMNS: readonly string[] = [...new Set([...CANCEL, ...RESUME, ...FORK])].sort();

/**
 * Shared-base migrations (≥ 100) that added a column above, and the first SDK releases that ship them.
 * TS: last migration per tag in src/sysdb_migrations/internal/migrations.ts (v5.0 → 114, v5.5 → 131, v5.7 → 136).
 * Python: first tag whose dbos/_migration.py contains the column (3.0.0 payload tables, 3.5.0 suspend_key,
 * 3.7.0 archive_pending/result_waiter_ids). Columns not listed predate the shared base 100, which Pulse requires anyway.
 */
interface Introduced {
  migration: number;
  ts: string;
  py: string;
}
const INTRODUCED: Record<string, Introduced> = {
  // 109_workflow_payload_tables (migrations.ts:928)
  'workflow_input.workflow_uuid': { migration: 109, ts: '5.0', py: '3.0.0' },
  'workflow_input.inputs': { migration: 109, ts: '5.0', py: '3.0.0' },
  // 110_operation_outputs_retention_timestamp (migrations.ts:949)
  'operation_outputs.retention_timestamp': { migration: 110, ts: '5.0', py: '3.0.0' },
  // 126_workflow_status_suspend_key (migrations.ts:1173)
  'workflow_status.suspend_key': { migration: 126, ts: '5.5', py: '3.5.0' },
  // 134_workflow_status_archive_pending (migrations.ts:1374)
  'workflow_status.archive_pending': { migration: 134, ts: '5.7', py: '3.7.0' },
  // 136_workflow_status_result_waiter_ids (migrations.ts:1389)
  'workflow_status.result_waiter_ids': { migration: 136, ts: '5.7', py: '3.7.0' },
};
const BASE: Introduced = { migration: 100, ts: '4.26', py: '2.30.0' };

/** The oldest schema/SDK release that has every column this action needs. */
export function minimumFor(kind: ActionKind): Introduced {
  let best = BASE;
  for (const c of REQUIRED_COLUMNS[kind]) {
    const i = INTRODUCED[c];
    if (i && i.migration > best.migration) best = i;
  }
  return best;
}

export type CapabilityCheck = { ok: true } | { ok: false; missing: string[]; reason: string };

/** Pure: can the pinned client run this action against a schema with these capabilities? */
export function checkActionCapability(kind: ActionKind, caps: Capabilities): CapabilityCheck {
  const min = minimumFor(kind);
  const needs = `${kind} needs schema ≥ ${min.migration} (DBOS TS ≥ ${min.ts} / Python ≥ ${min.py})`;
  if (caps.isSharded) {
    return { ok: false, missing: [], reason: 'sharded DBOS system databases are not supported for actions' };
  }
  const missing = REQUIRED_COLUMNS[kind].filter((c) => !caps.columns.has(c));
  if (missing.length === 0) return { ok: true };
  const version = caps.schemaVersion === null ? 'of unknown version' : String(caps.schemaVersion);
  return {
    ok: false,
    missing,
    reason: `app schema ${version} lacks ${missing.join(', ')}; the pinned DBOS client (@dbos-inc/dbos-sdk 5.7.0) writes these, so ${needs}. Upgrade the app's DBOS SDK and restart it to migrate.`,
  };
}
