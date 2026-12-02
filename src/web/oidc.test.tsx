import { Hono } from 'hono';
import { beforeAll, describe, expect, it } from 'vitest';
import { hashPassword } from '../auth/password.js';
import type { Principal } from '../auth/principal.js';
import { FakeGithub, FakeOidcProvider, type FakeUser } from '../auth/providers/fake-idp.js';
import { githubProvider } from '../auth/providers/github.js';
import { oidcProvider } from '../auth/providers/oidc.js';
import type { AuthConfig } from '../config.js';
import { memoryStore } from '../store/memory.js';
import { LOGIN_STATE_COOKIE, mountAuth, SESSION_COOKIE, type AuthEnv } from './auth.js';
import { csrfToken } from './csrf.js';
import { CSP, securityHeaders } from './security.js';

/**
 * AUTH_MODE=oidc end to end in-process: login page → POST /auth/:id/login → fake IdP → callback →
 * server-side session (memory store) → principal; plus the hardening of the login transaction.
 */

const PUBLIC = 'http://pulse.test';
const PASSWORD = 'break glass please';
let HASH = '';
beforeAll(async () => {
  HASH = await hashPassword(PASSWORD, { N: 1024, r: 8, p: 1 });
});

const alice: FakeUser = { sub: 'u-alice', claims: { preferred_username: 'alice', name: 'Alice', email: 'alice@example.com', email_verified: true, groups: ['ops'] } };
const carol: FakeUser = { sub: 'u-carol', claims: { preferred_username: 'carol', name: 'Carol', email: 'carol@example.com', email_verified: true, groups: [] } };

function setup(opts: { allowedGroups?: string[]; password?: boolean; admins?: string[] } = {}) {
  let clock = Date.UTC(2026, 11, 1, 12);
  const now = () => clock;
  const idp = new FakeOidcProvider();
  const gh = new FakeGithub();
  const store = memoryStore();
  const auth: AuthConfig = {
    mode: 'oidc',
    providers: [],
    publicUrl: PUBLIC,
    password: opts.password ? { user: 'admin', hash: HASH } : undefined,
    sessionSecret: 's'.repeat(40),
    cookieSecure: 'auto',
  };
  const kc = oidcProvider(
    { id: 'keycloak', type: 'oidc', name: 'Keycloak', issuer: idp.issuer, clientId: idp.clientId, clientSecret: idp.clientSecret, scopes: ['openid'], groupsClaim: 'groups', trustEmail: false, allowHttp: false, allowedGroups: opts.allowedGroups },
    { fetch: idp.fetch },
  );
  const github = githubProvider(
    { id: 'github', type: 'github', name: 'GitHub', clientId: gh.clientId, clientSecret: gh.clientSecret, teamsAsGroups: true, webUrl: 'https://github.com', apiUrl: 'https://api.github.com', allowHttp: false, allowedOrgs: ['acme'] },
    { fetch: gh.fetch },
  );
  const app = new Hono<AuthEnv>();
  app.use(securityHeaders());
  mountAuth(app, auth, { now, store, admins: opts.admins ?? [], loginProviders: [kc, github], sleep: async () => undefined });
  app.get('/who', (c) => c.json(c.get('principal')));
  app.get('/csrf', (c) => c.text(csrfToken(c)));
  app.get('/apps/x/overview', (c) => c.text('overview'));
  return { app, idp, gh, store, advance: (ms: number) => (clock += ms) };
}
type Setup = ReturnType<typeof setup>;

/** A tiny cookie jar keyed by name (path ignored; tests stay on one host). */
class Jar {
  readonly m = new Map<string, string>();
  take(res: Response): Response {
    for (const sc of res.headers.getSetCookie()) {
      const [kv] = sc.split(';');
      const i = kv!.indexOf('=');
      const v = kv!.slice(i + 1);
      if (/Max-Age=0/i.test(sc) || v === '') this.m.delete(kv!.slice(0, i));
      else this.m.set(kv!.slice(0, i), v);
    }
    return res;
  }
  get header() {
    return [...this.m].map(([k, v]) => `${k}=${v}`).join('; ');
  }
}

const SAME = { 'Sec-Fetch-Site': 'same-origin' };

async function req(s: Setup, jar: Jar, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (jar.header) headers.set('Cookie', jar.header);
  return jar.take(await s.app.request(path.startsWith('http') ? path : `${PUBLIC}${path}`, { ...init, headers }));
}

async function startLogin(s: Setup, jar: Jar, provider = 'keycloak', next = '') {
  const page = await req(s, jar, `/login${next ? `?next=${encodeURIComponent(next)}` : ''}`);
  const html = await page.text();
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
  const res = await req(s, jar, `/auth/${provider}/login`, { method: 'POST', body: new URLSearchParams({ csrf, next }), headers: SAME });
  return { res, html, idpUrl: res.headers.get('location') ?? '' };
}

