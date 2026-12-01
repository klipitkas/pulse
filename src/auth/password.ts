import { randomBytes, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';

/**
 * Admin password hashes for AUTH_MODE=password: scrypt from node:crypto, stored self-describing as
 *
 *   scrypt$<N>$<r>$<p>$<salt, base64>$<hash, base64>
 *
 * `npm run hash-password` (scripts/hash-password.mjs) prints one; keep the two in step.
 */

export const DEFAULT_PARAMS = { N: 32768, r: 8, p: 1 } as const;
const SALT_BYTES = 16;
const KEY_BYTES = 32;

export interface ParsedHash {
  N: number;
  r: number;
  p: number;
  salt: Buffer;
  hash: Buffer;
}

const B64 = /^(?:[A-Za-z0-9+/]+={0,2}|[A-Za-z0-9_-]+)$/;

/**
 * Parse and sanity-check a stored hash. The bounds keep a bad env value from turning every login into
 * a multi-second, gigabyte-sized computation. Null on any malformation.
 */
export function parseHash(stored: string): ParsedHash | null {
  const parts = stored.trim().split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return null;
  const [, n, r, p, salt, hash] = parts as [string, string, string, string, string, string];
  if (!/^\d{1,8}$/.test(n) || !/^\d{1,3}$/.test(r) || !/^\d{1,3}$/.test(p)) return null;
  const N = Number(n);
  const R = Number(r);
  const P = Number(p);
  // N a power of two in [2^10, 2^20]; memory (128·N·r) at most 128 MiB.
  if (N < 1024 || N > 1 << 20 || (N & (N - 1)) !== 0) return null;
  if (R < 1 || R > 32 || P < 1 || P > 16 || 128 * N * R > 128 * 1024 * 1024) return null;
  if (!B64.test(salt) || !B64.test(hash)) return null;
  const s = Buffer.from(salt, 'base64');
  const h = Buffer.from(hash, 'base64');
  if (s.length < 8 || s.length > 64 || h.length < 16 || h.length > 128) return null;
  return { N, r: R, p: P, salt: s, hash: h };
}

function derive(password: string, salt: Buffer, keylen: number, o: { N: number; r: number; p: number }): Promise<Buffer> {
  const opts: ScryptOptions = { N: o.N, r: o.r, p: o.p, maxmem: 128 * o.N * o.r + 1024 * 1024 };
  return new Promise((resolve, reject) => scrypt(password.normalize('NFC'), salt, keylen, opts, (err, key) => (err ? reject(err) : resolve(key))));
}

export async function hashPassword(password: string, params: { N: number; r: number; p: number } = DEFAULT_PARAMS): Promise<string> {
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(password, salt, KEY_BYTES, params);
  return `scrypt$${params.N}$${params.r}$${params.p}$${salt.toString('base64')}$${key.toString('base64')}`;
}

/** Constant-time check. False (never a throw) for a wrong password or a malformed hash. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const parsed = parseHash(stored);
  if (!parsed || password.length > 1024) return false;
  try {
    const key = await derive(password, parsed.salt, parsed.hash.length, parsed);
    return timingSafeEqual(key, parsed.hash);
  } catch {
    return false;
  }
}
