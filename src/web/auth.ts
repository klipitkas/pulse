import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import * as oidc from 'openid-client';
import { isBootstrapAdmin } from '../auth/bootstrap.js';
import { loginStateKey, openLoginState, sealLoginState, UsedTransactions, LOGIN_STATE_TTL_MS, type LoginTransaction } from '../auth/login-state.js';
import { clientIp, isLoopbackHost, type TrustList } from '../auth/net.js';
import { verifyPassword } from '../auth/password.js';
import { ANONYMOUS, qualifyGroups, type Principal } from '../auth/principal.js';
import { createLoginProvider, LoginCancelled, LoginDenied, type LoginProvider } from '../auth/providers/index.js';
import { LoginLimiter } from '../auth/ratelimit.js';
import { loginUrl, safeNext } from '../auth/redirect.js';
import { DEFAULT_POLICY, newSession, refreshSession, sessionKey, signSession, verifySession, type Session, type SessionPolicy } from '../auth/session.js';
import type { AuthConfig, Config, CookieSecure } from '../config.js';
import type { PulseStore } from '../store/db.js';
import { cleanGroups } from '../shared/groups.js';
import type { ThemeMode } from './components/index.js';
import { csrfKey, csrfToken, rotateCsrf, verifyCsrf } from './csrf.js';
import { CSP } from './security.js';
import { LoginPage, LOGIN_ERRORS, type LoginErrorCode } from './views/login.js';

/**
 * Authentication: who is making the request (docs/AUTH.md).
 *
 * Each AUTH_MODE is an AuthProvider that resolves a request to a Principal (src/auth/principal.ts)
 * or says why it can't, and owns any routes it needs (/login, /logout, /auth/:provider/*).
 * `mountAuth` runs the provider for every route after it and stores the principal on the context.
 * What the principal may do on an app is the authorization layer's question (src/authz), never decided here.
 *
 *  - none: everyone is ANONYMOUS (admin); for localhost / an SSH tunnel / a trusted network.
 *  - password: one admin, scrypt hash from env.
 *  - proxy: a reverse proxy in TRUSTED_PROXIES authenticates and passes the user (and groups) in headers.
 *  - oidc: login providers (OIDC, GitHub) plus optional break-glass password login; needs the Pulse DB.
 *
 * Sessions: with a Pulse database (PULSE_DATABASE_URL) they're server-side rows (src/store/sessions.ts),
 * so disabling a user or revoking a session takes effect on the next request. Without it, password mode
 * keeps the stateless signed cookie (src/auth/session.ts).
 *
 * /healthz, /readyz and /static/* are mounted before this and stay public.
 */

/** The signed-in principal, or `null` in AUTH_MODE=none (recorded as "anonymous" in the audit log). */
export type Actor = Principal | null;

export type AuthEnv = { Variables: { principal: Principal; actor: Actor; secureCookies: boolean; authProvider: AuthProvider; csrfKey: Buffer } };

/** What the sidebar footer shows. `csrf` is set when the mode has a Sign out form. */
export interface ShellUser {
  name: string;
  email?: string;
  /** "Signed in", "Signed in via proxy", … */
  note: string;
  csrf?: string;
}

export const SESSION_COOKIE = 'pulse_session';
export const LOGIN_STATE_COOKIE = 'pulse_login';

type Resolved = { principal: Principal } | { reason: string };

/** One AUTH_MODE. Add a mode by writing another provider and a case in createProvider. */
export interface AuthProvider {
  readonly mode: AuthConfig['mode'];
  /** Public routes the mode owns (registered before the auth middleware). */
  routes?(app: Hono<AuthEnv>): void;
  /** Who this request is. May set cookies (e.g. a session refresh). */
  resolve(c: Context<AuthEnv>): Resolved | Promise<Resolved>;
  /** The answer for a request that didn't resolve. */
  unauthenticated(c: Context<AuthEnv>, reason: string): Response;
  /** Sidebar note, and whether there's a Sign out (POST /logout). */
  describe(p: Principal): { note: string; signOut: boolean };
}

