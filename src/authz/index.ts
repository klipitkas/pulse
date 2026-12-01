// Authorization: per-app access for a principal (docs/AUTH.md "Permissions").
//
// createAuthz(store, appIds) answers accessFor / visibleApps from the grants table with the
// effective-permission rule in effective.ts. Decisions are cached per principal for a few seconds
// (bounded), and invalidate() drops them after any grant or user change. Without a Pulse database
// (store = null) every principal is admin: today's behaviour for none / password / proxy.
import { effectiveAccess } from './effective.js';
import type { AuthzStore } from './store.js';
import { FULL_ACCESS, type AppAccess, type Authz, type AuthzPrincipal, type Grant, type UserState } from './types.js';

export * from './types.js';
export { effectiveAccess, grantApplies } from './effective.js';
export type { AdminUser, AuditAction, AuditRow, AuthzStore } from './store.js';

export interface AuthzOptions {
  /** How long a principal's decisions are reused (ms). */
  ttlMs?: number;
  /** Most principals kept in the cache. */
  maxEntries?: number;
  now?: () => number;
}

interface Entry {
  at: number;
  gen: number;
  value: Promise<{ access: Map<string, AppAccess | null>; admin: boolean }>;
}

/** Every principal is admin (no Pulse database). */
export function allowAllAuthz(appIds: () => readonly string[]): Authz {
  return {
    managed: false,
    accessFor: async () => FULL_ACCESS,
    visibleApps: async () => [...appIds()],
    isAdmin: async () => false,
    invalidate: () => undefined,
  };
}

export function createAuthz(store: AuthzStore | null, appIds: () => readonly string[], opts: AuthzOptions = {}): Authz {
  if (!store) return allowAllAuthz(appIds);
  const ttl = opts.ttlMs ?? 5_000;
  const max = opts.maxEntries ?? 1_000;
  const now = opts.now ?? Date.now;
  let gen = 0;
  let grants: { at: number; gen: number; value: Promise<Grant[]> } | undefined;
  const cache = new Map<string, Entry>();

  const loadGrants = (): Promise<Grant[]> => {
    if (grants && grants.gen === gen && now() - grants.at < ttl) return grants.value;
    const entry = { at: now(), gen, value: store.allGrants() };
    // A failed read isn't cached.
    entry.value.catch(() => {
      if (grants === entry) grants = undefined;
    });
    grants = entry;
    return entry.value;
  };

  const keyOf = (p: AuthzPrincipal) => JSON.stringify([p.userId, p.isAdmin, [...p.groups].sort()]);

  const decide = (p: AuthzPrincipal): Entry['value'] => {
    const key = keyOf(p);
    const hit = cache.get(key);
    if (hit && hit.gen === gen && now() - hit.at < ttl) return hit.value;
    const value = (async () => {
      const [all, state] = await Promise.all([loadGrants(), p.userId ? store.userState(p.userId) : Promise.resolve(null)]);
      const st: UserState | undefined = state ?? undefined;
      const byApp = new Map<string, Grant[]>();
      for (const g of all) (byApp.get(g.appId) ?? byApp.set(g.appId, []).get(g.appId)!).push(g);
      const access = new Map<string, AppAccess | null>();
      for (const id of appIds()) access.set(id, effectiveAccess(byApp.get(id) ?? [], p, st));
      return { access, admin: !st?.disabled && (st ? st.isAdmin : p.isAdmin) };
    })();
    const entry: Entry = { at: now(), gen, value };
    value.catch(() => {
      if (cache.get(key) === entry) cache.delete(key);
    });
    // Bounded: drop the oldest entry (Map keeps insertion order; a refresh re-inserts at the end).
    cache.delete(key);
    cache.set(key, entry);
    if (cache.size > max) cache.delete(cache.keys().next().value!);
    return value;
  };

  return {
    managed: true,
    accessFor: async (p, appId) => (await decide(p)).access.get(appId) ?? null,
    visibleApps: async (p) => {
      const { access } = await decide(p);
      return appIds().filter((id) => access.get(id));
    },
    isAdmin: async (p) => (await decide(p)).admin,
    invalidate: () => {
      gen++;
      cache.clear();
      grants = undefined;
    },
  };
}
