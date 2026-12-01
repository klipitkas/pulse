// Why a user has the access they have: the admin UI's "effective access" views.
import { effectiveAccess, grantApplies } from './effective.js';
import type { AppAccess, AuthzPrincipal, Grant, UserState } from './types.js';

export interface AccessExplained {
  access: AppAccess | null;
  /** 'admin' and 'disabled' override grants; 'grants' = decided by `because`. */
  basis: 'admin' | 'disabled' | 'grants' | 'none';
  /** The grants that give the effective role (all of them, so the hide rule is visible). */
  because: Grant[];
  /** Grants that apply but give a lower role. */
  outranked: Grant[];
}

export function explainAccess(grants: readonly Grant[], p: AuthzPrincipal, state?: UserState): AccessExplained {
  const access = effectiveAccess(grants, p, state);
  if (state?.disabled) return { access, basis: 'disabled', because: [], outranked: [] };
  if (state ? state.isAdmin : p.isAdmin) return { access, basis: 'admin', because: [], outranked: [] };
  const applying = grants.filter((g) => grantApplies(g, p));
  if (!access) return { access, basis: 'none', because: [], outranked: [] };
  return { access, basis: 'grants', because: applying.filter((g) => g.role === access.role), outranked: applying.filter((g) => g.role !== access.role) };
}
