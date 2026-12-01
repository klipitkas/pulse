import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';

/**
 * The login transaction (state, PKCE verifier, nonce, provider, next) between the redirect to the IdP
 * and its callback, kept in a short-lived cookie: AES-256-GCM sealed (so it's both secret and
 * tamper-proof), 10 minutes, and one-time (its id is remembered until it would expire anyway).
 *
 * The key comes from SESSION_SECRET when set, else from random bytes per process (a restart then
 * fails logins in flight, which just start over). Several instances behind one URL need SESSION_SECRET.
 */

export interface LoginTransaction {
  /** Transaction id (one-time use). */
  id: string;
  provider: string;
  state: string;
  verifier: string;
  nonce?: string;
  /** Where to go after sign-in (already passed through safeNext). */
  next: string;
  /** Issued at, epoch ms. */
  iat: number;
}

export const LOGIN_STATE_TTL_MS = 10 * 60_000;
const VERSION = 'v1';

export function loginStateKey(secret: string | undefined): Buffer {
  return secret ? createHmac('sha256', secret).update('pulse-login-state-v1').digest() : randomBytes(32);
}

export function sealLoginState(t: LoginTransaction, key: Buffer): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(VERSION));
  const body = Buffer.concat([c.update(JSON.stringify(t), 'utf8'), c.final()]);
  return `${VERSION}.${Buffer.concat([iv, c.getAuthTag(), body]).toString('base64url')}`;
}

/** The transaction, or null when it's tampered, sealed with another key, malformed or expired. */
export function openLoginState(value: string | undefined, key: Buffer, now: number): LoginTransaction | null {
  if (!value || value.length > 4096 || !value.startsWith(`${VERSION}.`)) return null;
  const raw = Buffer.from(value.slice(VERSION.length + 1), 'base64url');
  if (raw.length < 12 + 16 + 2) return null;
  let t: unknown;
  try {
    const d = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    d.setAAD(Buffer.from(VERSION));
    d.setAuthTag(raw.subarray(12, 28));
    t = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'));
  } catch {
    return null;
  }
  if (!t || typeof t !== 'object') return null;
  const o = t as Record<string, unknown>;
  const strs = ['id', 'provider', 'state', 'verifier', 'next'] as const;
  if (strs.some((k) => typeof o[k] !== 'string') || typeof o.iat !== 'number' || (o.nonce !== undefined && typeof o.nonce !== 'string')) return null;
  if (now - (o.iat as number) > LOGIN_STATE_TTL_MS || (o.iat as number) > now + 60_000) return null;
  return o as unknown as LoginTransaction;
}

/** Remembers used transaction ids until they'd have expired anyway; bounded. */
export class UsedTransactions {
  readonly #seen = new Map<string, number>();
  constructor(
    private readonly capacity = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** True the first time an id is used, false on a replay. */
  use(id: string, iat: number): boolean {
    const t = this.now();
    for (const [k, exp] of this.#seen) {
      if (exp > t && this.#seen.size < this.capacity) break; // oldest first: stop at the first live one
      this.#seen.delete(k);
    }
    if (this.#seen.has(id)) return false;
    this.#seen.set(id, iat + LOGIN_STATE_TTL_MS);
    return true;
  }
}
