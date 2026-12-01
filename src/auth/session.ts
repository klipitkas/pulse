import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Stateless session cookie for AUTH_MODE=password:
 *
 *   base64url(JSON {u, iat, exp}) "." base64url(HMAC-SHA256(key, payload))
 *
 * The key is derived from SESSION_SECRET, so rotating the secret signs everyone out. Times are
 * epoch seconds. Expiry slides: each refresh moves `exp` to now + idle, but never past iat + max.
 */

export interface Session {
  /** User name. */
  u: string;
  /** Issued at (login time), seconds. */
  iat: number;
  /** Expires at, seconds. */
  exp: number;
}

export interface SessionPolicy {
  /** Signed out after this long without a request. */
  idleS: number;
  /** Signed out this long after login, whatever the activity. */
  maxS: number;
}

export const DEFAULT_POLICY: SessionPolicy = { idleS: 12 * 3600, maxS: 7 * 24 * 3600 };

/** Domain-separated key, so SESSION_SECRET is never used raw (and never for anything else). */
export function sessionKey(secret: string): Buffer {
  return createHmac('sha256', secret).update('pulse-session-v1').digest();
}

const mac = (key: Buffer, payload: string) => createHmac('sha256', key).update(payload).digest('base64url');

export function signSession(s: Session, key: Buffer): string {
  const payload = Buffer.from(JSON.stringify({ u: s.u, iat: s.iat, exp: s.exp })).toString('base64url');
  return `${payload}.${mac(key, payload)}`;
}

/** A new session at login. */
export function newSession(user: string, nowS: number, policy: SessionPolicy = DEFAULT_POLICY): Session {
  return { u: user, iat: nowS, exp: nowS + Math.min(policy.idleS, policy.maxS) };
}

/** The verified session, or null (tampered, wrong key, expired, malformed). */
export function verifySession(cookie: string | undefined, key: Buffer, nowS: number, policy: SessionPolicy = DEFAULT_POLICY): Session | null {
  if (!cookie || cookie.length > 1024) return null;
  const dot = cookie.indexOf('.');
  if (dot <= 0 || dot !== cookie.lastIndexOf('.')) return null;
  const payload = cookie.slice(0, dot);
  const a = Buffer.from(cookie.slice(dot + 1));
  const b = Buffer.from(mac(key, payload));
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  let s: unknown;
  try {
    s = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!s || typeof s !== 'object') return null;
  const { u, iat, exp } = s as Record<string, unknown>;
  if (typeof u !== 'string' || !u || typeof iat !== 'number' || typeof exp !== 'number') return null;
  if (!Number.isInteger(iat) || !Number.isInteger(exp)) return null;
  // Expired, past the absolute limit, or issued in the future (clock skew allowance 60 s).
  if (exp <= nowS || iat + policy.maxS <= nowS || iat > nowS + 60 || exp > iat + policy.maxS) return null;
  return { u, iat, exp };
}

/**
 * The slid session when it's worth re-issuing (the last refresh was over `everyS` ago), else null.
 * Re-issuing on every request would set a cookie on every live poll for no gain.
 */
export function refreshSession(s: Session, nowS: number, policy: SessionPolicy = DEFAULT_POLICY, everyS = 300): Session | null {
  const lastRefresh = s.exp - policy.idleS;
  const exp = Math.min(nowS + policy.idleS, s.iat + policy.maxS);
  if (nowS - lastRefresh < everyS || exp <= s.exp) return null;
  return { ...s, exp };
}
