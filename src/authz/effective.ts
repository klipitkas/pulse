// The effective-permission rule, as a pure function.
import { FULL_ACCESS, type AppAccess, type AuthzPrincipal, type Grant, type Role, type UserState } from './types.js';

const RANK: Record<Role, number> = { read: 1, write: 2 };

/** Does this grant apply to the principal? */
export function grantApplies(g: Pick<Grant, 'subjectType' | 'subject'>, p: AuthzPrincipal): boolean {
  if (g.subjectType === 'everyone') return true;
  if (g.subjectType === 'user') return p.userId !== null && g.subject === p.userId;
  return g.subject !== null && p.groups.includes(g.subject);
}

/**
 * Access from a set of grants for one app: the highest role across the principal's user, group
 * and everyone grants; `hidePayloads` only when every grant giving that role hides payloads (the
 * most permissive grant wins). Admins get write with payloads; disabled users get nothing.
 */
export function effectiveAccess(grants: readonly Pick<Grant, 'subjectType' | 'subject' | 'role' | 'hidePayloads'>[], p: AuthzPrincipal, state?: UserState): AppAccess | null {
  if (state?.disabled) return null;
  if (state ? state.isAdmin : p.isAdmin) return FULL_ACCESS;
  let best: Role | null = null;
  let hide = true;
  for (const g of grants) {
    if (!grantApplies(g, p)) continue;
    if (best === null || RANK[g.role] > RANK[best]) {
      best = g.role;
      hide = g.hidePayloads;
    } else if (g.role === best) {
      hide = hide && g.hidePayloads;
    }
  }
  return best === null ? null : { role: best, hidePayloads: hide };
}
