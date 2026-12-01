import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Context } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';

const COOKIE = 'pulse_csrf';
/** Per-process fallback when SESSION_SECRET is unset (single-instance / unit tests). */
const FALLBACK_KEY = randomBytes(32);

/** Domain-separated CSRF HMAC key derived from SESSION_SECRET, or the per-process fallback when unset. */
export function csrfKey(secret: string | undefined): Buffer {
  return secret ? createHmac('sha256', secret).update('pulse-csrf-v1').digest() : FALLBACK_KEY;
}

const keyOf = (c: Context): Buffer => {
  const k: unknown = c.get('csrfKey');
  return Buffer.isBuffer(k) ? k : FALLBACK_KEY;
};

const sign = (nonce: string, key: Buffer) => createHmac('sha256', key).update(nonce).digest('base64url');

/**
 * Double-submit CSRF: a random HttpOnly, SameSite=Strict cookie, and a form token that is its HMAC.
 * Returns the token to embed in the form (setting the cookie if needed). Works without a session
 * too, which is what protects the login form itself.
 */
export function csrfToken(c: Context): string {
  // A nonce set earlier in this request wins (several forms on one page must share it).
  let nonce: unknown = c.get('csrfNonce');
  if (typeof nonce !== 'string') nonce = getCookie(c, COOKIE);
  if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{22,64}$/.test(nonce)) nonce = setNonce(c);
  return sign(nonce as string, keyOf(c));
}

/**
 * Secure flag: what the auth middleware decided for this request (COOKIE_SECURE / HTTPS), else
 * whether the URL itself is https.
 */
const secureOf = (c: Context): boolean => {
  const v: unknown = c.get('secureCookies');
  return typeof v === 'boolean' ? v : new URL(c.req.url).protocol === 'https:';
};

function setNonce(c: Context): string {
  const nonce = randomBytes(18).toString('base64url');
  setCookie(c, COOKIE, nonce, { httpOnly: true, sameSite: 'Strict', path: '/', secure: secureOf(c) });
  c.set('csrfNonce', nonce);
  return nonce;
}

/** A fresh nonce at a privilege change (sign-in), so a token from before it stops working. */
export function rotateCsrf(c: Context): void {
  setNonce(c);
}

/** Token matches the cookie, and the browser says the request is same-origin. */
export function verifyCsrf(c: Context, token: string | undefined): boolean {
  const site = c.req.header('Sec-Fetch-Site');
  if (site && site !== 'same-origin') return false;
  const origin = c.req.header('Origin');
  if (origin && origin !== 'null') {
    try {
      if (new URL(origin).host !== new URL(c.req.url).host) return false;
    } catch {
      return false;
    }
  }
  const nonce = getCookie(c, COOKIE);
  if (!nonce || !token) return false;
  const a = Buffer.from(sign(nonce, keyOf(c)));
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}
