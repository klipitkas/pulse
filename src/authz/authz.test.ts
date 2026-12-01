import { describe, expect, it } from 'vitest';
import { explainAccess } from './explain.js';
import { createAuthz, effectiveAccess, type AuthzPrincipal, type Grant, type Role } from './index.js';
import { MemoryAuthzStore } from './memory-store.js';
import { asAuthzPrincipal } from './types.js';

type G = Pick<Grant, 'subjectType' | 'subject' | 'role' | 'hidePayloads'>;
const user = (id: string, role: Role, hide = false): G => ({ subjectType: 'user', subject: id, role, hidePayloads: hide });
const group = (g: string, role: Role, hide = false): G => ({ subjectType: 'group', subject: g, role, hidePayloads: hide });
const everyone = (role: Role, hide = false): G => ({ subjectType: 'everyone', subject: null, role, hidePayloads: hide });

const ALICE: AuthzPrincipal = { userId: 'u-alice', isAdmin: false, groups: ['kc:ops', 'kc:viewers'] };

describe('effective permission rule', () => {
  it('no applicable grant means no access', () => {
    expect(effectiveAccess([], ALICE)).toBeNull();
    expect(effectiveAccess([user('u-bob', 'write'), group('kc:other', 'read')], ALICE)).toBeNull();
    // a user grant never matches a principal without a user id
    expect(effectiveAccess([user('u-alice', 'write')], { ...ALICE, userId: null })).toBeNull();
  });

  // Every combination of the three subject kinds (absent / viewer / operator, hide on or off).
  const kinds = ['user', 'group', 'everyone'] as const;
  const options: (G | null)[][] = kinds.map((k) => {
    const mk = (role: Role, hide: boolean): G => (k === 'user' ? user('u-alice', role, hide) : k === 'group' ? group('kc:ops', role, hide) : everyone(role, hide));
    return [null, mk('read', false), mk('read', true), mk('write', false), mk('write', true)];
  });
  const combos: G[][] = [];
  for (const a of options[0]!) for (const b of options[1]!) for (const c of options[2]!) combos.push([a, b, c].filter((x): x is G => x !== null));

  it.each(combos.map((c) => [c.map((g) => `${g.subjectType}:${g.role}${g.hidePayloads ? '+hide' : ''}`).join(' ') || '(none)', c] as const))('%s', (_label, grants) => {
    const got = effectiveAccess(grants, ALICE);
    if (grants.length === 0) return expect(got).toBeNull();
    const best: Role = grants.some((g) => g.role === 'write') ? 'write' : 'read';
    const hide = grants.filter((g) => g.role === best).every((g) => g.hidePayloads);
    expect(got).toEqual({ role: best, hidePayloads: hide });
  });

  it('the most permissive grant wins: a visible grant at the top role beats hidden ones', () => {
    expect(effectiveAccess([group('kc:viewers', 'read', true), everyone('read', false)], ALICE)).toEqual({ role: 'read', hidePayloads: false });
    // a lower role with visible payloads doesn't lift the hide of a higher role
    expect(effectiveAccess([group('kc:ops', 'write', true), everyone('read', false)], ALICE)).toEqual({ role: 'write', hidePayloads: true });
    // two groups of the same user
    expect(effectiveAccess([group('kc:ops', 'read', true), group('kc:viewers', 'read', true)], ALICE)).toEqual({ role: 'read', hidePayloads: true });
  });

  it('admin is operator with payloads; disabled is nothing', () => {
    const hidden = [user('u-alice', 'read', true)];
    expect(effectiveAccess(hidden, { ...ALICE, isAdmin: true })).toEqual({ role: 'write', hidePayloads: false });
    expect(effectiveAccess([], { ...ALICE, isAdmin: true })).toEqual({ role: 'write', hidePayloads: false });
    expect(effectiveAccess(hidden, ALICE, { isAdmin: true, disabled: false })).toEqual({ role: 'write', hidePayloads: false });
    expect(effectiveAccess([everyone('write')], ALICE, { isAdmin: false, disabled: true })).toBeNull();
    expect(effectiveAccess([], ALICE, { isAdmin: true, disabled: true })).toBeNull();
    // the stored flag wins over the session's copy
    expect(effectiveAccess([], { ...ALICE, isAdmin: true }, { isAdmin: false, disabled: false })).toBeNull();
  });

  it('explains which grants decide', () => {
    const grants = [group('kc:ops', 'write', true), everyone('read'), user('u-alice', 'write', false)].map((g, i) => ({ ...g, id: String(i), appId: 'a' }));
    const e = explainAccess(grants, ALICE);
    expect(e.access).toEqual({ role: 'write', hidePayloads: false });
    expect(e.because.map((g) => g.id)).toEqual(['0', '2']);
    expect(e.outranked.map((g) => g.id)).toEqual(['1']);
    expect(explainAccess(grants, ALICE, { isAdmin: false, disabled: true }).basis).toBe('disabled');
    expect(explainAccess([], { ...ALICE, isAdmin: true }).basis).toBe('admin');
  });

  it('reads both Principal shapes', () => {
    expect(asAuthzPrincipal({ userId: 'u1', isAdmin: true, groups: ['a:b'], via: 'oidc' })).toEqual({ userId: 'u1', isAdmin: true, groups: ['a:b'] });
    expect(asAuthzPrincipal({ id: 'carol', groups: [], source: 'proxy' })).toEqual({ userId: null, isAdmin: false, groups: [] });
    expect(asAuthzPrincipal(undefined)).toEqual({ userId: null, isAdmin: false, groups: [] });
  });
});

