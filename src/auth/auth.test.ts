import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../config.js';
import { TrustList, clientIp, isLoopbackHost, normalizeIp } from './net.js';
import { hashPassword, parseHash, verifyPassword } from './password.js';
import { LoginLimiter } from './ratelimit.js';
import { loginUrl, safeNext } from './redirect.js';
import { DEFAULT_POLICY, newSession, refreshSession, sessionKey, signSession, verifySession } from './session.js';

const FAST = { N: 1024, r: 8, p: 1 };

describe('password hashes (scrypt)', () => {
  it('verifies the right password and rejects a wrong one', async () => {
    const h = await hashPassword('correct horse battery', FAST);
    expect(h).toMatch(/^scrypt\$1024\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
    expect(await verifyPassword('correct horse battery', h)).toBe(true);
    expect(await verifyPassword('correct horse batterY', h)).toBe(false);
    expect(await verifyPassword('', h)).toBe(false);
  });

  it('salts: the same password hashes differently', async () => {
    expect(await hashPassword('same password', FAST)).not.toBe(await hashPassword('same password', FAST));
  });

  it('rejects malformed hashes without throwing', async () => {
    const good = await hashPassword('pw-pw-pw-pw-pw', FAST);
    const [, n, r, p, salt, hash] = good.split('$');
    const bad = [
      '',
      'plain',
      `argon2$${n}$${r}$${p}$${salt}$${hash}`,
      `scrypt$${n}$${r}$${p}$${salt}`,
      `scrypt$1000$${r}$${p}$${salt}$${hash}`, // N not a power of two
      `scrypt$${1 << 24}$${r}$${p}$${salt}$${hash}`, // N too large (DoS)
      `scrypt$${n}$0$${p}$${salt}$${hash}`,
      `scrypt$${n}$${r}$${p}$${salt}$not*base64`,
      `scrypt$${n}$${r}$${p}$${salt}$QUJD`, // hash too short
      `scrypt$-1$${r}$${p}$${salt}$${hash}`,
    ];
    for (const b of bad) {
      expect(parseHash(b), b).toBeNull();
      expect(await verifyPassword('pw-pw-pw-pw-pw', b)).toBe(false);
    }
  });

  it('scripts/hash-password.mjs output verifies (stdin pipe)', async () => {
    const out = execFileSync(process.execPath, [join(import.meta.dirname, '../../scripts/hash-password.mjs')], { input: 'a long enough password\n' }).toString().trim();
    expect(parseHash(out)).not.toBeNull();
    expect(await verifyPassword('a long enough password', out)).toBe(true);
  });
});

describe('session cookie', () => {
  const key = sessionKey('x'.repeat(32));
  const T = 1_800_000_000;

  it('round-trips and carries {u, iat, exp}', () => {
    const s = newSession('admin', T);
    expect(s).toEqual({ u: 'admin', iat: T, exp: T + DEFAULT_POLICY.idleS });
    expect(verifySession(signSession(s, key), key, T + 10)).toEqual(s);
  });

  it('rejects a tampered payload or signature', () => {
    const c = signSession(newSession('admin', T), key);
    const [payload, sig] = c.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ u: 'root', iat: T, exp: T + 100 })).toString('base64url');
    expect(verifySession(`${forged}.${sig}`, key, T + 1)).toBeNull();
    expect(verifySession(`${payload}.${sig.slice(0, -2)}AA`, key, T + 1)).toBeNull();
    expect(verifySession(`${payload}`, key, T + 1)).toBeNull();
    expect(verifySession(`${payload}.${sig}.x`, key, T + 1)).toBeNull();
    expect(verifySession('', key, T)).toBeNull();
    expect(verifySession(undefined, key, T)).toBeNull();
  });

  it('rejects a cookie signed with another secret (secret rotation signs everyone out)', () => {
    const c = signSession(newSession('admin', T), sessionKey('y'.repeat(32)));
    expect(verifySession(c, key, T + 1)).toBeNull();
  });

  it('expires after the idle time and at the absolute maximum', () => {
    const s = newSession('admin', T);
    const c = signSession(s, key);
    expect(verifySession(c, key, s.exp - 1)).not.toBeNull();
    expect(verifySession(c, key, s.exp)).toBeNull();
    // A forged-long exp (with a valid MAC it can't happen, but the check holds anyway).
    const long = signSession({ u: 'admin', iat: T, exp: T + DEFAULT_POLICY.maxS + 10 }, key);
    expect(verifySession(long, key, T + 1)).toBeNull();
    // Issued in the future.
    expect(verifySession(signSession(newSession('admin', T + 3600), key), key, T)).toBeNull();
  });

  it('slides: re-issued after 5 min of use, never past iat + 7d', () => {
    const s = newSession('admin', T);
    expect(refreshSession(s, T + 60)).toBeNull(); // too soon to bother
    const r = refreshSession(s, T + 3600)!;
    expect(r.exp).toBe(T + 3600 + DEFAULT_POLICY.idleS);
    expect(r.iat).toBe(T);
    // Keep refreshing every 11 hours: alive until the absolute limit, then gone.
    let cur = s;
    let t = T;
    while (true) {
      t += 11 * 3600;
      if (!verifySession(signSession(cur, key), key, t)) break;
      cur = refreshSession(cur, t) ?? cur;
    }
    expect(t).toBeGreaterThanOrEqual(T + DEFAULT_POLICY.maxS - 11 * 3600);
    expect(t).toBeLessThanOrEqual(T + DEFAULT_POLICY.maxS + 11 * 3600);
    expect(cur.exp).toBeLessThanOrEqual(T + DEFAULT_POLICY.maxS);
  });
});

