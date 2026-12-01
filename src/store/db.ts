import postgres, { type Sql } from 'postgres';
import type { SessionPolicy } from '../auth/session.js';
import { migrate } from './migrations.js';
import { pgSessionStore, type SessionStore } from './sessions.js';
import { pgUserStore, type UserStore } from './users.js';

/**
 * Pulse's own database (PULSE_DATABASE_URL): users, identities, groups, sessions, grants and the admin
 * audit trail, in schema `pulse_app` (src/store/migrations.ts). Read/write, its own
 * role, and its own small pool, separate from the read-only pools of the apps' system databases.
 */

export type { Sql };

export const PULSE_SCHEMA = 'pulse_app';

export interface PulseDbOptions {
  maxConnections?: number;
  /** statement_timeout, ms. */
  queryTimeoutMs?: number;
}

export function connectPulseDb(url: string, opts: PulseDbOptions = {}): Sql {
  return postgres(url, {
    max: opts.maxConnections ?? 5,
    idle_timeout: 60,
    connect_timeout: 10,
    onnotice: () => undefined,
    connection: { application_name: 'pulse-app', statement_timeout: opts.queryTimeoutMs ?? 10_000 },
  });
}

/**
 * What the rest of Pulse uses of its database. `sql` is absent for the in-memory store (tests); the
 * authorization layer (src/store/grants.ts) queries `sql` directly.
 */
export interface PulseStore {
  users: UserStore;
  sessions: SessionStore;
  sql?: Sql;
  ping(): Promise<void>;
  close(): Promise<void>;
}

/** Connects, runs the migrations, and returns the store. Throws (startup fails) when the DB is unusable. */
export async function openPulseStore(url: string, opts: PulseDbOptions & { policy?: SessionPolicy } = {}): Promise<PulseStore & { sql: Sql; migrated: number[] }> {
  const sql = connectPulseDb(url, opts);
  let migrated: number[];
  try {
    migrated = await migrate(sql);
  } catch (err) {
    await sql.end({ timeout: 1 }).catch(() => undefined);
    throw err;
  }
  return { sql, migrated, ...pgStore(sql, opts.policy), close: () => sql.end({ timeout: 5 }) };
}

/** The Postgres-backed stores over an existing pool (no migration). */
export function pgStore(sql: Sql, policy?: SessionPolicy): PulseStore {
  return {
    sql,
    users: pgUserStore(sql),
    sessions: pgSessionStore(sql, policy),
    ping: async () => {
      await sql`SELECT 1`;
    },
    close: () => sql.end({ timeout: 5 }),
  };
}
