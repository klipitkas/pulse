import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isBootstrapAdmin, parseAdmins } from '../auth/bootstrap.js';
import { connectPulseDb, pgStore, type PulseStore, type Sql } from './db.js';
import { cleanGroups } from './identities.js';
import { memoryStore } from './memory.js';
import { migrate, MIGRATIONS } from './migrations.js';
import { sessionId } from './sessions.js';

/**
 * Store semantics, run against both the in-memory store and (when the compose Postgres is up) the
 * real one on database pulse_app_test, which these tests wipe. PULSE_TEST_DATABASE_URL overrides it.
 */
const URL = process.env.PULSE_TEST_DATABASE_URL ?? 'postgres://pulse_app:pulse_app_dev@localhost:5433/pulse_app_test';

async function reachable(): Promise<boolean> {
  const sql = postgres(URL, { max: 1, connect_timeout: 2, onnotice: () => undefined });
  try {
    await sql`SELECT 1`;
    return true;
  } catch {
    return false;
  } finally {
    await sql.end({ timeout: 1 });
  }
}
const pgUp = await reachable();

const T0 = new Date(Date.UTC(2026, 11, 1, 12));
const at = (ms: number) => new Date(T0.getTime() + ms);
const H = 3_600_000;
const profile = (over: Partial<Parameters<PulseStore['users']['upsertLogin']>[0]> = {}) => ({
  provider: 'keycloak',
  subject: 'sub-alice',
  username: 'alice',
  displayName: 'Alice',
  email: 'alice@example.com',
  avatarUrl: null,
  groups: ['ops'],
  ...over,
});

function storeSuite(name: string, make: () => Promise<{ store: PulseStore; sql?: Sql }>) {
  describe(name, () => {
    let store: PulseStore;
    let sql: Sql | undefined;
    beforeAll(async () => {
      ({ store, sql } = await make());
    });

    it('upserts by (provider, subject): one user, refreshed profile and groups, admin never cleared', async () => {
      const a = await store.users.upsertLogin(profile(), { makeAdmin: false, now: T0 });
      expect(a).toMatchObject({ displayName: 'Alice', isAdmin: false, disabled: false });
      expect(await store.users.groups(a.id)).toEqual(['keycloak:ops']);

      const b = await store.users.upsertLogin(profile({ displayName: 'Alice A.', groups: ['ops', 'sre'] }), { makeAdmin: true, now: at(1000) });
      expect(b.id).toBe(a.id);
      expect(b).toMatchObject({ displayName: 'Alice A.', isAdmin: true });
      expect(await store.users.groups(a.id)).toEqual(['keycloak:ops', 'keycloak:sre']);

      const c = await store.users.upsertLogin(profile({ groups: [] }), { makeAdmin: false, now: at(2000) });
      expect(c.isAdmin).toBe(true);
      expect(await store.users.groups(a.id)).toEqual([]);

      // Same email from another provider: a different user (no linking by email).
      const other = await store.users.upsertLogin(profile({ provider: 'github', subject: '42', groups: ['acme'] }), { makeAdmin: false, now: T0 });
      expect(other.id).not.toBe(a.id);
      // groups: null leaves stored groups alone.
      await store.users.upsertLogin(profile({ provider: 'github', subject: '42', groups: null }), { makeAdmin: false, now: T0 });
      expect(await store.users.groups(other.id)).toEqual(['github:acme']);
    });

    it('sessions: create, slide on activity, idle and absolute expiry, revoke', async () => {
      const u = await store.users.upsertLogin(profile({ subject: 'sub-s' }), { makeAdmin: false, now: T0 });
      const token = (await store.sessions.create(u.id, { provider: 'keycloak', ip: '127.0.0.1', userAgent: 'test' }, T0))!;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);

      const r1 = await store.sessions.resolve(token, at(1000));
      expect(r1).toMatchObject({ provider: 'keycloak', user: { id: u.id }, groups: ['keycloak:ops'] });
      expect(r1!.expiresAt.getTime()).toBe(at(12 * H).getTime()); // not slid within the first minute

      // 11 h later: still valid, and slides to now + 12 h.
      const r2 = await store.sessions.resolve(token, at(11 * H));
      expect(r2!.expiresAt.getTime()).toBe(at(23 * H).getTime());
      // 12 h idle after that: gone.
      expect(await store.sessions.resolve(token, at(23 * H + 1))).toBeNull();

      // Absolute limit: active every 11 h, still out at 7 days.
      const t2 = (await store.sessions.create(u.id, {}, T0))!;
      for (let h = 11; h < 7 * 24; h += 11) expect(await store.sessions.resolve(t2, at(h * H))).not.toBeNull();
      expect(await store.sessions.resolve(t2, at(7 * 24 * H))).toBeNull();

      const t3 = (await store.sessions.create(u.id, {}, T0))!;
      await store.sessions.revoke(t3);
      expect(await store.sessions.resolve(t3, at(1000))).toBeNull();

      expect(await store.sessions.resolve('not-a-token', T0)).toBeNull();
      expect(await store.sessions.resolve('A'.repeat(43), T0)).toBeNull();
    });

    it('a disabled user is signed out at once and cannot create new sessions; revokeUser ends every session; prune drops expired rows', async () => {
      const u = await store.users.upsertLogin(profile({ subject: 'sub-d' }), { makeAdmin: false, now: T0 });
      const t1 = (await store.sessions.create(u.id, {}, T0))!;
      const t2 = (await store.sessions.create(u.id, {}, T0))!;
      expect(await store.sessions.resolve(t1, at(1000))).not.toBeNull();

      if (sql) await sql`UPDATE pulse_app.users SET disabled = true WHERE id = ${u.id}`;
      else (store as ReturnType<typeof memoryStore>).usersById.get(u.id)!.disabled = true;
      expect(await store.sessions.resolve(t1, at(2000))).toBeNull();
      // Disabled users cannot have new sessions created (prevents login-vs-disable race).
      expect(await store.sessions.create(u.id, {}, T0)).toBeNull();
      // Re-login returns the user as disabled without mutating stored profile/admin state.
      const re = await store.users.upsertLogin(profile({ subject: 'sub-d', displayName: 'Changed', email: 'new@example.com' }), { makeAdmin: true, now: at(5000) });
      expect(re).toMatchObject({ disabled: true, displayName: 'Alice', isAdmin: false });

      expect(await store.sessions.revokeUser(u.id)).toBe(2);
      expect(await store.sessions.resolve(t2, at(3000))).toBeNull();

      // Re-enable to verify prune drops expired rows.
      if (sql) await sql`UPDATE pulse_app.users SET disabled = false WHERE id = ${u.id}`;
      else (store as ReturnType<typeof memoryStore>).usersById.get(u.id)!.disabled = false;
      const old = (await store.sessions.create(u.id, {}, T0))!;
      expect(await store.sessions.prune(at(13 * H))).toBeGreaterThanOrEqual(1);
      expect(await store.sessions.resolve(old, at(1000))).toBeNull();
    });
  });
}

