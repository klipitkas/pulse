import type { Sql } from './db.js';
import { findIdentity, groupsOf, insertIdentity, replaceGroups, updateIdentityUsername } from './identities.js';

/** A row of pulse_app.users. */
export interface UserRecord {
  id: string;
  displayName: string;
  email: string | null;
  avatarUrl: string | null;
  isAdmin: boolean;
  disabled: boolean;
  createdAt: Date;
  lastSeenAt: Date | null;
}

/** Who just signed in, as the identity source describes them. */
export interface LoginProfile {
  /** Configured provider id ("keycloak", "github"), or "password" / "proxy". */
  provider: string;
  /** Stable id at the provider (OIDC `sub`, GitHub numeric id, the proxy/admin user name). */
  subject: string;
  username: string | null;
  displayName: string;
  email: string | null;
  avatarUrl: string | null;
  /** Group names from this provider (without the "provider:" prefix); null leaves the stored ones alone. */
  groups: readonly string[] | null;
}

export interface UserStore {
  /**
   * Creates or updates the user behind (provider, subject): profile fields, the identity's username,
   * this provider's groups and last_seen_at. `makeAdmin` sets is_admin (bootstrap); it never clears it.
   * Returns the user as stored, disabled or not: the caller decides what a disabled user gets.
   */
  upsertLogin(p: LoginProfile, opts: { makeAdmin: boolean; now: Date }): Promise<UserRecord>;
  get(id: string): Promise<UserRecord | null>;
  /** "provider:group" for each of the user's groups. */
  groups(id: string): Promise<string[]>;
}

type UserRow = {
  id: string;
  display_name: string;
  email: string | null;
  avatar_url: string | null;
  is_admin: boolean;
  disabled: boolean;
  created_at: Date;
  last_seen_at: Date | null;
};

export const toUser = (r: UserRow): UserRecord => ({
  id: r.id,
  displayName: r.display_name,
  email: r.email,
  avatarUrl: r.avatar_url,
  isAdmin: r.is_admin,
  disabled: r.disabled,
  createdAt: r.created_at,
  lastSeenAt: r.last_seen_at,
});

export function pgUserStore(sql: Sql): UserStore {
  return {
    upsertLogin: (p, { makeAdmin, now }) =>
      sql.begin(async (tx) => {
        // Serialise concurrent first logins of the same identity (two tabs) so only one user is created.
        await tx`SELECT pg_advisory_xact_lock(hashtextextended(${`${p.provider}:${p.subject}`}, 0))`;
        const existing = await findIdentity(tx, p.provider, p.subject);
        let row: UserRow | undefined;
        if (existing) {
          const [current] = await tx<UserRow[]>`SELECT * FROM pulse_app.users WHERE id = ${existing.userId}`;
          if (current?.disabled) return toUser(current);
          const promote = makeAdmin && !current?.is_admin && (await tx<{ n: number }[]>`SELECT 1 AS n FROM pulse_app.users WHERE is_admin AND NOT disabled LIMIT 1`).length === 0;
          [row] = await tx<UserRow[]>`
            UPDATE pulse_app.users SET display_name = ${p.displayName}, email = ${p.email}, avatar_url = ${p.avatarUrl},
                   is_admin = is_admin OR ${promote}, last_seen_at = ${now}
            WHERE id = ${existing.userId} RETURNING *`;
          await updateIdentityUsername(tx, p.provider, p.subject, p.username);
        } else {
          [row] = await tx<UserRow[]>`
            INSERT INTO pulse_app.users (display_name, email, avatar_url, is_admin, created_at, last_seen_at)
            VALUES (${p.displayName}, ${p.email}, ${p.avatarUrl}, ${makeAdmin}, ${now}, ${now}) RETURNING *`;
          await insertIdentity(tx, { provider: p.provider, subject: p.subject, userId: row!.id, username: p.username });
        }
        if (p.groups) await replaceGroups(tx, row!.id, p.provider, p.groups);
        return toUser(row!);
      }),
    get: async (id) => {
      const [r] = await sql<UserRow[]>`SELECT * FROM pulse_app.users WHERE id = ${id}`;
      return r ? toUser(r) : null;
    },
    groups: (id) => groupsOf(sql, id),
  };
}
