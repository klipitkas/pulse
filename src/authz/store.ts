// What authz and the admin UI need from Pulse's database (schema pulse_app).
// Postgres implementation: src/authz/pg-store.ts (queries in src/store/grants.ts,
// src/store/admin-audit.ts, src/store/admin-users.ts). In-memory: src/authz/memory-store.ts.
import type { Grant, GrantInput, Role, UserState } from './types.js';

export interface AdminUser {
  id: string;
  displayName: string;
  email: string | null;
  isAdmin: boolean;
  disabled: boolean;
  createdAt: number | null;
  lastSeenAt: number | null;
  /** Linked identities: provider id and the username there (if any). */
  identities: { provider: string; username: string | null }[];
  /** "provider:group", as seen at the user's last login. */
  groups: string[];
  /** Unexpired sessions. */
  sessions: number;
}

export type AuditAction =
  | 'user.make_admin'
  | 'user.remove_admin'
  | 'user.disable'
  | 'user.enable'
  | 'user.revoke_sessions'
  | 'grant.create'
  | 'grant.update'
  | 'grant.delete';

export interface AuditRow {
  id: string;
  at: number;
  actor: string | null;
  /** The actor's display name at read time (null when unknown). */
  actorName: string | null;
  action: AuditAction | (string & {});
  target: Record<string, unknown>;
}

export type AdminMutationResult = 'ok' | 'last-admin' | 'not-admin';

export interface AuthzStore {
  // ---- authz reads (cached by createAuthz)
  allGrants(): Promise<Grant[]>;
  userState(userId: string): Promise<UserState | null>;

  // ---- admin: users
  listUsers(): Promise<AdminUser[]>;
  getUser(id: string): Promise<AdminUser | null>;
  /** Sets the admin flag. When `actorId` is passed, atomically checks that the actor is an active admin and that at least one active admin remains. */
  setAdmin(id: string, isAdmin: boolean, actorId?: string | null): Promise<AdminMutationResult>;
  /** Disabling also deletes the user's sessions. When `actorId` is passed, atomically checks that the actor is an active admin and that at least one active admin remains. */
  setDisabled(id: string, disabled: boolean, actorId?: string | null): Promise<AdminMutationResult>;
  /** Deletes every session of the user; returns how many. */
  revokeSessions(id: string): Promise<number>;
  /** Every "provider:group" seen at a login. */
  knownGroups(): Promise<string[]>;

  // ---- admin: grants
  grantsFor(appId: string): Promise<Grant[]>;
  getGrant(id: string): Promise<Grant | null>;
  /** Insert, or update the existing grant for the same (app, subject). Returns the stored grant and the previous one. */
  putGrant(g: GrantInput, actor: string | null): Promise<{ grant: Grant; before: Grant | null }>;
  updateGrant(id: string, patch: { role: Role; hidePayloads: boolean }): Promise<Grant | null>;
  deleteGrant(id: string): Promise<Grant | null>;

  // ---- admin_audit
  audit(actor: string | null, action: AuditAction, target: Record<string, unknown>): Promise<void>;
  listAudit(opts: { limit: number; before?: string }): Promise<AuditRow[]>;
}
