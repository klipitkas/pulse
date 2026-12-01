import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';

/**
 * Test doubles: an OpenID provider and GitHub, as `fetch` implementations, so the real provider code
 * (openid-client included) runs against them in unit tests. They check what a real IdP checks: client
 * credentials, the redirect_uri, one-time codes and PKCE (S256), and sign ID tokens with RS256.
 */

export interface FakeUser {
  sub: string;
  claims?: Record<string, unknown>;
  /** Claims only userinfo returns (GitLab puts `groups` there). */
  userinfo?: Record<string, unknown>;
}

const b64u = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const s256 = (v: string) => createHash('sha256').update(v).digest('base64url');

async function bodyOf(init: RequestInit | undefined): Promise<URLSearchParams> {
  const b = init?.body;
  if (b instanceof URLSearchParams) return b;
  if (typeof b === 'string') return new URLSearchParams(b);
  if (b instanceof Uint8Array || b instanceof ArrayBuffer) return new URLSearchParams(Buffer.from(b as ArrayBuffer).toString());
  return new URLSearchParams();
}
const headerOf = (init: RequestInit | undefined, name: string): string | null => new Headers(init?.headers).get(name);
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

interface PendingCode {
  user: FakeUser;
  challenge: string;
  redirectUri: string;
  nonce: string | undefined;
}

export class FakeOidcProvider {
  readonly issuer: string;
  readonly clientId = 'pulse';
  readonly clientSecret = 'secret';
  readonly #key = generateKeyPairSync('rsa', { modulusLength: 2048 });
  readonly #kid = 'k1';
  readonly #codes = new Map<string, PendingCode>();
  readonly #tokens = new Map<string, FakeUser>();
  /** Requests seen, "METHOD path". */
  readonly log: string[] = [];
  /** Overrides for misbehaving-IdP tests. */
  tamper: { nonce?: string; aud?: string; skipUserinfo?: boolean } = {};

  constructor(issuer = 'https://idp.test/realms/pulse') {
    this.issuer = issuer;
  }

  /** The browser at the IdP: the user signs in; returns the callback URL Pulse gets. */
  authorize(authUrl: URL | string, user: FakeUser, opts: { error?: string } = {}): URL {
    const u = new URL(authUrl);
    const q = u.searchParams;
    if (q.get('client_id') !== this.clientId) throw new Error('fake idp: wrong client_id');
    if (q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) throw new Error('fake idp: PKCE missing');
    const cb = new URL(q.get('redirect_uri')!);
    if (opts.error) {
      cb.searchParams.set('error', opts.error);
    } else {
      const code = b64u(randomBytes(16));
      this.#codes.set(code, { user, challenge: q.get('code_challenge')!, redirectUri: q.get('redirect_uri')!, nonce: q.get('nonce') ?? undefined });
      cb.searchParams.set('code', code);
    }
    cb.searchParams.set('state', q.get('state') ?? '');
    cb.searchParams.set('iss', this.issuer);
    return cb;
  }

