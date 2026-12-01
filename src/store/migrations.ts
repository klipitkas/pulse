import type { Sql } from './db.js';

/**
 * Versioned migrations for schema `pulse_app`. Append only: never edit a shipped
 * migration, add a new version. `migrate()` runs at startup; it is idempotent (each version is recorded in
 * `pulse_app.schema_migrations` and every statement is IF NOT EXISTS too) and safe with several instances
 * starting at once (a transaction-scoped advisory lock serialises them).
 */

export interface Migration {
  version: number;
  name: string;
  sql: string;
}

export const MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    name: 'identity, sessions, grants, admin audit',
    sql: `
CREATE TABLE IF NOT EXISTS pulse_app.users (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  display_name  text NOT NULL,
  email         text,
  avatar_url    text,
  is_admin      boolean NOT NULL DEFAULT false,
  disabled      boolean NOT NULL DEFAULT false,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz
);

CREATE TABLE IF NOT EXISTS pulse_app.identities (
  provider  text NOT NULL,
  subject   text NOT NULL,
  user_id   uuid NOT NULL REFERENCES pulse_app.users(id) ON DELETE CASCADE,
  username  text,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX IF NOT EXISTS identities_user_idx ON pulse_app.identities (user_id);

CREATE TABLE IF NOT EXISTS pulse_app.user_groups (
  user_id     uuid NOT NULL REFERENCES pulse_app.users(id) ON DELETE CASCADE,
  provider    text NOT NULL,
  group_name  text NOT NULL,
  PRIMARY KEY (user_id, provider, group_name)
);
CREATE INDEX IF NOT EXISTS user_groups_group_idx ON pulse_app.user_groups (provider, group_name);

CREATE TABLE IF NOT EXISTS pulse_app.grants (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id         text NOT NULL,
  subject_type   text NOT NULL CHECK (subject_type IN ('user', 'group', 'everyone')),
  subject        text,
  role           text NOT NULL CHECK (role IN ('viewer', 'operator')),
  hide_payloads  boolean NOT NULL DEFAULT false,
  created_by     uuid REFERENCES pulse_app.users(id) ON DELETE SET NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT grants_subject_present CHECK ((subject_type = 'everyone') = (subject IS NULL)),
  CONSTRAINT grants_app_subject_key UNIQUE NULLS NOT DISTINCT (app_id, subject_type, subject)
);

CREATE TABLE IF NOT EXISTS pulse_app.sessions (
  id            text PRIMARY KEY,
  user_id       uuid NOT NULL REFERENCES pulse_app.users(id) ON DELETE CASCADE,
  provider      text,
  created_at    timestamptz NOT NULL,
  last_seen_at  timestamptz NOT NULL,
  expires_at    timestamptz NOT NULL,
  ip            text,
  user_agent    text
);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON pulse_app.sessions (user_id);
CREATE INDEX IF NOT EXISTS sessions_expires_idx ON pulse_app.sessions (expires_at);

CREATE TABLE IF NOT EXISTS pulse_app.admin_audit (
  id      bigserial PRIMARY KEY,
  at      timestamptz NOT NULL DEFAULT now(),
  actor   uuid,
  action  text NOT NULL,
  target  jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS admin_audit_at_idx ON pulse_app.admin_audit (at DESC);
`,
  },
  {
    version: 2,
    name: 'roles viewer/operator renamed to read/write',
    // Same meaning: read = see the app; write = read + cancel/resume/fork. Old admin_audit rows keep the old names.
    sql: `
ALTER TABLE pulse_app.grants DROP CONSTRAINT IF EXISTS grants_role_check;
UPDATE pulse_app.grants SET role = CASE role WHEN 'viewer' THEN 'read' ELSE 'write' END WHERE role IN ('viewer', 'operator');
ALTER TABLE pulse_app.grants ADD CONSTRAINT grants_role_check CHECK (role IN ('read', 'write'));
`,
  },
];

/** Arbitrary constant for pg_advisory_xact_lock ("pulse" + 1). */
const LOCK_KEY = 0x70756c7365 + 1;

/** Applies the pending migrations; returns the versions applied now (empty when up to date). */
export async function migrate(sql: Sql, migrations: readonly Migration[] = MIGRATIONS): Promise<number[]> {
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${LOCK_KEY})`;
    // CREATE SCHEMA needs CREATE on the database even with IF NOT EXISTS, so only when it's missing
    // (a DBA may pre-create the schema owned by Pulse's role instead).
    const [ns] = await tx<{ ok: boolean }[]>`SELECT to_regnamespace('pulse_app') IS NOT NULL AS ok`;
    if (!ns?.ok) await tx.unsafe('CREATE SCHEMA pulse_app');
    await tx.unsafe(
      'CREATE TABLE IF NOT EXISTS pulse_app.schema_migrations (version integer PRIMARY KEY, name text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())',
    );
    const done = new Set((await tx<{ version: number }[]>`SELECT version FROM pulse_app.schema_migrations`).map((r) => r.version));
    const applied: number[] = [];
    for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
      if (done.has(m.version)) continue;
      await tx.unsafe(m.sql);
      await tx`INSERT INTO pulse_app.schema_migrations (version, name) VALUES (${m.version}, ${m.name})`;
      applied.push(m.version);
    }
    return applied;
  });
}