storeSuite('memory store', async () => ({ store: memoryStore() }));

describe.skipIf(!pgUp)('postgres store (pulse_app_test)', () => {
  let sql: Sql;
  beforeAll(async () => {
    sql = connectPulseDb(URL);
    await sql.unsafe('DROP SCHEMA IF EXISTS pulse_app CASCADE');
  });
  afterAll(async () => {
    await sql?.end({ timeout: 1 });
  });

  it('migrations create exactly the contract tables, and are idempotent (also concurrently)', async () => {
    const applied = await Promise.all([migrate(sql), migrate(sql), migrate(sql)]);
    expect(applied.flat()).toEqual(MIGRATIONS.map((m) => m.version));
    expect(await migrate(sql)).toEqual([]);
    const tables = await sql<{ t: string }[]>`SELECT table_name AS t FROM information_schema.tables WHERE table_schema = 'pulse_app' ORDER BY 1`;
    expect(tables.map((r) => r.t)).toEqual(['admin_audit', 'grants', 'identities', 'schema_migrations', 'sessions', 'user_groups', 'users']);
  });

  it('migration 2 renames viewer/operator grants to read/write', async () => {
    await sql.unsafe('DROP SCHEMA pulse_app CASCADE');
    await migrate(sql, MIGRATIONS.filter((m) => m.version === 1));
    await sql`INSERT INTO pulse_app.grants (app_id, subject_type, subject, role) VALUES ('a', 'everyone', NULL, 'viewer'), ('b', 'everyone', NULL, 'operator')`;
    expect(await migrate(sql)).toEqual([2]);
    expect((await sql<{ role: string }[]>`SELECT role FROM pulse_app.grants ORDER BY app_id`).map((r) => r.role)).toEqual(['read', 'write']);
    await expect(sql`INSERT INTO pulse_app.grants (app_id, subject_type, subject, role) VALUES ('c', 'everyone', NULL, 'viewer')`).rejects.toThrow(/grants_role_check/);
    await sql`DELETE FROM pulse_app.grants`;
  });

  it('grants: one row per (app, subject), "everyone" included', async () => {
    await sql`INSERT INTO pulse_app.grants (app_id, subject_type, subject, role) VALUES ('a', 'everyone', NULL, 'read')`;
    await expect(sql`INSERT INTO pulse_app.grants (app_id, subject_type, subject, role) VALUES ('a', 'everyone', NULL, 'write')`).rejects.toThrow(/grants_app_subject_key/);
    await expect(sql`INSERT INTO pulse_app.grants (app_id, subject_type, subject, role) VALUES ('a', 'group', NULL, 'read')`).rejects.toThrow(/grants_subject_present/);
    await sql`DELETE FROM pulse_app.grants`;
  });

  it('stores only the hash of the session token', async () => {
    const store = pgStore(sql);
    const u = await store.users.upsertLogin(profile({ subject: 'sub-h' }), { makeAdmin: false, now: T0 });
    const token = (await store.sessions.create(u.id, {}, T0))!;
    const rows = await sql<{ id: string }[]>`SELECT id FROM pulse_app.sessions WHERE user_id = ${u.id}`;
    expect(rows.map((r) => r.id)).toEqual([sessionId(token)]);
    expect(rows[0]!.id).not.toBe(token);
  });

  storeSuite('postgres store', async () => {
    await migrate(sql);
    return { store: pgStore(sql), sql };
  });
});

