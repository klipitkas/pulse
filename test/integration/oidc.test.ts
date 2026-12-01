import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Principal } from '../../src/auth/principal.js';
import { parseProviders, type AuthConfig } from '../../src/config.js';
import { connectPulseDb, pgStore, type PulseStore, type Sql } from '../../src/store/db.js';
import { migrate } from '../../src/store/migrations.js';
import { csrfToken } from '../../src/web/csrf.js';
import { mountAuth, type AuthEnv } from '../../src/web/auth.js';

/**
 * The full Authorization Code flow against the dev Keycloak (`docker compose --profile auth up -d keycloak`,
 * realm docker/keycloak/pulse-realm.json) with a headless HTTP client: Pulse's start → Keycloak's login
 * form (posted like a browser would) → Pulse's callback → server-side session in Postgres (pulse_app_test).
 * Skipped when Keycloak or the compose Postgres isn't up.
 */

const KC = process.env.KEYCLOAK_URL ?? 'http://127.0.0.1:8180';
const ISSUER = `${KC}/realms/pulse`;
const PUBLIC = 'http://127.0.0.1:3250'; // the redirect URI registered in the realm
const DB = process.env.PULSE_TEST_DATABASE_URL ?? 'postgres://pulse_app:pulse_app_dev@localhost:5433/pulse_app_test';

async function up(): Promise<boolean> {
  try {
    const r = await fetch(`${ISSUER}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(2000) });
    if (!r.ok) return false;
    const sql = postgres(DB, { max: 1, connect_timeout: 2, onnotice: () => undefined });
    try {
      await sql`SELECT 1`;
    } finally {
      await sql.end({ timeout: 1 });
    }
    return true;
  } catch {
    return false;
  }
}
const available = await up();

/** Cookies per host, enough for Keycloak's session cookies and Pulse's. */
class Browser {
  readonly jars = new Map<string, Map<string, string>>();
  constructor(readonly pulse: Hono<AuthEnv>) {}

  #jar(host: string) {
    let j = this.jars.get(host);
    if (!j) this.jars.set(host, (j = new Map()));
    return j;
  }

  async request(url: string, init: RequestInit = {}): Promise<Response> {
    const u = new URL(url);
    const jar = this.#jar(u.host);
    const headers = new Headers(init.headers);
    if (jar.size) headers.set('Cookie', [...jar].map(([k, v]) => `${k}=${v}`).join('; '));
    const res = u.origin === PUBLIC ? await this.pulse.request(url, { ...init, headers }) : await fetch(url, { ...init, headers, redirect: 'manual' });
    for (const sc of res.headers.getSetCookie()) {
      const [kv] = sc.split(';');
      const i = kv!.indexOf('=');
      const v = kv!.slice(i + 1);
      if (/Max-Age=0/i.test(sc) || /expires=Thu, 01 Jan 1970/i.test(sc) || v === '') jar.delete(kv!.slice(0, i));
      else jar.set(kv!.slice(0, i), v);
    }
    return res;
  }

  /** Follows redirects (GET), returning the final response and the URL it came from. */
  async follow(res: Response, from: string): Promise<{ res: Response; url: string }> {
    let url = from;
    for (let i = 0; i < 10 && res.status >= 300 && res.status < 400; i++) {
      url = new URL(res.headers.get('location')!, url).href;
      res = await this.request(url);
    }
    return { res, url };
  }
}

const decode = (s: string) => s.replace(/&amp;/g, '&').replace(/&#x2F;/g, '/').replace(/&#61;/g, '=');

async function signIn(pulse: Hono<AuthEnv>, username: string, password: string, next = '/apps/storefront/overview') {
  const b = new Browser(pulse);
  const csrf = await (await b.request(`${PUBLIC}/csrf`)).text();
  const start = await b.request(`${PUBLIC}/auth/keycloak/login`, {
    method: 'POST',
    body: new URLSearchParams({ csrf, next }),
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  expect(start.status).toBe(303);
  // Keycloak's login page.
  const { res: page, url: pageUrl } = await b.follow(start, `${PUBLIC}/auth/keycloak/login`);
  expect(page.status).toBe(200);
  const html = await page.text();
  const action = /<form[^>]*id="kc-form-login"[^>]*action="([^"]+)"/.exec(html)?.[1];
  expect(action, 'Keycloak login form').toBeTruthy();
  const posted = await b.request(new URL(decode(action!), pageUrl).href, {
    method: 'POST',
    body: new URLSearchParams({ username, password, credentialId: '' }),
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  });
  // Keycloak → Pulse callback → next.
  const { res, url } = await b.follow(posted, pageUrl);
  return { b, res, url };
}

describe.skipIf(!available)('AUTH_MODE=oidc against the dev Keycloak', () => {
  let sql: Sql;
  let store: PulseStore;
  let pulse: Hono<AuthEnv>;

  beforeAll(async () => {
    sql = connectPulseDb(DB);
    await sql.unsafe('DROP SCHEMA IF EXISTS pulse_app CASCADE');
    await migrate(sql);
    store = pgStore(sql);
    const providers = parseProviders(
      JSON.stringify([{ id: 'keycloak', type: 'oidc', name: 'Keycloak', issuer: ISSUER, clientId: 'pulse', clientSecret: 'env:KC_SECRET', groupsClaim: 'groups' }]),
      { KC_SECRET: 'pulse-dev-secret' },
    );
    const auth: AuthConfig = { mode: 'oidc', providers, publicUrl: PUBLIC, cookieSecure: false };
    pulse = new Hono<AuthEnv>();
    pulse.get('/csrf', (c) => c.text(csrfToken(c))); // public, like the login page's form token
    mountAuth(pulse, auth, { store, admins: ['keycloak:alice'] });
    pulse.get('/who', (c) => c.json(c.get('principal')));
    pulse.get('/apps/storefront/overview', (c) => c.text('overview'));
  });
  afterAll(async () => {
    await sql?.end({ timeout: 1 });
  });

  it.each([
    ['alice', 'alice-dev-password', ['keycloak:ops'], true],
    ['bob', 'bob-dev-password', ['keycloak:viewers'], false],
    ['carol', 'carol-dev-password', [], false],
  ])('%s signs in with the right groups', async (user, password, groups, isAdmin) => {
    const { b, res, url } = await signIn(pulse, user, password);
    expect(url).toBe(`${PUBLIC}/apps/storefront/overview`);
    expect(await res.text()).toBe('overview');
    const me = (await (await b.request(`${PUBLIC}/who`)).json()) as Principal;
    expect(me).toMatchObject({ userId: expect.any(String), email: `${user}@example.com`, groups, isAdmin, via: 'oidc' });
    const [row] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pulse_app.identities WHERE provider = 'keycloak' AND username = ${user}`;
    expect(row!.n).toBe(1);
  });

  it('a wrong password stays on Keycloak; logout deletes the session', async () => {
    const bad = await signIn(pulse, 'bob', 'wrong');
    expect(bad.url.startsWith(KC)).toBe(true);

    const { b } = await signIn(pulse, 'bob', 'bob-dev-password');
    const before = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pulse_app.sessions`;
    const csrf = await (await b.request(`${PUBLIC}/csrf`)).text();
    const out = await b.request(`${PUBLIC}/logout`, { method: 'POST', body: new URLSearchParams({ csrf }), headers: { 'Sec-Fetch-Site': 'same-origin' } });
    expect(out.headers.get('location')).toBe('/login');
    const after = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM pulse_app.sessions`;
    expect(after[0]!.n).toBe(before[0]!.n - 1);
    expect((await b.request(`${PUBLIC}/who`)).status).toBe(302);
  });
});
