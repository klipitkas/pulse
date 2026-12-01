// pulse.audit_log: one row per action attempt.
// The row is inserted as `pending` before the DBOS call and updated afterwards, so a crash mid-call leaves a trace.
// Lives in Pulse's own schema `pulse`, in the same Postgres as the app's system DB, written with the actions role.
// Never stores connection strings: error text goes through redact() first.

import { randomUUID } from 'node:crypto';
import postgres, { type Sql } from 'postgres';
import type { ActionKind, AuditEntry, AuditStatus } from '../actions/types.js';

export interface AuditBegin {
  actor: string;
  appId: string;
  action: ActionKind;
  workflowId: string;
  params: Record<string, unknown>;
}

export interface AuditFinish {
  status: Exclude<AuditStatus, 'pending'>;
  error?: string;
  newWorkflowId?: string;
  durationMs: number;
}

export interface AuditStore {
  /** Creates the schema/table if needed (idempotent, once per store). */
  migrate(): Promise<void>;
  /** Inserts a `pending` row and returns its id. */
  begin(e: AuditBegin): Promise<string>;
  /** Completes a pending row. */
  finish(id: string, r: AuditFinish): Promise<void>;
  /** Inserts a finished row in one go (refusals that never reach DBOS). */
  record(e: AuditBegin, r: AuditFinish): Promise<string>;
  list(appId: string, opts?: { workflowId?: string; limit?: number }): Promise<AuditEntry[]>;
  close(): Promise<void>;
}

export const AUDIT_SCHEMA = 'pulse';
export const MAX_ERROR_LENGTH = 2000;

/**
 * Idempotent migration. CREATE SCHEMA needs CREATE on the database even with IF NOT EXISTS (Postgres checks the
 * privilege first), so it only runs when the schema is missing; deployments can pre-create `pulse` owned by the
 * actions role instead (docker/postgres/init.sh does).
 */
export const AUDIT_DDL = `
CREATE TABLE IF NOT EXISTS pulse.audit_log (
  id              uuid PRIMARY KEY,
  at              timestamptz NOT NULL DEFAULT now(),
  actor           text NOT NULL,
  app_id          text NOT NULL,
  action          text NOT NULL,
  workflow_id     text NOT NULL,
  params          jsonb NOT NULL DEFAULT '{}'::jsonb,
  status          text NOT NULL CHECK (status IN ('pending', 'ok', 'error')),
  error           text,
  new_workflow_id text,
  duration_ms     integer
);
CREATE INDEX IF NOT EXISTS audit_log_app_at_idx ON pulse.audit_log (app_id, at DESC);
CREATE INDEX IF NOT EXISTS audit_log_app_workflow_at_idx ON pulse.audit_log (app_id, workflow_id, at DESC);
`;

/** Strips credentials from text that may quote a connection string or a password setting. */
export function redact(text: string): string {
  return text
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]*@/gi, '$1***@')
    .replace(/\b(password|passwd|pwd)\s*[=:]\s*[^\s&;'"]+/gi, '$1=***')
    .slice(0, MAX_ERROR_LENGTH);
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return redact(e.message || e.name);
  return redact(String(e));
}

interface Row {
  id: string;
  at: Date;
  actor: string;
  app_id: string;
  action: string;
  workflow_id: string;
  params: Record<string, unknown> | null;
  status: string;
  error: string | null;
  new_workflow_id: string | null;
  duration_ms: number | null;
}

function toEntry(r: Row): AuditEntry {
  return {
    id: r.id,
    at: r.at.getTime(),
    actor: r.actor,
    appId: r.app_id,
    action: r.action as ActionKind,
    workflowId: r.workflow_id,
    params: r.params ?? {},
    status: r.status as AuditStatus,
    error: r.error ?? undefined,
    newWorkflowId: r.new_workflow_id ?? undefined,
    durationMs: r.duration_ms ?? undefined,
  };
}

const clampActor = (s: string) => (s || 'unknown').slice(0, 200);

/** A store on an existing postgres.js pool (tests) or a URL (production; the pool is owned and closed by the store). */
export function createAuditStore(conn: string | Sql): AuditStore {
  const owned = typeof conn === 'string';
  const sql: Sql = owned
    ? postgres(conn, { max: 2, idle_timeout: 60, connect_timeout: 10, onnotice: () => {}, connection: { application_name: 'pulse-audit' } })
    : conn;
  let migrated: Promise<void> | undefined;

  const migrate = () => {
    migrated ??= (async () => {
      await sql.begin(async (tx) => {
        // Serializes concurrent first uses (two Pulse processes) so CREATE … IF NOT EXISTS can't race.
        await tx`SELECT pg_advisory_xact_lock(hashtext('pulse.audit_log migration'))`;
        const [s] = await tx<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_namespace WHERE nspname = ${AUDIT_SCHEMA}`;
        if (!s?.n) await tx.unsafe(`CREATE SCHEMA IF NOT EXISTS ${AUDIT_SCHEMA}`);
        await tx.unsafe(AUDIT_DDL);
      });
    })().catch((e: unknown) => {
      migrated = undefined;
      throw new Error(`Could not create pulse.audit_log: ${errorMessage(e)}`);
    });
    return migrated;
  };

  const insert = async (e: AuditBegin, r: AuditFinish | undefined): Promise<string> => {
    await migrate();
    const id = randomUUID();
    await sql`
      INSERT INTO pulse.audit_log (id, actor, app_id, action, workflow_id, params, status, error, new_workflow_id, duration_ms)
      VALUES (${id}, ${clampActor(e.actor)}, ${e.appId}, ${e.action}, ${e.workflowId}, ${sql.json(e.params as postgres.JSONValue)},
              ${r?.status ?? 'pending'}, ${r?.error === undefined ? null : redact(r.error)}, ${r?.newWorkflowId ?? null},
              ${r === undefined ? null : Math.round(r.durationMs)})`;
    return id;
  };

  return {
    migrate,
    begin: (e) => insert(e, undefined),
    record: (e, r) => insert(e, r),
    async finish(id, r) {
      await sql`
        UPDATE pulse.audit_log
        SET status = ${r.status}, error = ${r.error === undefined ? null : redact(r.error)},
            new_workflow_id = ${r.newWorkflowId ?? null}, duration_ms = ${Math.round(r.durationMs)}
        WHERE id = ${id} AND status = 'pending'`;
    },
    async list(appId, opts = {}) {
      const limit = Math.min(Math.max(opts.limit ?? 20, 1), 200);
      try {
        const rows = await sql<Row[]>`
          SELECT id, at, actor, app_id, action, workflow_id, params, status, error, new_workflow_id, duration_ms
          FROM pulse.audit_log
          WHERE app_id = ${appId} ${opts.workflowId === undefined ? sql`` : sql`AND workflow_id = ${opts.workflowId}`}
          ORDER BY at DESC, id
          LIMIT ${limit}`;
        return rows.map(toEntry);
      } catch (e) {
        // Nothing audited yet: no schema/table. Reading never creates them.
        const code = (e as { code?: string }).code;
        if (code === '42P01' || code === '3F000') return [];
        throw e;
      }
    },
    async close() {
      if (owned) await sql.end({ timeout: 5 });
    },
  };
}
