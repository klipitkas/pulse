import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createActionService } from '../actions/index.js';
import { createApp } from '../app.js';
import { TrustList } from '../auth/net.js';
import { hashPassword } from '../auth/password.js';
import type { AuthConfig, Config } from '../config.js';
import { AppRegistry } from '../registry.js';
import type { WorkflowRow } from '../sysdb/types.js';
import { Hono } from 'hono';
import { authStartupNotes, mountAuth, type AuthEnv } from './auth.js';
import { fakeClientFactory, memoryAuditStore } from './fake-actions.js';
import { FakeReader } from './fake-reader.js';
import { CSP } from './security.js';
import { memoryStore } from '../store/memory.js';

const NOW = Date.UTC(2026, 11, 1, 12);
const APP = { id: 'demo', name: 'Demo', databaseUrl: 'fake://demo', schema: 'dbos' };
const SECRET = 'k'.repeat(40);
const PASSWORD = 'correct horse battery staple';
let HASH = '';

beforeAll(async () => {
  HASH = await hashPassword(PASSWORD, { N: 1024, r: 8, p: 1 });
});

afterEach(() => vi.restoreAllMocks());

const passwordAuth = (): AuthConfig => ({ mode: 'password', user: 'admin', hash: HASH, sessionSecret: SECRET, cookieSecure: 'auto' });

function setup(auth: AuthConfig, now = () => NOW) {
  const reader = new FakeReader({ now: NOW });
  const registry = new AppRegistry([APP], () => reader);
  const audit = memoryAuditStore();
  const config = { auth, actionsEnabled: true, pollIntervalS: 5, queryTimeoutMs: 1000, apps: [APP] } as unknown as Config;
  const actions = createActionService(config, { readerFor: () => reader, clientFactory: fakeClientFactory(() => reader), auditFactory: () => audit });
  const app = createApp({ config, registry, actions, now });
  return { app, reader, actions };
}

type App = ReturnType<typeof setup>['app'];
const peer = (ip: string) => ({ incoming: { socket: { remoteAddress: ip } } });

/** Cookies from Set-Cookie headers, merged into a jar string. */
function jar(res: Response, prev = ''): string {
  const m = new Map(prev ? prev.split('; ').map((kv) => kv.split('=', 2) as [string, string]) : []);
  for (const sc of res.headers.getSetCookie()) {
    const [kv] = sc.split(';');
    const i = kv!.indexOf('=');
    const v = kv!.slice(i + 1);
    if (/Max-Age=0/i.test(sc) || v === '') m.delete(kv!.slice(0, i));
    else m.set(kv!.slice(0, i), v);
  }
  return [...m].map(([k, v]) => `${k}=${v}`).join('; ');
}

async function loginForm(app: App, ip = '10.1.1.1') {
  const res = await app.request('/login', {}, peer(ip));
  const html = await res.text();
  return { res, html, cookie: jar(res), csrf: /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? '' };
}

async function login(app: App, opts: { password?: string; user?: string; next?: string; ip?: string } = {}) {
  const f = await loginForm(app, opts.ip);
  const res = await app.request(
    '/login',
    {
      method: 'POST',
      body: new URLSearchParams({ csrf: f.csrf, user: opts.user ?? 'admin', password: opts.password ?? PASSWORD, next: opts.next ?? '' }),
      headers: { Cookie: f.cookie, 'Sec-Fetch-Site': 'same-origin' },
    },
    peer(opts.ip ?? '10.1.1.1'),
  );
  return { res, cookie: jar(res, f.cookie) };
}