describe('next= open-redirect guard', () => {
  it('keeps same-origin relative paths', () => {
    expect(safeNext('/apps/demo/workflows?status=ERROR&range=24h')).toBe('/apps/demo/workflows?status=ERROR&range=24h');
    expect(safeNext('/apps/x#y')).toBe('/apps/x#y');
  });
  it.each([
    'https://evil.example/',
    '//evil.example/x',
    '/\\evil.example',
    '\\\\evil.example',
    'javascript:alert(1)',
    'apps/demo',
    '/\t/evil.example',
    '/\n/evil.example',
    '/login?next=/x',
    '/logout',
    '',
    undefined,
    'x'.repeat(3000),
  ])('rejects %s', (n) => {
    expect(safeNext(n)).toBe('/');
  });
  it('builds the login URL', () => {
    expect(loginUrl('/apps/a/overview?range=7d')).toBe('/login?next=%2Fapps%2Fa%2Foverview%3Frange%3D7d');
    expect(loginUrl('//evil')).toBe('/login');
    expect(loginUrl('/')).toBe('/login');
  });
});

describe('login rate limiter', () => {
  it('locks an IP after 5 failures for the rest of the 5-minute window, with growing delays', () => {
    let t = 0;
    const l = new LoginLimiter({}, () => t);
    const delays = [1, 2, 3, 4, 5].map(() => l.fail('1.2.3.4'));
    expect(delays).toEqual([250, 500, 1000, 2000, 4000]);
    expect(l.blockedFor('1.2.3.4')).toBe(5 * 60_000);
    expect(l.blockedFor('5.6.7.8')).toBe(0); // per IP
    t = 4 * 60_000;
    expect(l.blockedFor('1.2.3.4')).toBe(60_000);
    t = 5 * 60_000;
    expect(l.blockedFor('1.2.3.4')).toBe(0);
    expect(l.fail('1.2.3.4')).toBe(250); // window reset
  });

  it('a success clears the record; delays cap', () => {
    const l = new LoginLimiter({ max: 100 }, () => 0);
    for (let i = 0; i < 10; i++) l.fail('a');
    expect(l.fail('a')).toBe(4000);
    l.succeed('a');
    expect(l.fail('a')).toBe(250);
  });

  it('stays bounded', () => {
    const l = new LoginLimiter({ capacity: 100 }, () => 0);
    for (let i = 0; i < 1000; i++) l.fail(`10.0.${i >> 8}.${i & 255}`);
    expect(l.size).toBeLessThanOrEqual(100);
  });
});

describe('trusted proxies', () => {
  const t = TrustList.parse('127.0.0.1, 10.0.0.0/8, 192.168.1.0/24, ::1, fd00::/8, 2001:db8::/32');

  it('matches IPv4 addresses and CIDRs', () => {
    expect(t.has('127.0.0.1')).toBe(true);
    expect(t.has('127.0.0.2')).toBe(false);
    expect(t.has('10.255.0.1')).toBe(true);
    expect(t.has('11.0.0.1')).toBe(false);
    expect(t.has('192.168.1.200')).toBe(true);
    expect(t.has('192.168.2.1')).toBe(false);
  });

  it('matches IPv6 addresses and CIDRs, and IPv4-mapped IPv6 peers', () => {
    expect(t.has('::1')).toBe(true);
    expect(t.has('fd12:3456::1')).toBe(true);
    expect(t.has('fe80::1')).toBe(false);
    expect(t.has('2001:db8:1::5')).toBe(true);
    expect(t.has('2001:db9::5')).toBe(false);
    expect(t.has('::ffff:127.0.0.1')).toBe(true); // dual-stack socket view of 127.0.0.1
    expect(t.has('::ffff:8.8.8.8')).toBe(false);
  });

  it('never trusts nothing or garbage', () => {
    expect(t.has(undefined)).toBe(false);
    expect(t.has('')).toBe(false);
    expect(t.has('not-an-ip')).toBe(false);
  });

  it('refuses invalid entries', () => {
    expect(() => TrustList.parse('10.0.0.0/33')).toThrow(/prefix/);
    expect(() => TrustList.parse('nope')).toThrow(/not an IP/);
    expect(() => TrustList.parse('10.0.0.0/8/1')).toThrow();
    expect(() => TrustList.parse('::/129')).toThrow();
  });

  it('client IP: X-Forwarded-For only through a trusted peer, rightmost untrusted hop', () => {
    expect(clientIp('8.8.8.8', '1.1.1.1', t)).toBe('8.8.8.8'); // untrusted peer: header ignored
    expect(clientIp('10.0.0.5', '6.6.6.6, 1.1.1.1', t)).toBe('1.1.1.1'); // spoofed left entry ignored
    expect(clientIp('10.0.0.5', '1.1.1.1, 10.0.0.9', t)).toBe('1.1.1.1');
    expect(clientIp('::ffff:10.0.0.5', '2.2.2.2', t)).toBe('2.2.2.2');
    expect(clientIp('10.0.0.5', undefined, t)).toBe('10.0.0.5');
    expect(clientIp('10.0.0.5', '1.1.1.1', undefined)).toBe('10.0.0.5');
  });

  it('loopback detection and normalisation', () => {
    expect(['127.0.0.1', 'localhost', '::1', '127.1.2.3', '[::1]'].every(isLoopbackHost)).toBe(true);
    expect(['0.0.0.0', '::', '192.168.1.1'].some(isLoopbackHost)).toBe(false);
    expect(normalizeIp('fe80::1%en0')).toBe('fe80::1');
  });
});