  #idToken(user: FakeUser, nonce: string | undefined): string {
    const now = Math.floor(Date.now() / 1000);
    const header = { alg: 'RS256', typ: 'JWT', kid: this.#kid };
    const payload = { iss: this.issuer, aud: this.tamper.aud ?? this.clientId, sub: user.sub, iat: now, exp: now + 300, nonce: this.tamper.nonce ?? nonce, ...user.claims };
    const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(payload))}`;
    return `${input}.${b64u(sign('sha256', Buffer.from(input), this.#key.privateKey))}`;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    const base = new URL(this.issuer);
    if (url.origin !== base.origin) return new Response('not found', { status: 404 });
    const path = url.pathname.slice(base.pathname.length);
    this.log.push(`${method} ${path}`);
    if (path === '/.well-known/openid-configuration') {
      return json({
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/auth`,
        token_endpoint: `${this.issuer}/token`,
        userinfo_endpoint: `${this.issuer}/userinfo`,
        jwks_uri: `${this.issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (path === '/jwks') {
      const jwk = this.#key.publicKey.export({ format: 'jwk' });
      return json({ keys: [{ ...jwk, kid: this.#kid, use: 'sig', alg: 'RS256' }] });
    }
    if (path === '/token' && method === 'POST') {
      const f = await bodyOf(init);
      if (f.get('client_id') !== this.clientId || f.get('client_secret') !== this.clientSecret) return json({ error: 'invalid_client' }, 401);
      const code = this.#codes.get(f.get('code') ?? '');
      this.#codes.delete(f.get('code') ?? '');
      if (!code) return json({ error: 'invalid_grant', error_description: 'code' }, 400);
      if (f.get('redirect_uri') !== code.redirectUri) return json({ error: 'invalid_grant', error_description: 'redirect_uri' }, 400);
      if (s256(f.get('code_verifier') ?? '') !== code.challenge) return json({ error: 'invalid_grant', error_description: 'PKCE' }, 400);
      const access = b64u(randomBytes(16));
      this.#tokens.set(access, code.user);
      return json({ access_token: access, token_type: 'Bearer', expires_in: 300, id_token: this.#idToken(code.user, code.nonce) });
    }
    if (path === '/userinfo') {
      const user = this.#tokens.get((headerOf(init, 'authorization') ?? '').replace(/^Bearer /, ''));
      if (!user) return json({ error: 'invalid_token' }, 401);
      return json({ sub: user.sub, ...user.claims, ...user.userinfo });
    }
    return new Response('not found', { status: 404 });
  };
}

export interface FakeGithubUser {
  id: number;
  login: string;
  name?: string;
  emails?: { email: string; primary: boolean; verified: boolean }[];
  orgs?: string[];
  teams?: { org: string; slug: string }[];
}

export class FakeGithub {
  readonly clientId = 'gh-client';
  readonly clientSecret = 'gh-secret';
  readonly #codes = new Map<string, { user: FakeGithubUser; challenge: string; redirectUri: string }>();
  readonly #tokens = new Map<string, FakeGithubUser>();
  /** Page size for list endpoints (to exercise Link pagination). */
  pageSize = 100;
  readonly log: string[] = [];

  authorize(authUrl: URL | string, user: FakeGithubUser): URL {
    const q = new URL(authUrl).searchParams;
    if (q.get('client_id') !== this.clientId) throw new Error('fake github: wrong client_id');
    const code = b64u(randomBytes(12));
    this.#codes.set(code, { user, challenge: q.get('code_challenge') ?? '', redirectUri: q.get('redirect_uri')! });
    const cb = new URL(q.get('redirect_uri')!);
    cb.searchParams.set('code', code);
    cb.searchParams.set('state', q.get('state') ?? '');
    return cb;
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    this.log.push(`${init?.method ?? 'GET'} ${url.host}${url.pathname}`);
    if (url.href === 'https://github.com/login/oauth/access_token') {
      const f = await bodyOf(init);
      const code = this.#codes.get(f.get('code') ?? '');
      this.#codes.delete(f.get('code') ?? '');
      // GitHub answers 200 with an error body.
      if (f.get('client_secret') !== this.clientSecret || !code) return json({ error: 'bad_verification_code' });
      if (code.challenge && s256(f.get('code_verifier') ?? '') !== code.challenge) return json({ error: 'invalid_grant' });
      if (f.get('redirect_uri') !== code.redirectUri) return json({ error: 'redirect_uri_mismatch' });
      const token = b64u(randomBytes(12));
      this.#tokens.set(token, code.user);
      return json({ access_token: token, token_type: 'bearer', scope: 'read:org,read:user,user:email' });
    }
    if (url.host !== 'api.github.com') return new Response('not found', { status: 404 });
    const user = this.#tokens.get((headerOf(init, 'authorization') ?? '').replace(/^Bearer /, ''));
    if (!user) return json({ message: 'Bad credentials' }, 401);
    const page = (items: unknown[]) => {
      const n = Number(url.searchParams.get('page') ?? '1');
      const slice = items.slice((n - 1) * this.pageSize, n * this.pageSize);
      const more = n * this.pageSize < items.length;
      const next = new URL(url);
      next.searchParams.set('page', String(n + 1));
      return json(slice, 200, more ? { link: `<${next.href}>; rel="next"` } : {});
    };
    switch (url.pathname) {
      case '/user':
        return json({ id: user.id, login: user.login, name: user.name ?? null, avatar_url: `https://avatars.example/${user.id}` });
      case '/user/emails':
        return page(user.emails ?? []);
      case '/user/orgs':
        return page((user.orgs ?? []).map((login) => ({ login })));
      case '/user/teams':
        return page((user.teams ?? []).map((t) => ({ slug: t.slug, organization: { login: t.org } })));
    }
    return new Response('not found', { status: 404 });
  };
}
