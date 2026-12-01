// The admin UI's user queries (list with identities, groups and sessions; admin and disabled flags;
// revoking sessions). Login-time user writes live in users.ts / identities.ts / sessions.ts.
import type { AdminUser } from '../authz/store.js';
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

export async function setAdmin(sql: Sql, id: string, isAdmin: boolean): Promise<void> {
  if (isUuid(id)) await sql`UPDATE pulse_app.users SET is_admin = ${isAdmin} WHERE id = ${id}`;
}

export async function setDisabled(sql: Sql, id: string, disabled: boolean): Promise<void> {
  if (!isUuid(id)) return;
  await sql.begin(async (tx) => {
    await tx`UPDATE pulse_app.users SET disabled = ${disabled} WHERE id = ${id}`;
    if (disabled) await tx`DELETE FROM pulse_app.sessions WHERE user_id = ${id}`;
  });
}

export async function revokeSessions(sql: Sql, id: string): Promise<number> {
  if (!isUuid(id)) return 0;
  const r = await sql`DELETE FROM pulse_app.sessions WHERE user_id = ${id}`;
  return r.count;
}

/** Every "provider:group" seen at a login, for the subject picker. */
export async function knownGroups(sql: Sql): Promise<string[]> {
  const rows = await sql<{ g: string }[]>`SELECT DISTINCT provider || ':' || group_name AS g FROM pulse_app.user_groups ORDER BY 1`;
  return rows.map((r) => r.g);
}