export interface AuthOptions {
  /** The request's theme, for the login page. */
  theme?: (c: Context) => ThemeMode;
  /** Clock (ms), injectable for tests. */
  now?: () => number;
  limiter?: LoginLimiter;
  policy?: SessionPolicy;
  /** Waits out the failed-login delay; tests pass a no-op. */
  sleep?: (ms: number) => Promise<void>;
  /** Pulse's database (PULSE_DATABASE_URL): users, groups, server-side sessions. */
  store?: PulseStore;
  /** PULSE_ADMINS (lowercased). */
  admins?: readonly string[];
  /** Login providers for AUTH_MODE=oidc; built from the config when absent (tests inject their own). */
  loginProviders?: LoginProvider[];
  /** How long a proxy user's DB lookup is reused, ms. */
  proxyCacheMs?: number;
}

/** The TCP peer address from @hono/node-server (never a header). */
export function peerAddress(c: Context): string | undefined {
  const env = c.env as { incoming?: IncomingMessage } | undefined;
  return env?.incoming?.socket?.remoteAddress;
}

function isHttps(c: Context): boolean {
  if (new URL(c.req.url).protocol === 'https:') return true;
  // Only ever makes cookies stricter, so a client setting it can only hurt itself.
  return c.req.header('X-Forwarded-Proto')?.split(',')[0]?.trim().toLowerCase() === 'https';
}

export function secureCookies(c: Context, mode: CookieSecure, publicUrl?: string): boolean {
  return mode === 'auto' ? isHttps(c) || (publicUrl?.startsWith('https://') ?? false) : mode;
}

const isHx = (c: Context) => c.req.header('HX-Request') === 'true' && c.req.header('HX-History-Restore-Request') !== 'true';
const isEventStream = (c: Context) => /^\/apps\/[^/]+\/events\/?$/.test(c.req.path) || (c.req.header('Accept') ?? '').includes('text/event-stream');