describe('AUTH_MODE=password: signed out', () => {
  it('full pages redirect to /login?next=…', async () => {
    const { app } = setup(passwordAuth());
    const res = await app.request('/apps/demo/workflows?status=ERROR');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/login?next=%2Fapps%2Fdemo%2Fworkflows%3Fstatus%3DERROR');
  });

  it('htmx requests get 401 + HX-Redirect back to the current page', async () => {
    const { app } = setup(passwordAuth());
    const res = await app.request('/apps/demo/workflows?cursor=x', { headers: { 'HX-Request': 'true', 'HX-Target': 'table', 'HX-Current-URL': 'http://localhost/apps/demo/overview?range=7d' } });
    expect(res.status).toBe(401);
    expect(res.headers.get('HX-Redirect')).toBe('/login?next=%2Fapps%2Fdemo%2Foverview%3Frange%3D7d');
    // A foreign HX-Current-URL is not used.
    const res2 = await app.request('/apps/demo/overview', { headers: { 'HX-Request': 'true', 'HX-Current-URL': 'https://evil.example/x' } });
    expect(res2.headers.get('HX-Redirect')).toBe('/login');
  });

  it('the SSE stream answers 401 (no redirect)', async () => {
    const { app } = setup(passwordAuth());
    const res = await app.request('/apps/demo/events', { headers: { Accept: 'text/event-stream' } });
    expect(res.status).toBe(401);
    expect(res.headers.get('Location')).toBeNull();
    expect(res.headers.get('Content-Type')).not.toContain('event-stream');
  });

  it('action POSTs are refused (redirect to login), nothing runs', async () => {
    const { app, reader } = setup(passwordAuth());
    const wf = (await reader.listWorkflows({}, undefined, 1000)).rows.find((w: WorkflowRow) => w.status === 'PENDING')!;
    const res = await app.request(`/apps/demo/workflows/${wf.id}/actions/cancel`, { method: 'POST', body: new URLSearchParams({ csrf: 'x' }) });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toMatch(/^\/login/);
    expect((await reader.getWorkflow(wf.id))!.status).toBe('PENDING');
  });

  it('/healthz, /readyz and /static stay public', async () => {
    const { app } = setup(passwordAuth());
    expect((await app.request('/healthz')).status).toBe(200);
    expect([200, 503]).toContain((await app.request('/readyz')).status);
    expect((await app.request('/static/pulse.css')).status).toBe(200);
  });

  it('a forged or foreign-secret session cookie is treated as signed out', async () => {
    const { app } = setup(passwordAuth());
    const other = setup({ ...passwordAuth(), sessionSecret: 'z'.repeat(40) } as AuthConfig);
    const { cookie } = await login(other.app);
    expect((await app.request('/apps/demo/overview', { headers: { Cookie: cookie } })).status).toBe(302);
    expect((await app.request('/apps/demo/overview', { headers: { Cookie: 'pulse_session=e30.AAAA' } })).status).toBe(302);
  });
});

