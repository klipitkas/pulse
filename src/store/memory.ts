import { randomUUID } from 'node:crypto';
import { DEFAULT_POLICY, type SessionPolicy } from '../auth/session.js';
import type { PulseStore } from './db.js';
import { expiryOf, isSessionToken, newSessionToken, sessionId, SLIDE_EVERY_MS, type SessionStore } from './sessions.js';
import type { UserRecord, UserStore } from './users.js';

/**
 * In-memory PulseStore with the same semantics as the Postgres one, for unit tests and PULSE_FAKE.
 * Not for production: nothing survives a restart.
 */
export function memoryStore(policy: SessionPolicy = DEFAULT_POLICY): PulseStore & {
  usersById: Map<string, UserRecord>;
  identities: Map<string, { userId: string; username: string | null }>;
  groupRows: Map<string, Set<string>>;
  sessionRows: Map<string, { userId: string; provider: string | null; created: Date; seen: Date; expires: Date }>;
} {
  const usersById = new Map<string, UserRecord>();
  const identities = new Map<string, { userId: string; username: string | null }>();
  /** userId → "provider:group". */
  const groupRows = new Map<string, Set<string>>();
  const sessionRows = new Map<string, { userId: string; provider: string | null; created: Date; seen: Date; expires: Date }>();
  const groupsOf = (id: string) => [...(groupRows.get(id) ?? [])].sort();

  const users: UserStore = {
    async upsertLogin(p, { makeAdmin, now }) {
      const key = `${p.provider}\u0000${p.subject}`;
      const ident = identities.get(key);
      let u = ident ? usersById.get(ident.userId) : undefined;
      if (u) {
        if (u.disabled) return { ...u };
        const hasActiveAdmin = [...usersById.values()].some((x) => x.isAdmin && !x.disabled);
        const promote = makeAdmin && !u.isAdmin && !hasActiveAdmin;
        u = { ...u, displayName: p.displayName, email: p.email, avatarUrl: p.avatarUrl, isAdmin: u.isAdmin || promote, lastSeenAt: now };
        identities.set(key, { userId: u.id, username: p.username });
      } else {
        u = { id: randomUUID(), displayName: p.displayName, email: p.email, avatarUrl: p.avatarUrl, isAdmin: makeAdmin, disabled: false, createdAt: now, lastSeenAt: now };
        identities.set(key, { userId: u.id, username: p.username });
      }
      usersById.set(u.id, u);
      if (p.groups) {
        const set = new Set([...(groupRows.get(u.id) ?? [])].filter((g) => !g.startsWith(`${p.provider}:`)));
        for (const g of p.groups) set.add(`${p.provider}:${g}`);
        groupRows.set(u.id, set);
      }
      return { ...u };
    },
    get: async (id) => (usersById.has(id) ? { ...usersById.get(id)! } : null),
    groups: async (id) => groupsOf(id),
  };

  const sessions: SessionStore = {
    async create(userId, meta, now) {
      const u = usersById.get(userId);
      if (!u || u.disabled) return null;
      const token = newSessionToken();
      sessionRows.set(sessionId(token), { userId, provider: meta.provider ?? null, created: now, seen: now, expires: expiryOf(now, now, policy) });
      return token;
    },
    async resolve(token, now) {
      if (!isSessionToken(token)) return null;
      const s = sessionRows.get(sessionId(token));
      if (!s || s.expires.getTime() <= now.getTime()) return null;
      const u = usersById.get(s.userId);
      if (!u || u.disabled) return null;
      if (now.getTime() - s.seen.getTime() >= SLIDE_EVERY_MS) {
        s.seen = now;
        s.expires = expiryOf(s.created, now, policy);
        u.lastSeenAt = now;
      }
      return { user: { ...u }, groups: groupsOf(u.id), provider: s.provider, createdAt: s.created, expiresAt: s.expires };
    },
    async revoke(token) {
      if (isSessionToken(token)) sessionRows.delete(sessionId(token));
    },
    async revokeUser(userId) {
      let n = 0;
      for (const [id, s] of sessionRows) if (s.userId === userId && sessionRows.delete(id)) n++;
      return n;
    },
    async prune(now) {
      let n = 0;
      for (const [id, s] of sessionRows) if (s.expires.getTime() <= now.getTime() && sessionRows.delete(id)) n++;
      return n;
    },
  };

  return { users, sessions, usersById, identities, groupRows, sessionRows, ping: async () => undefined, close: async () => undefined };
}
