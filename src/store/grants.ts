// pulse_app.grants queries. Used through src/authz/pg-store.ts.
import type { Grant, GrantInput, Role, SubjectType } from '../authz/types.js';
import type { Sql } from './db.js';

type GrantRow = {
  id: string;
  app_id: string;
  subject_type: SubjectType;
  subject: string | null;
  role: Role;
  hide_payloads: boolean;
  created_by: string | null;
  created_at: Date;
};

const toGrant = (r: GrantRow): Grant => ({
  id: r.id,
  appId: r.app_id,
  subjectType: r.subject_type,
  subject: r.subject,
  role: r.role,
  hidePayloads: r.hide_payloads,
  createdBy: r.created_by,
  createdAt: r.created_at.getTime(),
});

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const isUuid = (s: string) => UUID.test(s);

export async function allGrants(sql: Sql): Promise<Grant[]> {
  return (await sql<GrantRow[]>`SELECT * FROM pulse_app.grants`).map(toGrant);
}

export async function grantsFor(sql: Sql, appId: string): Promise<Grant[]> {
  return (await sql<GrantRow[]>`SELECT * FROM pulse_app.grants WHERE app_id = ${appId} ORDER BY created_at, id`).map(toGrant);
}

export async function getGrant(sql: Sql, id: string): Promise<Grant | null> {
  if (!isUuid(id)) return null;
  const [r] = await sql<GrantRow[]>`SELECT * FROM pulse_app.grants WHERE id = ${id}`;
  return r ? toGrant(r) : null;
}

/** Insert, or update the role/hide flag of the grant for the same (app, subject). */
export async function putGrant(sql: Sql, g: GrantInput, actor: string | null): Promise<{ grant: Grant; before: Grant | null }> {
  const subject = g.subjectType === 'everyone' ? null : g.subject;
  return sql.begin(async (tx) => {
    const [prev] = await tx<GrantRow[]>`
      SELECT * FROM pulse_app.grants
      WHERE app_id = ${g.appId} AND subject_type = ${g.subjectType} AND subject IS NOT DISTINCT FROM ${subject}
      FOR UPDATE`;
    const [row] = prev
      ? await tx<GrantRow[]>`
          UPDATE pulse_app.grants SET role = ${g.role}, hide_payloads = ${g.hidePayloads}
          WHERE id = ${prev.id} RETURNING *`
      : await tx<GrantRow[]>`
          INSERT INTO pulse_app.grants (app_id, subject_type, subject, role, hide_payloads, created_by)
          VALUES (${g.appId}, ${g.subjectType}, ${subject}, ${g.role}, ${g.hidePayloads}, ${actor && isUuid(actor) ? actor : null})
          ON CONFLICT ON CONSTRAINT grants_app_subject_key DO UPDATE SET role = EXCLUDED.role, hide_payloads = EXCLUDED.hide_payloads
          RETURNING *`;
    return { grant: toGrant(row!), before: prev ? toGrant(prev) : null };
  });
}

export async function updateGrant(sql: Sql, id: string, patch: { role: Role; hidePayloads: boolean }): Promise<Grant | null> {
  if (!isUuid(id)) return null;
  const [r] = await sql<GrantRow[]>`UPDATE pulse_app.grants SET role = ${patch.role}, hide_payloads = ${patch.hidePayloads} WHERE id = ${id} RETURNING *`;
  return r ? toGrant(r) : null;
}

export async function deleteGrant(sql: Sql, id: string): Promise<Grant | null> {
  if (!isUuid(id)) return null;
  const [r] = await sql<GrantRow[]>`DELETE FROM pulse_app.grants WHERE id = ${id} RETURNING *`;
  return r ? toGrant(r) : null;
}
