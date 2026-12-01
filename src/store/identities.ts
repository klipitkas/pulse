import type { Sql, TransactionSql } from 'postgres';

/**
 * Identities link an external account (`provider` = configured provider id, or "password" / "proxy",
 * plus the provider's stable `subject`) to a Pulse user. Accounts are never linked by email: two
 * providers asserting the same address are two users until an admin decides otherwise.
 */

export interface IdentityRow {
  provider: string;
  subject: string;
  userId: string;
  username: string | null;
}

/** Identity providers Pulse uses itself; configured provider ids may not take these. */
export const RESERVED_PROVIDER_IDS = ['password', 'proxy'] as const;

type Tx = Sql | TransactionSql;

export async function findIdentity(tx: Tx, provider: string, subject: string): Promise<IdentityRow | null> {
  const [r] = await tx<{ user_id: string; username: string | null }[]>`
    SELECT user_id, username FROM pulse_app.identities WHERE provider = ${provider} AND subject = ${subject}`;
  return r ? { provider, subject, userId: r.user_id, username: r.username } : null;
}

export async function insertIdentity(tx: Tx, i: IdentityRow): Promise<void> {
  await tx`INSERT INTO pulse_app.identities (provider, subject, user_id, username)
           VALUES (${i.provider}, ${i.subject}, ${i.userId}, ${i.username})`;
}

export async function updateIdentityUsername(tx: Tx, provider: string, subject: string, username: string | null): Promise<void> {
  await tx`UPDATE pulse_app.identities SET username = ${username}
           WHERE provider = ${provider} AND subject = ${subject} AND username IS DISTINCT FROM ${username}`;
}

/** Replaces the user's groups from one provider (the claims of this login are the truth). */
export async function replaceGroups(tx: Tx, userId: string, provider: string, groups: readonly string[]): Promise<void> {
  await tx`DELETE FROM pulse_app.user_groups WHERE user_id = ${userId} AND provider = ${provider}`;
  if (groups.length) {
    await tx`INSERT INTO pulse_app.user_groups (user_id, provider, group_name)
             SELECT ${userId}, ${provider}, g FROM unnest(${[...groups]}::text[]) AS g
             ON CONFLICT DO NOTHING`;
  }
}

/** "provider:group" for every group of the user, sorted. */
export async function groupsOf(tx: Tx, userId: string): Promise<string[]> {
  const rows = await tx<{ g: string }[]>`
    SELECT provider || ':' || group_name AS g FROM pulse_app.user_groups WHERE user_id = ${userId} ORDER BY 1`;
  return rows.map((r) => r.g);
}

export { cleanGroups } from '../shared/groups.js';