async function signIn(s: Setup, user: FakeUser, next = '') {
  const jar = new Jar();
  const { idpUrl } = await startLogin(s, jar, 'keycloak', next);
  const cb = s.idp.authorize(idpUrl, user);
  const res = await req(s, jar, cb.href);
  return { jar, res, cb };
}

const who = async (s: Setup, jar: Jar) => (await req(s, jar, '/who')).json() as Promise<Principal>;

describe('AUTH_MODE=oidc: login page', () => {
  it('one button per provider, no password form unless break-glass; CSP intact, no inline script', async () => {
    const s = setup();
    const res = await req(s, new Jar(), '/login');
    const html = await res.text();
    // Same policy, except form-action also allows the IdPs (the start POST redirects there).
    expect(res.headers.get('Content-Security-Policy')).toBe(CSP.replace("form-action 'self'", "form-action 'self' https://idp.test https://github.com"));
    expect(html).toContain('Continue with Keycloak');
    expect(html).toContain('Continue with GitHub');
    expect(html).toContain('action="/auth/keycloak/login"');
    expect(html).not.toContain('name="password"');
    expect(html).not.toContain('login-or');
    expect(html).not.toMatch(/<script>|style="/);

    const bg = await (await req(setup({ password: true }), new Jar(), '/login')).text();
    expect(bg).toContain('class="login-or"');
    expect(bg).toMatch(/placeholder="Username"[^>]*autocomplete="username"|autocomplete="username"[^>]*placeholder="Username"/);
    expect(bg).toContain('autocomplete="current-password"');
  });

  it('shows a clear message for each known ?error= code, nothing for unknown ones', async () => {
    const s = setup();
    for (const [code, text] of [
      ['org', 'organization'],
      ['domain', 'domain'],
      ['group', 'group'],
      ['disabled', 'disabled'],
      ['provider', 'identity provider'],
      ['expired', 'expired'],
    ]) {
      expect(await (await req(s, new Jar(), `/login?error=${code}`)).text()).toContain(text);
    }
    expect(await (await req(s, new Jar(), '/login?error=<b>x</b>')).text()).not.toContain('role="alert"');
  });
});

describe('AUTH_MODE=oidc: the code flow', () => {
  it('signs in: user, identity and groups stored, server-side session, principal with groups', async () => {
    const s = setup();
    const jar = new Jar();
    const { res, idpUrl } = await startLogin(s, jar, 'keycloak', '/apps/x/overview');
    expect(res.status).toBe(303);
    expect(idpUrl).toMatch(/^https:\/\/idp\.test\/realms\/pulse\/auth\?/);
    expect(new URL(idpUrl).searchParams.get('redirect_uri')).toBe(`${PUBLIC}/auth/keycloak/callback`);
    const stateCookie = res.headers.getSetCookie().find((c) => c.startsWith(`${LOGIN_STATE_COOKIE}=`))!;
    expect(stateCookie).toMatch(/HttpOnly/);
    expect(stateCookie).toMatch(/SameSite=Lax/);
    expect(stateCookie).toMatch(/Path=\/auth/);
    expect(stateCookie).toMatch(/Max-Age=600/);

    const cb = await req(s, jar, s.idp.authorize(idpUrl, alice).href);
    expect(cb.status).toBe(303);
    expect(cb.headers.get('location')).toBe('/apps/x/overview');
    expect(jar.m.has(LOGIN_STATE_COOKIE)).toBe(false);
    expect(jar.m.get(SESSION_COOKIE)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.store.sessionRows.size).toBe(1);
    expect(await who(s, jar)).toEqual({ userId: expect.any(String), name: 'Alice', email: 'alice@example.com', isAdmin: false, groups: ['keycloak:ops'], via: 'oidc' });
    // Signed in: /login goes on to next.
    expect((await req(s, jar, '/login?next=/apps/x/overview')).headers.get('location')).toBe('/apps/x/overview');
  });

  it('a second login of the same identity reuses the user and refreshes groups', async () => {
    const s = setup();
    const a = await signIn(s, alice);
    const id = (await who(s, a.jar)).userId;
    const b = await signIn(s, { ...alice, claims: { ...alice.claims, groups: ['viewers'] } });
    expect(await who(s, b.jar)).toMatchObject({ userId: id, groups: ['keycloak:viewers'] });
    expect(s.store.usersById.size).toBe(1);
  });

  it('PULSE_ADMINS makes a matching user admin at sign-in', async () => {
    const s = setup({ admins: ['keycloak:alice'] });
    expect(await who(s, (await signIn(s, alice)).jar)).toMatchObject({ isAdmin: true });
    expect(await who(s, (await signIn(s, carol)).jar)).toMatchObject({ isAdmin: false });
  });

  it('never redirects off-site after sign-in', async () => {
    const s = setup();
    for (const next of ['//evil.example', 'https://evil.example/', '/\\evil.example']) {
      expect((await signIn(s, alice, next)).res.headers.get('location')).toBe('/');
    }
  });

  it('refuses a replayed callback, a missing/tampered/expired state cookie, a forged state and another provider', async () => {
    const s = setup();
    // Replay: the same callback (and cookie) twice.
    const jar = new Jar();
    const { idpUrl } = await startLogin(s, jar);
    const cb = s.idp.authorize(idpUrl, alice).href;
    const saved = jar.m.get(LOGIN_STATE_COOKIE)!;
    expect((await req(s, jar, cb)).headers.get('location')).not.toMatch(/error/);
    const replay = new Jar();
    replay.m.set(LOGIN_STATE_COOKIE, saved);
    expect((await req(s, replay, cb)).headers.get('location')).toBe('/login?error=expired');

    // No cookie at all (e.g. a callback URL opened in another browser).
    const j2 = new Jar();
    const r2 = await startLogin(s, j2);
    expect((await req(s, new Jar(), s.idp.authorize(r2.idpUrl, alice).href)).headers.get('location')).toBe('/login?error=expired');

    // Tampered cookie.
    const j3 = new Jar();
    const r3 = await startLogin(s, j3);
    const c3 = j3.m.get(LOGIN_STATE_COOKIE)!;
    j3.m.set(LOGIN_STATE_COOKIE, c3.slice(0, -4) + (c3.endsWith('AAAA') ? 'BBBB' : 'AAAA'));
    expect((await req(s, j3, s.idp.authorize(r3.idpUrl, alice).href)).headers.get('location')).toBe('/login?error=expired');

    // Forged state in the callback.
    const j4 = new Jar();
    const r4 = await startLogin(s, j4);
    const forged = s.idp.authorize(r4.idpUrl, alice);
    forged.searchParams.set('state', 'attacker');
    expect((await req(s, j4, forged.href)).headers.get('location')).toBe('/login?error=expired');

    // Expired: more than 10 minutes at the IdP.
    const j5 = new Jar();
    const r5 = await startLogin(s, j5);
    s.advance(10 * 60_000 + 1);
    expect((await req(s, j5, s.idp.authorize(r5.idpUrl, alice).href)).headers.get('location')).toBe('/login?error=expired');

    // A transaction for keycloak can't complete at /auth/github/callback.
    const j6 = new Jar();
    const r6 = await startLogin(s, j6);
    const other = s.idp.authorize(r6.idpUrl, alice);
    expect((await req(s, j6, `/auth/github/callback${other.search}`)).headers.get('location')).toBe('/login?error=expired');

    expect(s.store.sessionRows.size).toBe(1);
  });

  it('prefetch on callback does not consume the login state; concurrent duplicate callbacks both receive the session cookie', async () => {
    const s = setup();
    const jar = new Jar();
    const { idpUrl } = await startLogin(s, jar, 'keycloak', '/apps/x/overview');
    const cb = s.idp.authorize(idpUrl, alice);

    // Speculative browser prefetch must be rejected without consuming pulse_login.
    const pre = await req(s, jar, cb.href, { headers: { 'Sec-Purpose': 'prefetch' } });
    expect(pre.status).toBe(400);
    expect(s.store.sessionRows.size).toBe(0);

    // Two concurrent callbacks for the same (tx.id, state): both redirect to next and both carry Set-Cookie.
    const cookieHeader = jar.header;
    const [r1, r2] = await Promise.all([
      s.app.request(cb.href, { headers: { Cookie: cookieHeader } }),
      s.app.request(cb.href, { headers: { Cookie: cookieHeader } }),
    ]);
    expect(r1.status).toBe(303);
    expect(r2.status).toBe(303);
    expect(r1.headers.get('location')).toBe('/apps/x/overview');
    expect(r2.headers.get('location')).toBe('/apps/x/overview');
    const c1 = r1.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    const c2 = r2.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));
    expect(c1).toBeTruthy();
    expect(c2).toBe(c1);
    expect(s.store.sessionRows.size).toBe(1);
  });

  it('the start needs CSRF; unknown providers are 404', async () => {
    const s = setup();
    const jar = new Jar();
    await req(s, jar, '/login');
    expect((await req(s, jar, '/auth/keycloak/login', { method: 'POST', body: new URLSearchParams({ csrf: 'nope' }), headers: SAME })).status).toBe(403);
    expect((await req(s, jar, '/auth/nope/login', { method: 'POST', body: new URLSearchParams({}), headers: SAME })).status).toBe(404);
    expect((await req(s, jar, '/auth/nope/callback?state=x')).status).toBe(404);
  });

  it('policy refusals and IdP errors land on the login page with a reason, and no session', async () => {
    const s = setup({ allowedGroups: ['ops'] });
    expect((await signIn(s, carol)).res.headers.get('location')).toBe('/login?error=group');
    const jar = new Jar();
    const { idpUrl } = await startLogin(s, jar);
    expect((await req(s, jar, s.idp.authorize(idpUrl, alice, { error: 'access_denied' }).href)).headers.get('location')).toBe('/login?error=cancelled');
    const j2 = new Jar();
    const r2 = await startLogin(s, j2);
    s.idp.tamper = { nonce: 'evil' };
    expect((await req(s, j2, s.idp.authorize(r2.idpUrl, alice).href)).headers.get('location')).toBe('/login?error=provider');
    expect(s.store.sessionRows.size).toBe(0);
  });

  it('GitHub: org gate and teams as groups', async () => {
    const s = setup();
    const go = async (orgs: string[]) => {
      const jar = new Jar();
      const { idpUrl } = await startLogin(s, jar, 'github');
      expect(new URL(idpUrl).searchParams.get('code_challenge_method')).toBe('S256');
      const cb = s.gh.authorize(idpUrl, { id: 7, login: 'octocat', orgs, teams: [{ org: 'acme', slug: 'sre' }] });
      return { jar, res: await req(s, jar, cb.href) };
    };
    expect((await go(['initech'])).res.headers.get('location')).toBe('/login?error=org');
    const ok = await go(['acme']);
    expect(ok.res.headers.get('location')).toBe('/');
    expect(await who(s, ok.jar)).toMatchObject({ name: 'octocat', groups: ['github:acme', 'github:acme/sre'], via: 'oidc' });
  });
});

