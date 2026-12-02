// In-memory AuthzStore for tests and the fake-data dev server (PULSE_FAKE=1).
import { randomUUID } from 'node:crypto';
import type { AdminMutationResult, AdminUser, AuditAction, AuditRow, AuthzStore } from './store.js';
import type { Grant, GrantInput } from './types.js';

export interface MemoryUser extends Omit<AdminUser, 'sessions' | 'identities' | 'groups'> {
  identities?: AdminUser['identities'];
  groups?: string[];
  sessions?: number;
}

export class MemoryAuthzStore implements AuthzStore {
  users = new Map<string, AdminUser>();
  grants: Grant[] = [];
  auditRows: AuditRow[] = [];
  /** Counts allGrants() calls (cache tests). */
  reads = 0;
  /** Counts userState() calls: one per (uncached) decision. */
  stateReads = 0;
  private seq = 0;

  constructor(init: { users?: MemoryUser[]; grants?: (GrantInput & { id?: string })[] } = {}, private now: () => number = Date.now) {
    for (const u of init.users ?? []) this.addUser(u);
    for (const g of init.grants ?? []) this.grants.push({ id: g.id ?? randomUUID(), createdAt: now(), createdBy: null, ...g });
  }

  addUser(u: MemoryUser): AdminUser {
    const full: AdminUser = { identities: [], groups: [], sessions: 0, ...u };
    this.users.set(u.id, full);
    return full;
  }

  async allGrants() {
    this.reads++;
    return this.grants.map((g) => ({ ...g }));
  }
  async userState(id: string) {
    this.stateReads++;
    const u = this.users.get(id);
    return u ? { isAdmin: u.isAdmin, disabled: u.disabled } : null;
  }
  async listUsers() {
    return [...this.users.values()].map((u) => ({ ...u })).sort((a, b) => a.displayName.localeCompare(b.displayName));
  }
  async getUser(id: string) {
    const u = this.users.get(id);
    return u ? { ...u } : null;
  }
  private guardAdminMutation(targetId: string, removesActiveAdmin: boolean, actorId: string | null): AdminMutationResult {
    if (actorId !== null) {
      const actor = this.users.get(actorId);
      if (!actor || !actor.isAdmin || actor.disabled) return 'not-admin';
    }
    if (removesActiveAdmin) {
      const target = this.users.get(targetId);
      if (target && target.isAdmin && !target.disabled) {
        const others = [...this.users.values()].filter((u) => u.id !== targetId && u.isAdmin && !u.disabled).length;
        if (others === 0) return 'last-admin';
      }
    }
    return 'ok';
  }
  async setAdmin(id: string, isAdmin: boolean, actorId?: string | null): Promise<AdminMutationResult> {
    if (actorId !== undefined) {
      const check = this.guardAdminMutation(id, !isAdmin, actorId);
      if (check !== 'ok') return check;
    }
    const u = this.users.get(id);
    if (u) u.isAdmin = isAdmin;
    return 'ok';
  }
  async setDisabled(id: string, disabled: boolean, actorId?: string | null): Promise<AdminMutationResult> {
    if (actorId !== undefined) {
      const check = this.guardAdminMutation(id, disabled, actorId);
      if (check !== 'ok') return check;
    }
    const u = this.users.get(id);
    if (!u) return 'ok';
    u.disabled = disabled;
    if (disabled) u.sessions = 0;
    return 'ok';
  }
  async revokeSessions(id: string) {
    const u = this.users.get(id);
    const n = u?.sessions ?? 0;
    if (u) u.sessions = 0;
    return n;
  }
  async knownGroups() {
    return [...new Set([...this.users.values()].flatMap((u) => u.groups))].sort();
  }
  async grantsFor(appId: string) {
    return this.grants.filter((g) => g.appId === appId).map((g) => ({ ...g }));
  }
  async getGrant(id: string) {
    const g = this.grants.find((x) => x.id === id);
    return g ? { ...g } : null;
  }
  async putGrant(input: GrantInput, actor: string | null) {
    const subject = input.subjectType === 'everyone' ? null : input.subject;
    const i = this.grants.findIndex((g) => g.appId === input.appId && g.subjectType === input.subjectType && g.subject === subject);
    const before = i >= 0 ? { ...this.grants[i]! } : null;
    const grant: Grant = before
      ? { ...before, role: input.role, hidePayloads: input.hidePayloads }
      : { id: randomUUID(), appId: input.appId, subjectType: input.subjectType, subject, role: input.role, hidePayloads: input.hidePayloads, createdBy: actor, createdAt: this.now() };
    if (i >= 0) this.grants[i] = grant;
    else this.grants.push(grant);
    return { grant: { ...grant }, before };
  }
  async updateGrant(id: string, patch: { role: Grant['role']; hidePayloads: boolean }) {
    const g = this.grants.find((x) => x.id === id);
    if (!g) return null;
    Object.assign(g, patch);
    return { ...g };
  }
  async deleteGrant(id: string) {
    const i = this.grants.findIndex((x) => x.id === id);
    if (i < 0) return null;
    return this.grants.splice(i, 1)[0]!;
  }
  async audit(actor: string | null, action: AuditAction, target: Record<string, unknown>) {
    this.auditRows.unshift({ id: String(++this.seq), at: this.now(), actor, actorName: null, action, target });
  }
  async listAudit(opts: { limit: number; before?: string }) {
    const rows = opts.before ? this.auditRows.filter((r) => Number(r.id) < Number(opts.before)) : this.auditRows;
    return rows.slice(0, opts.limit).map((r) => ({ ...r, actorName: r.actor ? (this.users.get(r.actor)?.displayName ?? null) : null }));
  }
}
