import { createHash, randomBytes } from 'node:crypto';
import { DEFAULT_POLICY, type SessionPolicy } from '../auth/session.js';
import type { Sql } from './db.js';
import { toUser, type UserRecord } from './users.js';

/**
 * Server-side sessions (pulse_app.sessions), used whenever PULSE_DATABASE_URL is set.
 *
 * The cookie holds a random token (32 bytes, base64url); the row's `id` is its SHA-256, so a leaked
 * database dump can't be replayed as cookies. Expiry slides like the signed cookie: 12 h without a
 * request, 7 days after sign-in at most. The slide is written at most once a minute per session.
 * Disabling a user or deleting their rows signs them out on their next request.
 */

export interface SessionMeta {
  ip?: string;
  userAgent?: string;
  /** Provider id that signed the user in ("keycloak", "password", …). */
  provider?: string;
}

export interface ResolvedSession {
  user: UserRecord;
  /** "provider:group". */
  groups: string[];
  provider: string | null;
  createdAt: Date;
  expiresAt: Date;
}

export interface SessionStore {
  /** A new session; returns the cookie token, or null if the user is missing or disabled. */
  create(userId: string, meta: SessionMeta, now: Date): Promise<string | null>;
  /** The live session for a cookie token (and slides it), or null: unknown, expired, or the user is disabled. */
  resolve(token: string, now: Date): Promise<ResolvedSession | null>;
  revoke(token: string): Promise<void>;
  /** Signs a user out everywhere; returns the number of sessions removed. */
  revokeUser(userId: string): Promise<number>;
  /** Deletes expired rows. */
  prune(now: Date): Promise<number>;
}

/** Writes the slide at most this often. */
export const SLIDE_EVERY_MS = 60_000;

const TOKEN = /^[A-Za-z0-9_-]{43}$/;

export const newSessionToken = (): string => randomBytes(32).toString('base64url');
export const sessionId = (token: string): string => createHash('sha256').update(token).digest('base64url');
export const isSessionToken = (t: string | undefined): t is string => !!t && TOKEN.test(t);

/** When a session seen at `seen` expires: idle limit, capped by the absolute one. */
export const expiryOf = (created: Date, seen: Date, policy: SessionPolicy): Date =>
  new Date(Math.min(seen.getTime() + policy.idleS * 1000, created.getTime() + policy.maxS * 1000));

const clip = (s: string | undefined, n: number) => (s ? s.slice(0, n) : null);

export function pgSessionStore(sql: Sql, policy: SessionPolicy = DEFAULT_POLICY): SessionStore {
  return {
    async create(userId, meta, now) {
      const token = newSessionToken();
      return sql.begin(async (tx) => {
        // Lock the user row FOR SHARE so a concurrent setDisabled(true) or revokeSessions()
        // serializes with session creation and cannot leave a live session for a disabled/revoked user.
        const [u] = await tx<{ disabled: boolean }[]>`
          SELECT disabled FROM pulse_app.users WHERE id = ${userId} FOR SHARE`;
        if (!u || u.disabled) return null;
        await tx`
          INSERT INTO pulse_app.sessions (id, user_id, provider, created_at, last_seen_at, expires_at, ip, user_agent)
          VALUES (${sessionId(token)}, ${userId}, ${meta.provider ?? null}, ${now}, ${now}, ${expiryOf(now, now, policy)},
                  ${clip(meta.ip, 64)}, ${clip(meta.userAgent, 400)})`;
        return token;
      });
    },

    async resolve(token, now) {
      if (!isSessionToken(token)) return null;
      const id = sessionId(token);
      const [r] = await sql<
        {
          s_created: Date;
          s_seen: Date;
          s_expires: Date;
          provider: string | null;
          groups: string[];
          id: string;
          display_name: string;
          email: string | null;
          avatar_url: string | null;
          is_admin: boolean;
          disabled: boolean;
          created_at: Date;
          last_seen_at: Date | null;
        }[]
      >`
        SELECT s.created_at AS s_created, s.last_seen_at AS s_seen, s.expires_at AS s_expires, s.provider, u.*,
               coalesce((SELECT array_agg(g.provider || ':' || g.group_name ORDER BY 1)
                         FROM pulse_app.user_groups g WHERE g.user_id = u.id), '{}') AS groups
        FROM pulse_app.sessions s JOIN pulse_app.users u ON u.id = s.user_id
        WHERE s.id = ${id} AND s.expires_at > ${now}`;
      if (!r || r.disabled) return null;
      let expiresAt = r.s_expires;
      if (now.getTime() - r.s_seen.getTime() >= SLIDE_EVERY_MS) {
        expiresAt = expiryOf(r.s_created, now, policy);
        await sql`
          WITH s AS (UPDATE pulse_app.sessions SET last_seen_at = ${now}, expires_at = ${expiresAt} WHERE id = ${id} RETURNING user_id)
          UPDATE pulse_app.users SET last_seen_at = ${now} WHERE id = (SELECT user_id FROM s)`;
      }
      return { user: toUser(r), groups: r.groups, provider: r.provider, createdAt: r.s_created, expiresAt };
    },

    async revoke(token) {
      if (!isSessionToken(token)) return;
      await sql`DELETE FROM pulse_app.sessions WHERE id = ${sessionId(token)}`;
    },

    async revokeUser(userId) {
      const r = await sql`DELETE FROM pulse_app.sessions WHERE user_id = ${userId}`;
      return r.count;
    },

    async prune(now) {
      const r = await sql`DELETE FROM pulse_app.sessions WHERE expires_at <= ${now}`;
      return r.count;
    },
  };
}