describe('AUTH_MODE=oidc: sessions', () => {
  it('disabling a user signs them out on the next request, and they cannot sign in again', async () => {
    const s = setup();
    const { jar } = await signIn(s, alice);
    const { userId } = await who(s, jar);
    s.store.usersById.get(userId!)!.disabled = true;
    const res = await req(s, jar, '/apps/x/overview');
    expect(res.status).toBe(302);
    expect(res.headers.get('location')).toBe('/login?next=%2Fapps%2Fx%2Foverview');
    expect((await signIn(s, alice)).res.headers.get('location')).toBe('/login?error=disabled');
  });

  it('slides with activity, ends after 12 h idle', async () => {
    const s = setup();
    const { jar } = await signIn(s, alice);
    s.advance(11 * 3_600_000);
    expect((await req(s, jar, '/who')).status).toBe(200);
    s.advance(11 * 3_600_000);
    expect((await req(s, jar, '/who')).status).toBe(200);
    s.advance(12 * 3_600_000 + 1);
    expect((await req(s, jar, '/who')).status).toBe(302);
  });

  it('logout needs CSRF and deletes the session row; a new sign-in replaces the old session', async () => {
    const s = setup();
    const { jar } = await signIn(s, alice);
    const c0 = await (await req(s, jar, '/csrf')).text();
    const again = await req(s, jar, '/auth/keycloak/login', { method: 'POST', body: new URLSearchParams({ csrf: c0 }), headers: SAME });
    await req(s, jar, s.idp.authorize(again.headers.get('location')!, alice).href);
    expect(s.store.sessionRows.size).toBe(1); // the old one was revoked at sign-in
    expect((await req(s, jar, '/logout', { method: 'POST', body: new URLSearchParams({ csrf: 'x' }), headers: SAME })).status).toBe(403);
    const csrf = await (await req(s, jar, '/csrf')).text();
    const out = await req(s, jar, '/logout', { method: 'POST', body: new URLSearchParams({ csrf }), headers: SAME });
    expect(out.headers.get('location')).toBe('/login');
    expect(s.store.sessionRows.size).toBe(0);
    expect(jar.m.has(SESSION_COOKIE)).toBe(false);
  });

  it('break-glass password login creates a DB session for the admin user', async () => {
    const s = setup({ password: true });
    const jar = new Jar();
    const html = await (await req(s, jar, '/login')).text();
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)![1]!;
    const res = await req(s, jar, '/login', { method: 'POST', body: new URLSearchParams({ csrf, user: 'admin', password: PASSWORD, next: '/apps/x/overview' }), headers: SAME });
    expect(res.headers.get('location')).toBe('/apps/x/overview');
    expect(await who(s, jar)).toEqual({ userId: expect.any(String), name: 'admin', isAdmin: true, groups: [], via: 'password' });
    expect([...s.store.identities.keys()]).toEqual(['password\u0000admin']);
  });
});