describe('bootstrap admins (PULSE_ADMINS)', () => {
  const admins = parseAdmins(' keycloak:Alice , Boss@Example.com,octocat,,');
  it('parses and lowercases', () => expect(admins).toEqual(['keycloak:alice', 'boss@example.com', 'octocat']));
  it('provider:sub:<id>, provider:email, provider:username, verified email, GitHub login', () => {
    expect(isBootstrapAdmin(admins, { provider: 'keycloak', providerType: 'oidc', username: 'ALICE', email: null })).toBe(true);
    expect(isBootstrapAdmin(admins, { provider: 'gitlab', providerType: 'oidc', username: 'alice', email: null })).toBe(false);
    expect(isBootstrapAdmin(admins, { provider: 'gitlab', providerType: 'oidc', username: 'x', email: 'boss@example.com' })).toBe(true);
    expect(isBootstrapAdmin(admins, { provider: 'github', providerType: 'github', username: 'OctoCat', email: null })).toBe(true);
    // A bare name is a GitHub login only, not any provider's username.
    expect(isBootstrapAdmin(admins, { provider: 'keycloak', providerType: 'oidc', username: 'octocat', email: null })).toBe(false);
    expect(isBootstrapAdmin([], { provider: 'github', providerType: 'github', username: 'octocat', email: null })).toBe(false);
    // Immutable provider:sub:<id> and provider-scoped email.
    const scoped = parseAdmins('keycloak:sub:u-42, github:ops@example.com');
    expect(isBootstrapAdmin(scoped, { provider: 'keycloak', providerType: 'oidc', subject: 'u-42', username: 'renamed', email: null })).toBe(true);
    expect(isBootstrapAdmin(scoped, { provider: 'keycloak', providerType: 'oidc', subject: 'u-99', username: 'sub:u-42', email: null })).toBe(false);
    expect(isBootstrapAdmin(scoped, { provider: 'github', providerType: 'github', subject: '1', username: 'x', email: 'ops@example.com' })).toBe(true);
    expect(isBootstrapAdmin(scoped, { provider: 'keycloak', providerType: 'oidc', subject: '1', username: 'x', email: 'ops@example.com' })).toBe(false);
  });
});

describe('cleanGroups', () => {
  it('keeps strings, strips a leading slash, dedupes, drops junk', () => {
    expect(cleanGroups(['/ops', 'ops', 'a/b', 3, '', ' x ', 'bad\u0000'])).toEqual(['ops', 'a/b', 'x']);
    expect(cleanGroups('solo')).toEqual(['solo']);
    expect(cleanGroups(undefined)).toEqual([]);
  });
});