describe('AUTH_MODE=password: login page and sign-in', () => {
  it('renders the login page with CSRF, no inline script or style, CSP unchanged', async () => {
    const { app } = setup(passwordAuth());
    const { res, html, cookie, csrf } = await loginForm(app);
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Security-Policy')).toBe(CSP);
    expect(cookie).toContain('pulse_csrf=');
    expect(csrf).not.toBe('');
    expect(html).toContain('type="password"');
    expect(html).toContain('autocomplete="current-password"');
    expect(html).toContain('class="btn btn-primary login-submit"');
    // Plain inputs with placeholders, and a (visually hidden) label for each.
    expect(html).toContain('<label class="sr-only" for="login-user">Username</label>');
    expect(html).toContain('<label class="sr-only" for="login-password">Password</label>');
    expect(html).toMatch(/id="login-user"[^>]*placeholder="Username"[^>]*autocomplete="username"/);
    expect(html).toMatch(/id="login-password"[^>]*placeholder="Password"[^>]*autocomplete="current-password"/);
    expect(html).toContain('data-component="password-toggle"');
    expect(html).not.toContain('control-label');
    expect(html).not.toContain('role="alert"'); // no error until a failed attempt
    expect(html).not.toMatch(/<script>|<script(?![^>]*\bsrc=)[^>]*>|style=|\son[a-z]+=/i);
    expect(html).not.toContain('class="shell"');
  });

  it('signs in with the right password and follows a safe next=', async () => {
    const { app } = setup(passwordAuth());
    const { res, cookie } = await login(app, { next: '/apps/demo/queues' });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/apps/demo/queues');
    const sc = res.headers.getSetCookie().find((c) => c.startsWith('pulse_session='))!;
    expect(sc).toMatch(/HttpOnly/);
    expect(sc).toMatch(/SameSite=Lax/);
    expect(sc).toMatch(/Path=\//);
    expect(sc).not.toMatch(/Secure/); // plain http, COOKIE_SECURE=auto
    const page = await app.request('/apps/demo/overview', { headers: { Cookie: cookie } });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('class="acct"');
    expect(html).toContain('action="/logout"');
    expect(html).toContain('Sign out');
  });

  it('never redirects off-site after login', async () => {
    const { app } = setup(passwordAuth());
    for (const next of ['https://evil.example/', '//evil.example', '/\\evil.example']) {
      const { res } = await login(app, { next });
      expect(res.headers.get('Location')).toBe('/');
    }
  });

  it('Secure cookie behind HTTPS (X-Forwarded-Proto) or with COOKIE_SECURE=true', async () => {
    const { app } = setup({ ...passwordAuth(), cookieSecure: true } as AuthConfig);
    const { res } = await login(app);
    expect(res.headers.getSetCookie().find((c) => c.startsWith('pulse_session='))).toMatch(/Secure/);
    const auto = setup(passwordAuth());
    const f = await loginForm(auto.app);
    const r = await auto.app.request('/login', { method: 'POST', body: new URLSearchParams({ csrf: f.csrf, user: 'admin', password: PASSWORD }), headers: { Cookie: f.cookie, 'X-Forwarded-Proto': 'https' } }, peer('10.1.1.1'));
    expect(r.headers.getSetCookie().find((c) => c.startsWith('pulse_session='))).toMatch(/Secure/);
  });

  it('a wrong password or a wrong user gives the same message', async () => {
    const { app } = setup(passwordAuth());
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const a = await login(app, { password: 'wrong password!!' });
    const b = await login(app, { user: 'root', ip: '10.1.1.2' });
    expect(a.res.status).toBe(401);
    expect(b.res.status).toBe(401);
    const ta = await a.res.text();
    const tb = await b.res.text();
    expect(ta).toContain('Incorrect username or password.');
    expect(tb).toContain('Incorrect username or password.');
    expect(a.res.headers.getSetCookie().some((c) => c.startsWith('pulse_session='))).toBe(false);
    // Logged without the password.
    const logged = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(logged).toContain('failed login for user "admin" from 10.1.1.1');
    expect(logged).not.toContain('wrong password');
  }, 20_000);

  it('rejects a login POST without a valid CSRF token', async () => {
    const { app } = setup(passwordAuth());
    const res = await app.request('/login', { method: 'POST', body: new URLSearchParams({ user: 'admin', password: PASSWORD, csrf: 'nope' }) }, peer('10.1.1.1'));
    expect(res.status).toBe(403);
    expect(res.headers.getSetCookie().some((c) => c.startsWith('pulse_session='))).toBe(false);
  });

  it('rate-limits failed logins per IP (5 per 5 min), even with the right password', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    // Skip the failed-login delays (250 ms … 4 s).
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => real(fn, ms && ms >= 250 ? 0 : ms)) as typeof setTimeout);
    const { app } = setup(passwordAuth());
    for (let i = 0; i < 5; i++) expect((await login(app, { password: 'nope nope nope', ip: '10.9.9.9' })).res.status).toBe(401);
    const locked = await login(app, { ip: '10.9.9.9' });
    expect(locked.res.status).toBe(429);
    expect(locked.res.headers.get('Retry-After')).toBe('300');
    expect(await locked.res.text()).toContain('Too many failed attempts');
    // Another IP is unaffected.
    expect((await login(app, { ip: '10.9.9.8' })).res.status).toBe(303);
  }, 20_000);

  it('signed-in users visiting /login go to next', async () => {
    const { app } = setup(passwordAuth());
    const { cookie } = await login(app);
    const res = await app.request('/login?next=/apps/demo/queues', { headers: { Cookie: cookie } });
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/apps/demo/queues');
  });

  it('logout needs CSRF and clears the session', async () => {
    const { app } = setup(passwordAuth());
    const { cookie } = await login(app);
    const page = await (await app.request('/apps/demo/overview', { headers: { Cookie: cookie } })).text();
    const token = /action="\/logout"[^]*?name="csrf" value="([^"]+)"/.exec(page)![1]!;
    expect((await app.request('/logout', { method: 'POST', body: new URLSearchParams({ csrf: 'bad' }), headers: { Cookie: cookie } })).status).toBe(403);
    const res = await app.request('/logout', { method: 'POST', body: new URLSearchParams({ csrf: token }), headers: { Cookie: cookie, 'Sec-Fetch-Site': 'same-origin' } });
    expect(res.status).toBe(303);
    expect(res.headers.get('Location')).toBe('/login');
    const after = jar(res, cookie);
    expect(after).not.toContain('pulse_session=');
    expect((await app.request('/apps/demo/overview', { headers: { Cookie: after } })).status).toBe(302);
  });

  it('sessions expire after 12h idle; activity slides the expiry', async () => {
    let t = NOW;
    const { app } = setup(passwordAuth(), () => t);
    let { cookie } = await login(app);
    t += 11 * 3600_000;
    const r1 = await app.request('/apps/demo/overview', { headers: { Cookie: cookie } });
    expect(r1.status).toBe(200);
    cookie = jar(r1, cookie); // re-issued with a later exp
    t += 11 * 3600_000; // 22h after login, 11h after last use
    expect((await app.request('/apps/demo/overview', { headers: { Cookie: cookie } })).status).toBe(200);
    t += 13 * 3600_000; // idle too long
    expect((await app.request('/apps/demo/overview', { headers: { Cookie: cookie } })).status).toBe(302);
  });

  it('audits actions with the signed-in user as actor', async () => {
    const { app, reader, actions } = setup(passwordAuth());
    const { cookie } = await login(app);
    const wf = (await reader.listWorkflows({}, undefined, 1000)).rows.find((w: WorkflowRow) => w.status === 'PENDING')!;
    const url = `/apps/demo/workflows/${wf.id}/actions/cancel`;
    const dlg = await app.request(url, { headers: { Cookie: cookie, 'HX-Request': 'true' } });
    const token = /name="csrf" value="([^"]+)"/.exec(await dlg.text())![1]!;
    const res = await app.request(url, { method: 'POST', body: new URLSearchParams({ csrf: token }), headers: { Cookie: jar(dlg, cookie), 'Sec-Fetch-Site': 'same-origin' } });
    expect(res.status).toBe(303);
    const audit = await actions.recentAudit('demo', { workflowId: wf.id, limit: 5 });
    expect(audit[0]?.actor).toBe('admin');
  });
});