/** The page an htmx request came from (HX-Current-URL), when it's on this host. */
function currentPage(c: Context): string | undefined {
  const cur = c.req.header('HX-Current-URL');
  if (!cur) return undefined;
  try {
    const u = new URL(cur);
    return u.host === new URL(c.req.url).host ? `${u.pathname}${u.search}` : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Signed out, for modes with a login page: 401 for the live stream, 401 + HX-Redirect for htmx,
 * a redirect to the login page for everything else.
 */
export function redirectToLogin(c: Context): Response {
  if (isEventStream(c)) return c.text('Signed out', 401);
  if (isHx(c)) {
    c.header('HX-Redirect', loginUrl(currentPage(c)));
    return c.text('Signed out', 401);
  }
  const url = new URL(c.req.url);
  const here = `${url.pathname}${url.search}`;
  const get = c.req.method === 'GET' || c.req.method === 'HEAD';
  return c.redirect(loginUrl(get ? here : (currentPage(c) ?? here)), get ? 302 : 303);
}

/** A header value fit for display and the audit log: trimmed, no control characters, bounded. */
function cleanHeader(v: string | undefined, max = 200): string | undefined {
  const t = v?.trim();
  // eslint-disable-next-line no-control-regex
  if (!t || t.length > max || /[\u0000-\u001f\u007f]/.test(t)) return undefined;
  return t;
}

/** For logs: printable and short. */
// eslint-disable-next-line no-control-regex
const logSafe = (s: string, max = 64) => JSON.stringify(s.replace(/[\u0000-\u001f\u007f]/g, '?').slice(0, max));

const digest = (s: string) => createHash('sha256').update(s).digest();
const sameString = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const formField = (form: Record<string, unknown>, k: string) => (typeof form[k] === 'string' ? (form[k] as string) : '');

// ---------------------------------------------------------------- none, proxy

function noneProvider(): AuthProvider {
  return {
    mode: 'none',
    resolve: () => ({ principal: { ...ANONYMOUS, groups: [] } }),
    unauthenticated: (c) => c.text('Unauthorized', 401),
    describe: () => ({ note: '', signOut: false }),
  };
}

const DISABLED = 'your Pulse account is disabled';

function proxyProvider(auth: Extract<AuthConfig, { mode: 'proxy' }>, opts: AuthOptions): AuthProvider {
  const now = opts.now ?? Date.now;
  const store = opts.store;
  const ttl = opts.proxyCacheMs ?? 30_000;
  // With the DB: upsert the proxy user once per (user, email, groups) and TTL, not on every request.
  const cache = new Map<string, { at: number; result: Resolved }>();

  const lookup = async (user: string, email: string | undefined, groups: string[] | null): Promise<Resolved> => {
    const key = JSON.stringify([user, email ?? null, groups]);
    const hit = cache.get(key);
    if (hit && now() - hit.at < ttl) return hit.result;
    const makeAdmin = isBootstrapAdmin(opts.admins ?? [], { provider: 'proxy', providerType: 'proxy', subject: user, username: user, email: email ?? null });
    const u = await store!.users.upsertLogin(
      { provider: 'proxy', subject: user, username: user, displayName: user, email: email ?? null, avatarUrl: null, groups },
      { makeAdmin, now: new Date(now()) },
    );
    const result: Resolved = u.disabled
      ? { reason: DISABLED }
      : { principal: { userId: u.id, name: user, email, isAdmin: u.isAdmin, groups: await store!.users.groups(u.id), via: 'proxy' } };
    if (cache.size >= 1000) cache.delete(cache.keys().next().value!);
    cache.set(key, { at: now(), result });
    return result;
  };

  return {
    mode: 'proxy',
    resolve: (c) => {
      if (!auth.trustedProxies.has(peerAddress(c))) return { reason: 'this request did not come through the trusted auth proxy' };
      const user = cleanHeader(c.req.header(auth.header));
      if (!user) return { reason: 'the auth proxy did not identify a user' };
      const email = auth.emailHeader ? cleanHeader(c.req.header(auth.emailHeader)) : undefined;
      const rawGroups = auth.groupsHeader ? cleanHeader(c.req.header(auth.groupsHeader), 16_384) : undefined;
      const groups = auth.groupsHeader ? cleanGroups(rawGroups ? rawGroups.split(',') : []) : null;
      if (store) return lookup(user, email, groups);
      return { principal: { userId: null, name: user, email, isAdmin: true, groups: qualifyGroups('proxy', groups ?? []), via: 'proxy' } };
    },
    // The proxy owns sign-in; there's nothing to redirect to.
    unauthenticated: (c, reason) => (reason === DISABLED ? c.text('Your Pulse account is disabled. Ask an administrator.', 403) : c.text(`Authentication required: ${reason}.`, 401)),
    describe: () => ({ note: 'Signed in via proxy', signOut: false }),
  };
}

// ---------------------------------------------------------------- sessions

interface SignInAs {
  /** pulse_app.users id (DB sessions). */
  userId?: string;
  /** The admin user name (cookie sessions). */
  name: string;
  provider: string;
}

interface SessionCookie {
  value: string;
  expires: Date;
}

/** Where sign-ins are kept: server-side rows (with the Pulse DB) or the signed cookie (password mode without it). */
interface SessionBackend {
  readonly server: boolean;
  resolve(c: Context<AuthEnv>): Promise<Principal | null>;
  /** Creates a session and attaches its cookie, or returns null if the user was disabled concurrently. */
  signIn(c: Context<AuthEnv>, who: SignInAs): Promise<SessionCookie | null>;
  signOut(c: Context<AuthEnv>): Promise<void>;
}

const sessionCookieOpts = (c: Context<AuthEnv>, expires?: Date) =>
  ({ httpOnly: true, sameSite: 'Lax', path: '/', secure: c.get('secureCookies'), ...(expires ? { expires } : {}) }) as const;

function cookieSessions(secret: string, adminUser: string, policy: SessionPolicy, now: () => number): SessionBackend {
  const key = sessionKey(secret);
  const nowS = () => Math.floor(now() / 1000);
  const set = (c: Context<AuthEnv>, s: Session): SessionCookie => {
    const value = signSession(s, key);
    const expires = new Date((s.iat + policy.maxS) * 1000);
    // Browser-side lifetime matches the absolute limit; the signed `exp` is what counts.
    setCookie(c, SESSION_COOKIE, value, sessionCookieOpts(c, expires));
    return { value, expires };
  };
  return {
    server: false,
    async resolve(c) {
      const s = verifySession(getCookie(c, SESSION_COOKIE), key, nowS(), policy);
      // A renamed ADMIN_USER invalidates old sessions too.
      if (!s || s.u !== adminUser) return null;
      const slid = refreshSession(s, nowS(), policy);
      if (slid) set(c, slid);
      return { userId: null, name: s.u, isAdmin: true, groups: [], via: 'password' };
    },
    async signIn(c, who) {
      return set(c, newSession(who.name, nowS(), policy));
    },
    async signOut(c) {
      deleteCookie(c, SESSION_COOKIE, sessionCookieOpts(c));
    },
  };
}

function dbSessions(store: PulseStore, policy: SessionPolicy, now: () => number, ipOf: (c: Context) => string): SessionBackend {
  return {
    server: true,
    async resolve(c) {
      const token = getCookie(c, SESSION_COOKIE);
      if (!token) return null;
      const r = await store.sessions.resolve(token, new Date(now()));
      if (!r) return null;
      return {
        userId: r.user.id,
        name: r.user.displayName,
        email: r.user.email ?? undefined,
        isAdmin: r.user.isAdmin,
        groups: r.groups,
        via: r.provider === 'password' ? 'password' : 'oidc',
      };
    },
    async signIn(c, who) {
      // A fresh id at every sign-in (no fixation); the old session, if any, ends.
      const old = getCookie(c, SESSION_COOKIE);
      if (old) await store.sessions.revoke(old);
      const at = now();
      const token = await store.sessions.create(who.userId!, { provider: who.provider, ip: ipOf(c), userAgent: c.req.header('User-Agent') }, new Date(at));
      if (!token) return null;
      const expires = new Date(at + policy.maxS * 1000);
      setCookie(c, SESSION_COOKIE, token, sessionCookieOpts(c, expires));
      return { value: token, expires };
    },
    async signOut(c) {
      const token = getCookie(c, SESSION_COOKIE);
      if (token) await store.sessions.revoke(token);
      deleteCookie(c, SESSION_COOKIE, sessionCookieOpts(c));
    },
  };
}

// ---------------------------------------------------------------- password + oidc (login page)

type InteractiveAuth = Extract<AuthConfig, { mode: 'password' } | { mode: 'oidc' }>;

/**
 * The modes with a login page. password: the admin form only. oidc: one button per provider, plus the
 * admin form when AUTH_PASSWORD_LOGIN=true (break-glass).
 */
function interactiveProvider(auth: InteractiveAuth, opts: AuthOptions): AuthProvider {
  const now = opts.now ?? Date.now;
  const policy = opts.policy ?? DEFAULT_POLICY;
  const limiter = opts.limiter ?? new LoginLimiter({}, now);
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const theme = opts.theme ?? (() => 'system' as const);
  const store = opts.store;
  const admins = opts.admins ?? [];
  const trusted: TrustList | undefined = auth.trustedProxies;
  const ipOf = (c: Context) => clientIp(peerAddress(c), c.req.header('X-Forwarded-For'), trusted);

  const password = auth.mode === 'password' ? { user: auth.user, hash: auth.hash } : auth.password;
  const userDigest = password ? digest(password.user) : undefined;

  if (auth.mode === 'oidc' && !store) throw new Error('AUTH_MODE=oidc needs PULSE_DATABASE_URL');
  const sessions: SessionBackend = store
    ? dbSessions(store, policy, now, ipOf)
    : cookieSessions((auth as Extract<AuthConfig, { mode: 'password' }>).sessionSecret, auth.mode === 'password' ? auth.user : '', policy, now);

  const providers: LoginProvider[] = auth.mode === 'oidc' ? (opts.loginProviders ?? auth.providers.map((p) => createLoginProvider(p))) : [];
  const byId = new Map(providers.map((p) => [p.id, p]));
  const publicUrl = auth.mode === 'oidc' ? auth.publicUrl : '';
  const redirectUri = (id: string) => `${publicUrl}/auth/${id}/callback`;
  const stateKey = loginStateKey(auth.mode === 'oidc' ? auth.sessionSecret : undefined);
  const used = new UsedTransactions(10_000, now);
  type CallbackResult = { to: string; cookie?: SessionCookie };
  const inflightCallbacks = new Map<string, Promise<CallbackResult>>();
  const oauthLimiter = new LoginLimiter({ max: 30, windowMs: 60_000, baseDelayMs: 0, maxDelayMs: 0 }, now);
  for (const p of providers) void p.warm?.();

  /** The provider buttons POST to Pulse, which redirects to the IdP: form-action must allow that redirect. */
  const loginCsp = () => {
    const origins = [...new Set(providers.flatMap((p) => p.authorizeOrigins()))];
    return origins.length ? CSP.replace("form-action 'self'", `form-action 'self' ${origins.join(' ')}`) : CSP;
  };
  const renderLogin = async (
    c: Context<AuthEnv>,
    status: 200 | 401 | 403 | 429,
    p: { next: string; error?: string; user?: string; lockedFor?: number },
  ) => {
    c.header('Content-Security-Policy', loginCsp());
    return c.html(
      `<!doctype html>${await LoginPage({
        csrf: csrfToken(c),
        theme: theme(c),
        providers: providers.map((x) => ({ id: x.id, name: x.name, type: x.type })),
        passwordForm: !!password,
        ...p,
      }).toString()}`,
      status,
    );
  };
  const loginError = (code: LoginErrorCode, next: string) => `/login?error=${code}${next !== '/' ? `&next=${encodeURIComponent(next)}` : ''}`;

  const clearLoginState = (c: Context<AuthEnv>) => deleteCookie(c, LOGIN_STATE_COOKIE, { path: '/auth', secure: c.get('secureCookies'), httpOnly: true, sameSite: 'Lax' });

  /** The callback, after the transaction checked out. Returns where to send the browser and any new session cookie. */
  const completeLogin = async (c: Context<AuthEnv>, provider: LoginProvider, tx: LoginTransaction): Promise<CallbackResult> => {
    const ip = ipOf(c);
    const external = new URL(`${redirectUri(provider.id)}${new URL(c.req.url).search}`);
    let profile;
    try {
      profile = await provider.finish(external, redirectUri(provider.id), { state: tx.state, verifier: tx.verifier, nonce: tx.nonce });
    } catch (err) {
      if (err instanceof LoginDenied) {
        console.warn(`[pulse] sign-in refused (${err.reason}) via ${provider.id} from ${ip}: ${logSafe(err.message)}`);
        return { to: loginError(err.reason, tx.next) };
      }
      if (err instanceof LoginCancelled) return { to: loginError('cancelled', tx.next) };
      console.warn(`[pulse] sign-in via ${provider.id} failed from ${ip}: ${logSafe(err instanceof Error ? `${err.name}: ${err.message}` : String(err), 200)}`);
      return { to: loginError('provider', tx.next) };
    }
    const makeAdmin = isBootstrapAdmin(admins, {
      provider: provider.id,
      providerType: provider.type,
      subject: profile.subject,
      username: profile.username,
      email: profile.emailVerified ? profile.email : null,
    });
    const user = await store!.users.upsertLogin(
      {
        provider: provider.id,
        subject: profile.subject,
        username: profile.username,
        displayName: profile.displayName,
        email: profile.emailVerified ? profile.email : null,
        avatarUrl: profile.avatarUrl,
        groups: profile.groups,
      },
      { makeAdmin, now: new Date(now()) },
    );
    if (user.disabled) {
      console.warn(`[pulse] sign-in refused (disabled user ${user.id}) via ${provider.id} from ${ip}`);
      return { to: loginError('disabled', tx.next) };
    }
    const cookie = await sessions.signIn(c, { userId: user.id, name: user.displayName, provider: provider.id });
    if (!cookie) {
      console.warn(`[pulse] sign-in refused (disabled user ${user.id}) via ${provider.id} from ${ip}`);
      return { to: loginError('disabled', tx.next) };
    }
    rotateCsrf(c);
    console.info(`[pulse] sign-in ok for ${logSafe(profile.username ?? profile.subject)} (user ${user.id}${user.isAdmin ? ', admin' : ''}) via ${provider.id} from ${ip}`);
    return { to: tx.next, cookie };
  };

  return {
    mode: auth.mode,
    describe: () => ({ note: 'Signed in', signOut: true }),
    unauthenticated: (c) => redirectToLogin(c),
    resolve: async (c) => {
      const p = await sessions.resolve(c);
      return p ? { principal: p } : { reason: 'signed out' };
    },
    routes: (app) => {
      app.get('/login', async (c) => {
        const next = safeNext(c.req.query('next'));
        if (await sessions.resolve(c)) return c.redirect(next, 302);
        const code = c.req.query('error');
        const error = code && Object.hasOwn(LOGIN_ERRORS, code) ? LOGIN_ERRORS[code as LoginErrorCode] : undefined;
        const locked = password ? limiter.blockedFor(ipOf(c)) : 0;
        return renderLogin(c, 200, { next, error, lockedFor: locked || undefined });
      });

      app.post('/login', async (c) => {
        if (!password || !userDigest) return c.text('Password sign-in is not enabled.', 404);
        const form = await c.req.parseBody();
        const next = safeNext(formField(form, 'next'));
        const user = formField(form, 'user').trim().slice(0, 64);
        if (!verifyCsrf(c, formField(form, 'csrf'))) return renderLogin(c, 403, { next, user, error: 'The form expired. Please try again.' });

        const ip = ipOf(c);
        const locked = limiter.blockedFor(ip);
        if (locked > 0) {
          console.warn(`[pulse] login refused (rate limited) for user ${logSafe(user)} from ${ip}`);
          c.header('Retry-After', String(Math.ceil(locked / 1000)));
          return renderLogin(c, 429, { next, user, lockedFor: locked });
        }
        // Count the attempt before the (slow) check, so parallel guesses can't all slip under the limit.
        const delay = limiter.fail(ip);
        const userOk = timingSafeEqual(digest(user), userDigest);
        const passOk = await verifyPassword(formField(form, 'password'), password.hash); // always runs: same timing for a wrong user
        if (userOk && passOk) {
          limiter.succeed(ip);
          let userId: string | undefined;
          if (store) {
            const u = await store.users.upsertLogin(
              { provider: 'password', subject: password.user, username: password.user, displayName: password.user, email: null, avatarUrl: null, groups: null },
              { makeAdmin: true, now: new Date(now()) },
            );
            if (u.disabled) {
              console.warn(`[pulse] login refused (disabled) for user ${logSafe(user)} from ${ip}`);
              return renderLogin(c, 403, { next, user, error: LOGIN_ERRORS.disabled });
            }
            userId = u.id;
          }
          const cookie = await sessions.signIn(c, { userId, name: password.user, provider: 'password' });
          if (!cookie) {
            console.warn(`[pulse] login refused (disabled) for user ${logSafe(user)} from ${ip}`);
            return renderLogin(c, 403, { next, user, error: LOGIN_ERRORS.disabled });
          }
          rotateCsrf(c);
          console.info(`[pulse] login ok for user ${logSafe(user)} from ${ip}`);
          return c.redirect(next, 303);
        }
        console.warn(`[pulse] failed login for user ${logSafe(user)} from ${ip}`);
        await sleep(delay);
        return renderLogin(c, 401, { next, user, error: 'Incorrect username or password.' });
      });

      app.post('/logout', async (c) => {
        const form = await c.req.parseBody();
        if (!verifyCsrf(c, formField(form, 'csrf'))) return c.text('Invalid or missing CSRF token. Reload the page and try again.', 403);
        await sessions.signOut(c);
        return c.redirect('/login', 303);
      });

      if (!providers.length) return;

      // Start: a POST (CSRF-protected) so another site can't push a browser into a login flow.
      app.post('/auth/:provider/login', async (c) => {
        const provider = byId.get(c.req.param('provider'));
        if (!provider) return c.text('Unknown login provider', 404);
        const ip = ipOf(c);
        const locked = oauthLimiter.blockedFor(ip);
        if (locked > 0) {
          c.header('Retry-After', String(Math.ceil(locked / 1000)));
          return c.text('Too many sign-in requests. Please try again shortly.', 429);
        }
        oauthLimiter.fail(ip);
        const form = await c.req.parseBody();
        const next = safeNext(formField(form, 'next'));
        if (!verifyCsrf(c, formField(form, 'csrf'))) return renderLogin(c, 403, { next, error: 'The form expired. Please try again.' });
        const tx: LoginTransaction = {
          id: randomBytes(16).toString('base64url'),
          provider: provider.id,
          state: oidc.randomState(),
          verifier: oidc.randomPKCECodeVerifier(),
          nonce: provider.type === 'oidc' ? oidc.randomNonce() : undefined,
          next,
          iat: now(),
        };
        let url: URL;
        try {
          url = await provider.start(redirectUri(provider.id), tx);
        } catch (err) {
          console.warn(`[pulse] sign-in via ${provider.id} could not start: ${logSafe(err instanceof Error ? err.message : String(err), 200)}`);
          return c.redirect(loginError('provider', next), 303);
        }
        setCookie(c, LOGIN_STATE_COOKIE, sealLoginState(tx, stateKey), {
          httpOnly: true,
          // Lax: the IdP's redirect back is a top-level GET from another site.
          sameSite: 'Lax',
          path: '/auth',
          secure: c.get('secureCookies'),
          maxAge: LOGIN_STATE_TTL_MS / 1000,
        });
        return c.redirect(url.toString(), 303);
      });

      app.get('/auth/:provider/callback', async (c) => {
        const provider = byId.get(c.req.param('provider'));
        if (!provider) return c.text('Unknown login provider', 404);
        // Never consume the one-time login state on a speculative browser prefetch/prerender.
        const purpose = `${c.req.header('Sec-Purpose') ?? ''} ${c.req.header('Purpose') ?? ''}`.toLowerCase();
        if (purpose.includes('prefetch') || purpose.includes('prerender')) return c.text('Prefetch not allowed on callback', 400);
        const ip = ipOf(c);
        const locked = oauthLimiter.blockedFor(ip);
        if (locked > 0) {
          c.header('Retry-After', String(Math.ceil(locked / 1000)));
          return c.text('Too many sign-in requests. Please try again shortly.', 429);
        }
        oauthLimiter.fail(ip);
        const tx = openLoginState(getCookie(c, LOGIN_STATE_COOKIE), stateKey, now());
        const state = c.req.query('state');
        const validTx = !!tx && tx.provider === provider.id && !!state && sameString(state, tx.state);
        if (validTx) {
          // A duplicate callback (double-click / browser race) while the first is still talking to the IdP:
          // wait for the first one instead of flashing "That sign-in attempt expired", and attach the same
          // session cookie in case the browser aborted the first navigation.
          const pending = inflightCallbacks.get(tx.id);
          if (pending) {
            const res = await pending;
            if (res.cookie) setCookie(c, SESSION_COOKIE, res.cookie.value, sessionCookieOpts(c, res.cookie.expires));
            return c.redirect(res.to, 303);
          }
        }
        clearLoginState(c); // one cookie, one try
        if (!validTx || !used.use(tx.id, tx.iat)) {
          // If the user is already signed in (e.g. a second callback after the first already succeeded), send them in.
          if (await sessions.resolve(c)) return c.redirect(tx ? tx.next : '/', 303);
          console.warn(`[pulse] sign-in via ${provider.id} from ${ip}: missing, expired, replayed or mismatched login state`);
          return c.redirect(loginError('expired', tx ? tx.next : '/'), 303);
        }
        const p = completeLogin(c, provider, tx).finally(() => inflightCallbacks.delete(tx.id));
        inflightCallbacks.set(tx.id, p);
        return c.redirect((await p).to, 303);
      });
    },
  };
}

export function createProvider(auth: AuthConfig, opts: AuthOptions = {}): AuthProvider {
  switch (auth.mode) {
    case 'none':
      return noneProvider();
    case 'proxy':
      return proxyProvider(auth, opts);
    case 'password':
    case 'oidc':
      return interactiveProvider(auth, opts);
  }
}

/**
 * Mount auth on `app`: the provider's routes, then the middleware that resolves the principal for
 * every route registered after this call (or answers as the provider says when it can't).
 */
export function mountAuth(app: Hono<AuthEnv>, auth: AuthConfig, opts: AuthOptions = {}): AuthProvider {
  const provider = createProvider(auth, opts);
  const cookieMode: CookieSecure = auth.mode === 'none' ? 'auto' : auth.cookieSecure;
  const publicUrl = auth.mode === 'oidc' ? auth.publicUrl : undefined;
  const key = csrfKey(auth.mode === 'password' || auth.mode === 'oidc' ? auth.sessionSecret : undefined);
  const setSecure: MiddlewareHandler<AuthEnv> = async (c, next) => {
    c.set('secureCookies', secureCookies(c, cookieMode, publicUrl));
    c.set('authProvider', provider);
    c.set('csrfKey', key);
    await next();
  };
  app.use(setSecure);
  provider.routes?.(app);
  app.use(async (c, next) => {
    const r = await provider.resolve(c);
    if (!('principal' in r)) return provider.unauthenticated(c, r.reason);
    c.set('principal', r.principal);
    c.set('actor', r.principal.via === 'none' ? null : r.principal);
    await next();
  });
  return provider;
}

/** The signed-in user for the sidebar footer (none in AUTH_MODE=none). */
export function shellUser(c: Context<AuthEnv>): ShellUser | undefined {
  const p = c.get('principal');
  const provider = c.get('authProvider');
  if (!p || p.via === 'none' || !provider) return undefined;
  const { note, signOut } = provider.describe(p);
  return { name: p.name, email: p.email, note, csrf: signOut ? csrfToken(c) : undefined };
}

/** Startup log lines about the auth setup; the warning when Pulse is reachable without auth. */
export function authStartupNotes(config: Pick<Config, 'auth' | 'host'> & Partial<Pick<Config, 'pulseDatabaseUrl' | 'admins'>>): { level: 'info' | 'warn'; text: string }[] {
  const a = config.auth;
  const db = config.pulseDatabaseUrl ? 'server-side sessions in the Pulse database' : 'no Pulse database: everyone signed in is admin';
  if (a.mode === 'none') {
    if (isLoopbackHost(config.host)) return [{ level: 'info', text: 'auth: none (listening on loopback only)' }];
    return [
      {
        level: 'warn',
        text:
          `WARNING: Pulse is reachable without authentication on ${config.host}. Anyone who can reach this port can read ` +
          'workflow data (and run actions if enabled). Bind HOST=127.0.0.1, put it behind an SSH tunnel or a trusted network, ' +
          'or set AUTH_MODE=password / proxy / oidc (see docs/AUTH.md).',
      },
    ];
  }
  const notes: { level: 'info' | 'warn'; text: string }[] = [];
  if (a.mode === 'password') notes.push({ level: 'info', text: `auth: password (user ${logSafe(a.user)}, cookies secure=${String(a.cookieSecure)}; ${db})` });
  else if (a.mode === 'proxy') notes.push({ level: 'info', text: `auth: proxy (header ${a.header}${a.groupsHeader ? `, groups ${a.groupsHeader}` : ''}, trusted proxies: ${a.trustedProxies.entries.join(', ')}; ${db})` });
  else {
    notes.push({
      level: 'info',
      text: `auth: oidc (providers: ${a.providers.map((p) => `${p.id} [${p.type}]`).join(', ')}; callback ${a.publicUrl}/auth/<id>/callback; password login ${a.password ? `on for ${logSafe(a.password.user)}` : 'off'})`,
    });
    if (!a.sessionSecret) notes.push({ level: 'info', text: 'auth: SESSION_SECRET unset, so sign-ins in progress fail after a restart and need a single instance' });
    const pub = new URL(a.publicUrl);
    if (pub.protocol === 'http:' && !isLoopbackHost(pub.hostname))
      notes.push({ level: 'warn', text: `PUBLIC_URL (${a.publicUrl}) uses plain HTTP on a non-loopback host. Use HTTPS in production.` });
    if (!config.admins?.length) notes.push({ level: 'warn', text: 'PULSE_ADMINS is empty: nobody becomes admin at sign-in unless the database already has one.' });
    else if (config.admins.some((e) => !e.includes(':') && e.includes('@')) && a.providers.some((p) => p.type === 'oidc' && p.trustEmail))
      notes.push({ level: 'warn', text: 'PULSE_ADMINS has an unscoped email while an OIDC provider sets trustEmail=true; prefer provider:sub:<id> or provider:email.' });
  }
  if (a.cookieSecure === false) notes.push({ level: 'warn', text: 'COOKIE_SECURE=false: the session cookie is sent over plain HTTP. Use TLS in production.' });
  return notes;
}