describe('config', () => {
  const base = { PULSE_APP_DATABASE_URL: 'postgres://u:p@h/db' };
  const hash = 'scrypt$1024$8$1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g=';

  it('password mode needs a valid hash and a secret', () => {
    expect(() => loadConfig({ ...base, AUTH_MODE: 'password' })).toThrow(/ADMIN_PASSWORD_HASH/);
    expect(() => loadConfig({ ...base, AUTH_MODE: 'password', ADMIN_PASSWORD_HASH: 'plain', SESSION_SECRET: 's'.repeat(32) })).toThrow(/not a valid scrypt hash/);
    expect(() => loadConfig({ ...base, AUTH_MODE: 'password', ADMIN_PASSWORD_HASH: hash, SESSION_SECRET: 'short' })).toThrow();
    const c = loadConfig({ ...base, AUTH_MODE: 'password', ADMIN_PASSWORD_HASH: hash, SESSION_SECRET: 's'.repeat(32), COOKIE_SECURE: 'true' });
    expect(c.auth).toMatchObject({ mode: 'password', user: 'admin', cookieSecure: true });
  });

  it('oidc mode needs the Pulse DB, PUBLIC_URL and providers; break-glass needs a hash', () => {
    const providers = JSON.stringify([{ id: 'kc', type: 'oidc', name: 'KC', issuer: 'https://kc.example/realms/a', clientId: 'p', clientSecret: 's' }]);
    expect(() => loadConfig({ ...base, AUTH_MODE: 'oidc', PUBLIC_URL: 'https://p.example', AUTH_PROVIDERS: providers })).toThrow(/PULSE_DATABASE_URL/);
    const db = { ...base, AUTH_MODE: 'oidc', PULSE_DATABASE_URL: 'postgres://a:b@h/pulse' };
    expect(() => loadConfig({ ...db, AUTH_PROVIDERS: providers })).toThrow(/PUBLIC_URL/);
    expect(() => loadConfig({ ...db, PUBLIC_URL: 'https://p.example' })).toThrow(/AUTH_PROVIDERS/);
    expect(() => loadConfig({ ...db, PUBLIC_URL: 'https://p.example', AUTH_PROVIDERS: providers, AUTH_PASSWORD_LOGIN: 'true' })).toThrow(/ADMIN_PASSWORD_HASH/);
    const c = loadConfig({ ...db, PUBLIC_URL: 'https://p.example/pulse/', AUTH_PROVIDERS: providers, AUTH_PASSWORD_LOGIN: 'true', ADMIN_PASSWORD_HASH: hash, PULSE_ADMINS: 'kc:Alice' });
    expect(c.auth).toMatchObject({ mode: 'oidc', publicUrl: 'https://p.example/pulse', password: { user: 'admin' } });
    expect(c.pulseDatabaseUrl).toBe('postgres://a:b@h/pulse');
    expect(c.admins).toEqual(['kc:alice']);
  });

  it('PULSE_DATABASE_URL is Pulse\'s own database, not a single app', () => {
    expect(() => loadConfig({ PULSE_DATABASE_URL: 'postgres://u:p@h/db' })).toThrow(/PULSE_APP_DATABASE_URL.*own database/);
    expect(loadConfig({ PULSE_APP_DATABASE_URL: 'postgres://u:p@h/db', PULSE_APP_NAME: 'Shop' }).apps[0]).toMatchObject({ id: 'shop' });
  });

  it('proxy mode refuses to start without TRUSTED_PROXIES', () => {
    expect(() => loadConfig({ ...base, AUTH_MODE: 'proxy' })).toThrow(/TRUSTED_PROXIES/);
    expect(() => loadConfig({ ...base, AUTH_MODE: 'proxy', TRUSTED_PROXIES: '10.0.0.0/40' })).toThrow(/prefix/);
    const c = loadConfig({ ...base, AUTH_MODE: 'proxy', TRUSTED_PROXIES: '127.0.0.1,::1', AUTH_PROXY_EMAIL_HEADER: 'X-Forwarded-Email' });
    expect(c.auth).toMatchObject({ mode: 'proxy', header: 'X-Forwarded-User', emailHeader: 'X-Forwarded-Email' });
  });
});