describe('AUTH_MODE=proxy', () => {
  const proxyAuth = (): AuthConfig => ({ mode: 'proxy', header: 'X-Forwarded-User', emailHeader: 'X-Forwarded-Email', trustedProxies: TrustList.parse('127.0.0.1, ::1, 10.0.0.0/8'), cookieSecure: 'auto' });

  it('trusts the header only from a trusted peer', async () => {
    const { app } = setup(proxyAuth());
    const h = { headers: { 'X-Forwarded-User': 'alice', 'X-Forwarded-Email': 'alice@example.com' } };
    const ok = await app.request('/apps/demo/overview', h, peer('::ffff:127.0.0.1'));
    expect(ok.status).toBe(200);
    const html = await ok.text();
    expect(html).toContain('Signed in via proxy');
    expect(html).toContain('alice');
    expect(html).not.toContain('action="/logout"');
    expect((await app.request('/apps/demo/overview', h, peer('10.20.30.40'))).status).toBe(200);
    // Untrusted peer, even with the header (and a spoofed X-Forwarded-For).
    expect((await app.request('/apps/demo/overview', { headers: { 'X-Forwarded-User': 'alice', 'X-Forwarded-For': '127.0.0.1' } }, peer('192.168.1.5'))).status).toBe(401);
    // No peer info at all.
    expect((await app.request('/apps/demo/overview', h)).status).toBe(401);
    // Trusted peer without the header.
    expect((await app.request('/apps/demo/overview', {}, peer('127.0.0.1'))).status).toBe(401);
    // SSE too.
    expect((await app.request('/apps/demo/events', {}, peer('8.8.8.8'))).status).toBe(401);
    // No login page in proxy mode.
    expect((await app.request('/login', h, peer('127.0.0.1'))).status).toBe(404);
  });

  it('audits the proxy user as actor', async () => {
    const { app, reader, actions } = setup(proxyAuth());
    const h = { 'X-Forwarded-User': 'bob' };
    const wf = (await reader.listWorkflows({}, undefined, 1000)).rows.find((w: WorkflowRow) => w.status === 'PENDING')!;
    const url = `/apps/demo/workflows/${wf.id}/actions/cancel`;
    const dlg = await app.request(url, { headers: { ...h, 'HX-Request': 'true' } }, peer('127.0.0.1'));
    const token = /name="csrf" value="([^"]+)"/.exec(await dlg.text())![1]!;
    const res = await app.request(url, { method: 'POST', body: new URLSearchParams({ csrf: token }), headers: { ...h, Cookie: jar(dlg) } }, peer('127.0.0.1'));
    expect(res.status).toBe(303);
    expect((await actions.recentAudit('demo', { workflowId: wf.id, limit: 5 }))[0]?.actor).toBe('bob');
  });
});

