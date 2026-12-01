// Authorization against a real Pulse database (schema pulse_app): the Postgres AuthzStore, the
// effective-permission rule over stored grants and users, and admin changes written to admin_audit.
// Uses its own database (pulse_app_authz_test, created here as the superuser and owned by pulse_app),
// so it never races the identity tests that wipe pulse_app_test.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAuthz } from '../../src/authz/index.js';
import { pgAuthzStore } from '../../src/authz/pg-store.js';
import { migrate } from '../../src/store/migrations.js';
import { PG_HOST, PG_PORT, adminUrl, unreachableReason } from './env.js';

const DB = 'pulse_app_authz_test';
const URL = process.env.PULSE_AUTHZ_TEST_DATABASE_URL ?? `postgres://pulse_app:pulse_app_dev@${PG_HOST}:${PG_PORT}/${DB}`;

const reason = await unreachableReason(adminUrl('postgres'));
if (reason) console.warn(`[authz integration] skipped: ${reason}`);

describe.skipIf(Boolean(reason))('authz on the Pulse database', () => {
  let sql: postgres.Sql;
  const ids: Record<string, string> = {};

  beforeAll(async () => {
    const su = postgres(adminUrl('postgres'), { max: 1, onnotice: () => undefined });
    const [exists] = await su<{ ok: boolean }[]>`SELECT EXISTS (SELECT FROM pg_database WHERE datname = ${DB}) AS ok`;
    if (!exists?.ok) await su.unsafe(`CREATE DATABASE ${DB} OWNER pulse_app`);
    await su.end();
    sql = postgres(URL, { max: 2, onnotice: () => undefined });
    await sql.unsafe('DROP SCHEMA IF EXISTS pulse_app CASCADE');
    await migrate(sql);
    for (const [name, admin, groups] of [
      ['alice', true, ['ops']],
      ['bob', false, ['viewers']],
      ['carol', false, []],
    ] as const) {
      const [u] = await sql<{ id: string }[]>`INSERT INTO pulse_app.users (display_name, email, is_admin, last_seen_at) VALUES (${name}, ${`${name}@example.com`}, ${admin}, now()) RETURNING id`;
      ids[name] = u!.id;
      await sql`INSERT INTO pulse_app.identities (provider, subject, user_id, username) VALUES ('keycloak', ${`sub-${name}`}, ${u!.id}, ${name})`;
      for (const g of groups) await sql`INSERT INTO pulse_app.user_groups (user_id, provider, group_name) VALUES (${u!.id}, 'keycloak', ${g})`;
      await sql`INSERT INTO pulse_app.sessions (id, user_id, created_at, last_seen_at, expires_at) VALUES (${`s-${name}`}, ${u!.id}, now(), now(), now() + interval '1 day')`;
    }
  });

  afterAll(async () => {
    await sql?.end({ timeout: 1 });
  });

  it('stores grants, one per (app, subject), and decides from them', async () => {
    const store = pgAuthzStore(sql);
    const authz = createAuthz(store, () => ['storefront', 'billing', 'ledger']);
    await store.putGrant({ appId: 'storefront', subjectType: 'group', subject: 'keycloak:ops', role: 'write', hidePayloads: false }, ids.alice!);
    await store.putGrant({ appId: 'storefront', subjectType: 'group', subject: 'keycloak:viewers', role: 'read', hidePayloads: true }, ids.alice!);
    await store.putGrant({ appId: 'billing', subjectType: 'group', subject: 'keycloak:viewers', role: 'read', hidePayloads: true }, ids.alice!);
    const again = await store.putGrant({ appId: 'billing', subjectType: 'group', subject: 'keycloak:viewers', role: 'read', hidePayloads: false }, ids.alice!);
    expect(again.before).toMatchObject({ hidePayloads: true });
    await store.putGrant({ appId: 'ledger', subjectType: 'everyone', subject: null, role: 'read', hidePayloads: false }, null);
    const dup = await store.putGrant({ appId: 'ledger', subjectType: 'everyone', subject: null, role: 'write', hidePayloads: false }, null);
    expect(dup.before).not.toBeNull(); // NULLS NOT DISTINCT: still one "everyone" grant per app
    expect(await store.grantsFor('ledger')).toHaveLength(1);
    expect(await store.grantsFor('billing')).toHaveLength(1);

    const bob = { userId: ids.bob!, isAdmin: false, groups: ['keycloak:viewers'] };
    expect(await authz.accessFor(bob, 'storefront')).toEqual({ role: 'read', hidePayloads: true });
    expect(await authz.accessFor(bob, 'billing')).toEqual({ role: 'read', hidePayloads: false });
    expect(await authz.accessFor(bob, 'ledger')).toEqual({ role: 'write', hidePayloads: false });
    expect(await authz.visibleApps({ userId: ids.carol!, isAdmin: false, groups: [] })).toEqual(['ledger']);
    expect(await authz.isAdmin({ userId: ids.alice!, isAdmin: false, groups: [] })).toBe(true); // stored flag
  });

  it('lists users with identities, groups and sessions; disables and revokes', async () => {
    const store = pgAuthzStore(sql);
    const users = await store.listUsers();
    expect(users.map((u) => u.displayName)).toEqual(['alice', 'bob', 'carol']);
    const bob = users.find((u) => u.displayName === 'bob')!;
    expect(bob).toMatchObject({ email: 'bob@example.com', isAdmin: false, disabled: false, groups: ['keycloak:viewers'], identities: [{ provider: 'keycloak', username: 'bob' }], sessions: 1 });
    expect(await store.knownGroups()).toEqual(['keycloak:ops', 'keycloak:viewers']);

    await store.setDisabled(bob.id, true);
    expect(await store.userState(bob.id)).toEqual({ isAdmin: false, disabled: true });
    expect((await store.getUser(bob.id))!.sessions).toBe(0); // disabling signs out
    const authz = createAuthz(store, () => ['ledger']);
    expect(await authz.visibleApps({ userId: bob.id, isAdmin: false, groups: [] })).toEqual([]);
    await store.setDisabled(bob.id, false);

    expect(await store.revokeSessions(ids.carol!)).toBe(1);
    expect(await store.revokeSessions(ids.carol!)).toBe(0);
    expect(await store.getUser('not-a-uuid')).toBeNull();
  });

  it('writes and pages admin_audit, newest first, with actor names', async () => {
    const store = pgAuthzStore(sql);
    await store.audit(ids.alice!, 'user.make_admin', { userId: ids.bob, name: 'bob' });
    await store.audit(ids.alice!, 'grant.delete', { appId: 'ledger', subjectType: 'everyone' });
    await store.audit(null, 'user.enable', { userId: ids.carol, name: 'carol' });
    const page1 = await store.listAudit({ limit: 2 });
    expect(page1.map((r) => r.action)).toEqual(['user.enable', 'grant.delete']);
    expect(page1[1]).toMatchObject({ actor: ids.alice, actorName: 'alice', target: { appId: 'ledger' } });
    const page2 = await store.listAudit({ limit: 2, before: page1[1]!.id });
    expect(page2.map((r) => r.action)).toEqual(['user.make_admin']);
  });

  it('updates and deletes grants by id', async () => {
    const store = pgAuthzStore(sql);
    const [g] = await store.grantsFor('storefront');
    const up = await store.updateGrant(g!.id, { role: 'read', hidePayloads: true });
    expect(up).toMatchObject({ id: g!.id, role: 'read', hidePayloads: true });
    expect(await store.deleteGrant(g!.id)).toMatchObject({ id: g!.id });
    expect(await store.getGrant(g!.id)).toBeNull();
    expect(await store.deleteGrant('nope')).toBeNull();
  });
});
