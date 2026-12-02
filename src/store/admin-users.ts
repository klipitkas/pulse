// The admin UI's user queries (list with identities, groups and sessions; admin and disabled flags;
// revoking sessions). Login-time user writes live in users.ts / identities.ts / sessions.ts.
import type { TransactionSql } from 'postgres';
import type { AdminMutationResult, AdminUser } from '../authz/store.js';
import type { UserState } from '../authz/types.js';
import type { Sql } from './db.js';
import { isUuid } from './grants.js';

type Row = {
  id: string;
  display_name: string;
  email: string | null;
  is_admin: boolean;
  disabled: boolean;
  created_at: Date | null;
  last_seen_at: Date | null;
  identities: { provider: string; username: string | null }[] | null;
  groups: string[] | null;
  sessions: number;
};

const toAdminUser = (r: Row): AdminUser => ({
  id: r.id,
  displayName: r.display_name,
  email: r.email,
  isAdmin: r.is_admin,
  disabled: r.disabled,
  createdAt: r.created_at?.getTime() ?? null,
  lastSeenAt: r.last_seen_at?.getTime() ?? null,
  identities: r.identities ?? [],
  groups: r.groups ?? [],
  sessions: Number(r.sessions),
});

const select = (sql: Sql, id: string | null) => sql<Row[]>`
  SELECT u.id, u.display_name, u.email, u.is_admin, u.disabled, u.created_at, u.last_seen_at,
    (SELECT json_agg(json_build_object('provider', i.provider, 'username', i.username) ORDER BY i.provider)
       FROM pulse_app.identities i WHERE i.user_id = u.id) AS identities,
    (SELECT array_agg(g.provider || ':' || g.group_name ORDER BY g.provider, g.group_name)
       FROM pulse_app.user_groups g WHERE g.user_id = u.id) AS groups,
    (SELECT count(*)::int FROM pulse_app.sessions s WHERE s.user_id = u.id AND s.expires_at > now()) AS sessions
  FROM pulse_app.users u
  WHERE ${id}::uuid IS NULL OR u.id = ${id}::uuid
  ORDER BY lower(u.display_name), u.id`;

export async function listUsers(sql: Sql): Promise<AdminUser[]> {
  return (await select(sql, null)).map(toAdminUser);
}

export async function getAdminUser(sql: Sql, id: string): Promise<AdminUser | null> {
  if (!isUuid(id)) return null;
  const [r] = await select(sql, id);
  return r ? toAdminUser(r) : null;
}

export async function userState(sql: Sql, id: string): Promise<UserState | null> {
  if (!isUuid(id)) return null;
  const [r] = await sql<{ is_admin: boolean; disabled: boolean }[]>`SELECT is_admin, disabled FROM pulse_app.users WHERE id = ${id}`;
  return r ? { isAdmin: r.is_admin, disabled: r.disabled } : null;
}

/**
 * Serializes admin/disable transitions so two active admins can't concurrently demote or disable
 * each other and leave zero active admins.
 */
async function guardAdminMutation(tx: TransactionSql, targetId: string, removesActiveAdmin: boolean, actorId: string | null): Promise<AdminMutationResult> {
  await tx`SELECT pg_advisory_xact_lock(hashtext('pulse_app:admins'))`;
  if (actorId !== null) {
    if (!isUuid(actorId)) return 'not-admin';
    const [actor] = await tx<{ is_admin: boolean; disabled: boolean }[]>`
      SELECT is_admin, disabled FROM pulse_app.users WHERE id = ${actorId}`;
    if (!actor || !actor.is_admin || actor.disabled) return 'not-admin';
  }
  if (removesActiveAdmin) {
    const [target] = await tx<{ is_admin: boolean; disabled: boolean }[]>`
      SELECT is_admin, disabled FROM pulse_app.users WHERE id = ${targetId}`;
    if (target && target.is_admin && !target.disabled) {
      const [other] = await tx<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pulse_app.users
        WHERE is_admin AND NOT disabled AND id <> ${targetId}`;
      if (!other || other.n === 0) return 'last-admin';
    }
  }
  return 'ok';
}

export async function setAdmin(sql: Sql, id: string, isAdmin: boolean, actorId?: string | null): Promise<AdminMutationResult> {
  if (!isUuid(id)) return 'ok';
  if (actorId === undefined) {
    await sql`UPDATE pulse_app.users SET is_admin = ${isAdmin} WHERE id = ${id}`;
    return 'ok';
  }
  return sql.begin(async (tx) => {
    const check = await guardAdminMutation(tx, id, !isAdmin, actorId);
    if (check !== 'ok') return check;
    await tx`UPDATE pulse_app.users SET is_admin = ${isAdmin} WHERE id = ${id}`;
    return 'ok';
  });
}

export async function setDisabled(sql: Sql, id: string, disabled: boolean, actorId?: string | null): Promise<AdminMutationResult> {
  if (!isUuid(id)) return 'ok';
  return sql.begin(async (tx) => {
    if (actorId !== undefined) {
      const check = await guardAdminMutation(tx, id, disabled, actorId);
      if (check !== 'ok') return check;
    }
    await tx`UPDATE pulse_app.users SET disabled = ${disabled} WHERE id = ${id}`;
    if (disabled) await tx`DELETE FROM pulse_app.sessions WHERE user_id = ${id}`;
    return 'ok';
  });
}

export async function revokeSessions(sql: Sql, id: string): Promise<number> {
  if (!isUuid(id)) return 0;
  return sql.begin(async (tx) => {
    // Lock the user row to serialize with pgSessionStore.create()'s FOR SHARE check.
    await tx`SELECT 1 FROM pulse_app.users WHERE id = ${id} FOR UPDATE`;
    const r = await tx`DELETE FROM pulse_app.sessions WHERE user_id = ${id}`;
    return r.count;
  });
}

/** Every "provider:group" seen at a login, for the subject picker. */
export async function knownGroups(sql: Sql): Promise<string[]> {
  const rows = await sql<{ g: string }[]>`SELECT DISTINCT provider || ':' || group_name AS g FROM pulse_app.user_groups ORDER BY 1`;
  return rows.map((r) => r.g);
}
