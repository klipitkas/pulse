// Authorization types. Identity (who) lives in src/auth; this is
// what a principal may do per app.

export type Role = 'read' | 'write';
export const ROLES: readonly Role[] = ['read', 'write'];

/** One principal's access to one app. `null` (not this type) means no access. */
export interface AppAccess {
  role: Role;
  hidePayloads: boolean;
}

/** Full access: what admins get, and everyone when Pulse has no database. */
export const FULL_ACCESS: AppAccess = Object.freeze({ role: 'write', hidePayloads: false });

export interface Authz {
  /** null = no access (the app is hidden: 404). */
  accessFor(p: AuthzPrincipal, appId: string): Promise<AppAccess | null>;
  /** Configured app ids this principal can see, in registry order. */
  visibleApps(p: AuthzPrincipal): Promise<string[]>;
  /** Whether this principal may use /admin (always false without a Pulse database). */
  isAdmin(p: AuthzPrincipal): Promise<boolean>;
  /** Drop cached decisions (after any grant or user change). */
  invalidate(): void;
  /** Grant management is available (a Pulse database is configured). */
  readonly managed: boolean;
}

/**
 * The parts of a Principal (src/auth/principal.ts) authorization needs. `userId` is the Pulse
 * users.id (null without a Pulse DB or for principals with no user row); `groups` are
 * "provider:group" strings.
 */
export interface AuthzPrincipal {
  userId: string | null;
  isAdmin: boolean;
  groups: readonly string[];
}

/**
 * Reads the contract's Principal ({ userId, isAdmin, groups, via }) and tolerates the older shape
 * ({ id, groups, source }) so authz works whichever version of src/auth is in the tree.
 */
export function asAuthzPrincipal(p: unknown): AuthzPrincipal {
  const o = (p ?? {}) as { userId?: unknown; isAdmin?: unknown; groups?: unknown };
  return {
    userId: typeof o.userId === 'string' ? o.userId : null,
    isAdmin: o.isAdmin === true,
    groups: Array.isArray(o.groups) ? o.groups.filter((g): g is string => typeof g === 'string') : [],
  };
}

export type SubjectType = 'user' | 'group' | 'everyone';

export interface Grant {
  id: string;
  appId: string;
  subjectType: SubjectType;
  /** users.id for 'user', "provider:group" for 'group', null for 'everyone'. */
  subject: string | null;
  role: Role;
  hidePayloads: boolean;
  createdBy?: string | null;
  createdAt?: number;
}

export type GrantInput = Omit<Grant, 'id' | 'createdAt' | 'createdBy'>;

/** A user's admin/disabled flags as stored (authoritative over the session's copy). */
export interface UserState {
  isAdmin: boolean;
  disabled: boolean;
}
