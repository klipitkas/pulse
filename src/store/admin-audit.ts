// pulse_app.admin_audit: who changed which user or grant (the admin UI's Audit tab).
import type { AuditAction, AuditRow } from '../authz/store.js';
import type { Sql } from './db.js';
import { isUuid } from './grants.js';

type Row = { id: string; at: Date; actor: string | null; actor_name: string | null; action: string; target: Record<string, unknown> };

export async function writeAudit(sql: Sql, actor: string | null, action: AuditAction, target: Record<string, unknown>): Promise<void> {
  await sql`INSERT INTO pulse_app.admin_audit (actor, action, target) VALUES (${actor && isUuid(actor) ? actor : null}, ${action}, ${sql.json(target as never)})`;
}

/** Newest first; `before` is an id from a previous page. */
export async function listAudit(sql: Sql, opts: { limit: number; before?: string }): Promise<AuditRow[]> {
  const before = opts.before && /^\d{1,18}$/.test(opts.before) ? opts.before : null;
  const rows = await sql<Row[]>`
    SELECT a.id::text AS id, a.at, a.actor, u.display_name AS actor_name, a.action, a.target
    FROM pulse_app.admin_audit a LEFT JOIN pulse_app.users u ON u.id = a.actor
    WHERE ${before}::bigint IS NULL OR a.id < ${before}::bigint
    ORDER BY a.id DESC
    LIMIT ${Math.min(Math.max(opts.limit, 1), 500)}`;
  return rows.map((r) => ({ id: r.id, at: r.at.getTime(), actor: r.actor, actorName: r.actor_name, action: r.action, target: r.target ?? {} }));
}