describe('createAuthz', () => {
  const apps = () => ['storefront', 'billing', 'ledger'];
  const store = () =>
    new MemoryAuthzStore({
      users: [
        { id: 'u-alice', displayName: 'alice', email: null, isAdmin: true, disabled: false, createdAt: 0, lastSeenAt: 0 },
        { id: 'u-bob', displayName: 'bob', email: null, isAdmin: false, disabled: false, createdAt: 0, lastSeenAt: 0 },
        { id: 'u-dan', displayName: 'dan', email: null, isAdmin: false, disabled: true, createdAt: 0, lastSeenAt: 0 },
      ],
      grants: [
        { appId: 'storefront', subjectType: 'group', subject: 'kc:ops', role: 'write', hidePayloads: false },
        { appId: 'storefront', subjectType: 'group', subject: 'kc:viewers', role: 'read', hidePayloads: true },
        { appId: 'billing', subjectType: 'group', subject: 'kc:viewers', role: 'read', hidePayloads: true },
        { appId: 'ledger', subjectType: 'everyone', subject: null, role: 'read', hidePayloads: false },
      ],
    });
  const bob: AuthzPrincipal = { userId: 'u-bob', isAdmin: false, groups: ['kc:viewers'] };

  it('without a Pulse database everyone sees everything', async () => {
    const a = createAuthz(null, apps);
    expect(a.managed).toBe(false);
    expect(await a.visibleApps({ userId: null, isAdmin: false, groups: [] })).toEqual(apps());
    expect(await a.accessFor({ userId: null, isAdmin: false, groups: [] }, 'billing')).toEqual({ role: 'write', hidePayloads: false });
    expect(await a.isAdmin({ userId: null, isAdmin: true, groups: [] })).toBe(false); // no admin UI without a DB
  });

  it('answers from grants, user state and admin flags', async () => {
    const a = createAuthz(store(), apps);
    expect(await a.visibleApps(bob)).toEqual(['storefront', 'billing', 'ledger']);
    expect(await a.accessFor(bob, 'storefront')).toEqual({ role: 'read', hidePayloads: true });
    expect(await a.accessFor(bob, 'nope')).toBeNull();
    const carol: AuthzPrincipal = { userId: 'u-carol', isAdmin: false, groups: [] };
    expect(await a.visibleApps(carol)).toEqual(['ledger']);
    // the stored admin flag (alice) and the disabled flag (dan)
    expect(await a.accessFor({ userId: 'u-alice', isAdmin: false, groups: [] }, 'billing')).toEqual({ role: 'write', hidePayloads: false });
    expect(await a.isAdmin({ userId: 'u-alice', isAdmin: false, groups: [] })).toBe(true);
    expect(await a.visibleApps({ userId: 'u-dan', isAdmin: false, groups: ['kc:ops'] })).toEqual([]);
  });

  it('caches per principal for the TTL, and invalidate() drops it', async () => {
    let t = 0;
    const s = store();
    const a = createAuthz(s, apps, { ttlMs: 5_000, now: () => t });
    await a.accessFor(bob, 'storefront');
    await a.visibleApps(bob);
    await a.accessFor({ ...bob, userId: 'u-x' }, 'ledger');
    expect(s.reads).toBe(1); // the grants list is shared between principals
    await s.putGrant({ appId: 'billing', subjectType: 'user', subject: 'u-bob', role: 'write', hidePayloads: false }, null);
    expect(await a.accessFor(bob, 'billing')).toEqual({ role: 'read', hidePayloads: true }); // still cached
    a.invalidate();
    expect(await a.accessFor(bob, 'billing')).toEqual({ role: 'write', hidePayloads: false });
    t = 6_000;
    await a.accessFor(bob, 'billing');
    expect(s.reads).toBe(3); // expired
  });

  it('keeps the cache bounded', async () => {
    const s = store();
    const a = createAuthz(s, apps, { maxEntries: 2 });
    for (const id of ['1', '2', '3']) await a.visibleApps({ userId: id, isAdmin: false, groups: [] });
    const decided = s.stateReads;
    await a.visibleApps({ userId: '3', isAdmin: false, groups: [] }); // still cached
    expect(s.stateReads).toBe(decided);
    await a.visibleApps({ userId: '1', isAdmin: false, groups: [] }); // evicted: decided again
    expect(s.stateReads).toBe(decided + 1);
  });

  it("doesn't cache a failed read", async () => {
    const s = store();
    let fail = true;
    const orig = s.allGrants.bind(s);
    s.allGrants = async () => {
      if (fail) throw new Error('db down');
      return orig();
    };
    const a = createAuthz(s, apps);
    await expect(a.visibleApps(bob)).rejects.toThrow('db down');
    fail = false;
    expect(await a.visibleApps(bob)).toHaveLength(3);
  });
});
