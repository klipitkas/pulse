// Capability detection for a DBOS system schema.
// Pulse never branches on SDK versions: it reads which tables/columns exist and generates SQL from that.

import type { ISql } from 'postgres';
import { UnsupportedSchemaError, type Capabilities } from './types.js';

/**
 * From migration 100 on, every SDK defines the same migration at the same index
 * (py:dbos/_migration.py SHARED_MIGRATION_BASE = 100, ts:src/sysdb_migrations/migration_runner.ts).
 * Below 100 each language numbers its own history, so versions are not comparable.
 */
export const SHARED_MIGRATION_BASE = 100;

/** Shown in UnsupportedSchemaError: the first releases that write the shared base (ARCHITECTURE §5.1). */
export const MIN_SDK_VERSIONS = '@dbos-inc/dbos-sdk ≥ 4.26 or dbos (Python) ≥ 2.30.0';

/** Pure: builds the capability set from "table.column" names and dbos_migrations.version. */
export function buildCapabilities(columnNames: Iterable<string>, schemaVersion: number | null): Capabilities {
  const columns: ReadonlySet<string> = new Set(columnNames);
  const has = (...cols: string[]) => cols.every((c) => columns.has(c));
  return {
    schemaVersion,
    supported: schemaVersion !== null && schemaVersion >= SHARED_MIGRATION_BASE,
    // 109_workflow_payload_tables (ts:src/sysdb_migrations/internal/migrations.ts, TS ≥ 5.0 / Py ≥ 3.0).
    hasPayloadTables: has('workflow_input.inputs', 'workflow_output.output', 'workflow_output.error'),
    // Legacy payload columns on workflow_status; still present (and COALESCEd by the SDK) after 109.
    hasLegacyPayloadColumns: has('workflow_status.inputs', 'workflow_status.output', 'workflow_status.error'),
    hasCompletedAt: has('workflow_status.completed_at'),
    // workflow_status.started_at_epoch_ms is the dequeue time (consolidate_queues); NULL for direct starts.
    hasStartedAt: has('workflow_status.started_at_epoch_ms'),
    hasStepTimings: has('operation_outputs.started_at_epoch_ms', 'operation_outputs.completed_at_epoch_ms'),
    // 100_workflow_status_application_name (shared base).
    hasApplicationName: has('workflow_status.application_name'),
    hasQueuesTable: has('queues.name'),
    hasEventsHistory: has('workflow_events_history.workflow_uuid', 'workflow_events_history.function_id'),
    hasStreams: has('streams.workflow_uuid'),
    hasSerializationColumn: has('workflow_status.serialization'),
    hasParentWorkflowId: has('workflow_status.parent_workflow_id'),
    hasForkedFrom: has('workflow_status.forked_from'),
    // The SDK detects sharding by exactly this column (ts:src/system_database.ts, `column_name = 'shard_key'`).
    isSharded: has('workflow_status.shard_key'),
    columns,
  };
}

/**
 * Throws UnsupportedSchemaError with an actionable message when Pulse cannot read this schema.
 * Called before every data query; capabilities() itself never throws for these cases.
 */
export function assertSupported(caps: Capabilities, schema: string): void {
  if (!caps.columns.has('workflow_status.workflow_uuid')) {
    throw new UnsupportedSchemaError(
      `No DBOS system tables are visible in schema "${schema}". Check that the schema name is right, that the app has ` +
        `run at least once (DBOS creates the tables on launch), and that this role has USAGE on the schema and SELECT on its tables.`,
    );
  }
  if (caps.isSharded) {
    throw new UnsupportedSchemaError(
      `Schema "${schema}" is a sharded DBOS system database (workflow_status.shard_key). Pulse does not support sharded databases yet.`,
    );
  }
  if (!caps.supported) {
    const found = caps.schemaVersion === null ? 'has no dbos_migrations version' : `is at migration version ${caps.schemaVersion}`;
    throw new UnsupportedSchemaError(
      `DBOS system schema "${schema}" ${found}; Pulse needs version ${SHARED_MIGRATION_BASE} or later ` +
        `(the shared migration base: ${MIN_SDK_VERSIONS}). Upgrade the DBOS SDK and restart the app to migrate.`,
    );
  }
}

/** Reads dbos_migrations.version. TS and Python keep a single row; max() is robust either way. */
export async function readSchemaVersion(sql: ISql, schema: string): Promise<number | null> {
  const rows = await sql<{ v: string | null }[]>`SELECT max(version)::text AS v FROM ${sql.identifier(schema, 'dbos_migrations')}`;
  const v = rows[0]?.v;
  return v === null || v === undefined ? null : Number(v);
}

/** One information_schema read plus the version; only visible (granted) columns are listed. */
export async function introspectCapabilities(sql: ISql, schema: string): Promise<Capabilities> {
  const rows = await sql<{ t: string; c: string }[]>`
    SELECT table_name AS t, column_name AS c
    FROM information_schema.columns
    WHERE table_schema = ${schema}
    LIMIT 5000`;
  const names = rows.map((r) => `${r.t}.${r.c}`);
  const version = names.includes('dbos_migrations.version') ? await readSchemaVersion(sql, schema) : null;
  return buildCapabilities(names, version);
}