describe('AUTH_MODE=none', () => {
  it('stays open, no user card, actor "anonymous"', async () => {
    const { app, reader, actions } = setup({ mode: 'none' });
    const page = await app.request('/apps/demo/overview');
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain('acct-pop-who');
    expect((await app.request('/login')).status).toBe(404);
    const wf = (await reader.listWorkflows({}, undefined, 1000)).rows.find((w: WorkflowRow) => w.status === 'PENDING')!;
    const url = `/apps/demo/workflows/${wf.id}/actions/cancel`;
    const dlg = await app.request(url, { headers: { 'HX-Request': 'true' } });
    const token = /name="csrf" value="([^"]+)"/.exec(await dlg.text())![1]!;
    await app.request(url, { method: 'POST', body: new URLSearchParams({ csrf: token }), headers: { Cookie: jar(dlg) } });
    expect((await actions.recentAudit('demo', { workflowId: wf.id, limit: 5 }))[0]?.actor).toBe('anonymous');
  });

  it('warns at startup when HOST is not loopback', () => {
    expect(authStartupNotes({ auth: { mode: 'none' }, host: '0.0.0.0' })[0]).toMatchObject({ level: 'warn', text: expect.stringContaining('reachable without authentication') });
    expect(authStartupNotes({ auth: { mode: 'none' }, host: '127.0.0.1' })[0]?.level).toBe('info');
  });
});

describe('providers resolve a Principal', () => {
  const probe = (auth: AuthConfig, opts: Parameters<typeof mountAuth>[2] = {}) => {
    const seen: unknown[] = [];
    const app = new Hono<AuthEnv>();
    mountAuth(app, auth, { now: () => NOW, ...opts });
    app.get('/who', (c) => {
      seen.push(c.get('principal'));
      return c.text('ok');
    });
    return { app, seen };
  };
  const proxy = (groupsHeader?: string): AuthConfig => ({ mode: 'proxy', header: 'X-Forwarded-User', emailHeader: 'X-Forwarded-Email', groupsHeader, trustedProxies: TrustList.parse('127.0.0.1'), cookieSecure: 'auto' });

  it('none and proxy (no Pulse DB) yield admin principals', async () => {
    const none = probe({ mode: 'none' });
    await none.app.request('/who');
    const px = probe(proxy('X-Forwarded-Groups'));
    await px.app.request('/who', { headers: { 'X-Forwarded-User': 'carol', 'X-Forwarded-Groups': 'ops, /sre,,ops' } }, peer('127.0.0.1'));
    expect([...none.seen, ...px.seen]).toEqual([
      { userId: null, name: 'anonymous', isAdmin: true, groups: [], via: 'none' },
      { userId: null, name: 'carol', email: undefined, isAdmin: true, groups: ['proxy:ops', 'proxy:sre'], via: 'proxy' },
    ]);
  });

  it('proxy with the Pulse DB: upserted user, groups from the header, PULSE_ADMINS, disabled users refused', async () => {
    const store = memoryStore();
    const px = probe(proxy('X-Forwarded-Groups'), { store, admins: ['proxy:root'], proxyCacheMs: 0 });
    const ask = (user: string, groups = '') => px.app.request('/who', { headers: { 'X-Forwarded-User': user, 'X-Forwarded-Groups': groups } }, peer('127.0.0.1'));
    expect((await ask('carol', 'ops')).status).toBe(200);
    expect((await ask('root')).status).toBe(200);
    expect(px.seen).toEqual([
      { userId: expect.any(String), name: 'carol', email: undefined, isAdmin: false, groups: ['proxy:ops'], via: 'proxy' },
      { userId: expect.any(String), name: 'root', email: undefined, isAdmin: true, groups: [], via: 'proxy' },
    ]);
    const carol = (px.seen[0] as { userId: string }).userId;
    store.usersById.get(carol)!.disabled = true;
    expect((await ask('carol', 'ops')).status).toBe(403);
  });
});
