import { describe, expect, it } from 'vitest';
import * as oidc from 'openid-client';
import { parseProviders, type GithubProviderConfig, type OidcProviderConfig } from '../../config.js';
import { FakeGithub, FakeOidcProvider, type FakeGithubUser, type FakeUser } from './fake-idp.js';
import { githubProvider } from './github.js';
import { LoginCancelled, LoginDenied, type LoginSecrets } from './index.js';
import { oidcProvider } from './oidc.js';

const REDIRECT = 'https://pulse.test/auth/kc/callback';
const secrets = (): LoginSecrets => ({ state: oidc.randomState(), verifier: oidc.randomPKCECodeVerifier(), nonce: oidc.randomNonce() });

function oidcSetup(over: Partial<OidcProviderConfig> = {}) {
  const idp = new FakeOidcProvider();
  const cfg: OidcProviderConfig = {
    id: 'kc',
    type: 'oidc',
    name: 'Keycloak',
    issuer: idp.issuer,
    clientId: idp.clientId,
    clientSecret: idp.clientSecret,
    scopes: ['openid', 'profile', 'email'],
    groupsClaim: 'groups',
    trustEmail: false,
    allowHttp: false,
    ...over,
  };
  const provider = oidcProvider(cfg, { fetch: idp.fetch });
  /** start → IdP → callback; returns the callback URL and the secrets used. */
  const signIn = async (user: FakeUser, s = secrets()) => {
    const url = await provider.start(REDIRECT, s);
    return { cb: idp.authorize(url, user), s };
  };
  return { idp, cfg, provider, signIn };
}

const alice: FakeUser = {
  sub: 'u-alice',
  claims: { preferred_username: 'alice', name: 'Alice Ops', email: 'alice@example.com', email_verified: true, groups: ['/ops', 'oncall'] },
};

describe('OIDC provider (openid-client against a fake IdP)', () => {
  it('Keycloak-style: code + PKCE + state + nonce; groups from the ID token (full paths normalised)', async () => {
    const { idp, provider, signIn } = oidcSetup();
    const { cb, s } = await signIn(alice);
    const start = new URL(await provider.start(REDIRECT, secrets()));
    expect(start.searchParams.get('scope')).toBe('openid profile email');
    expect(start.searchParams.get('code_challenge_method')).toBe('S256');
    const p = await provider.finish(cb, REDIRECT, s);
    expect(p).toEqual({
      subject: 'u-alice',
      username: 'alice',
      displayName: 'Alice Ops',
      email: 'alice@example.com',
      emailVerified: true,
      avatarUrl: null,
      groups: ['ops', 'oncall'],
    });
    // Everything was in the ID token: no userinfo call. Discovery happened once.
    expect(idp.log.filter((l) => l.includes('userinfo'))).toEqual([]);
    expect(idp.log.filter((l) => l.includes('openid-configuration'))).toHaveLength(1);
  });

  it('GitLab-style: groups only in userinfo (`groups`), `groups_direct` and `nickname` in the ID token', async () => {
    const { idp, provider, signIn } = oidcSetup({ id: 'gitlab', groupsClaim: 'groups' });
    const gl: FakeUser = {
      sub: '1234',
      claims: { nickname: 'dana', name: 'Dana', email: 'dana@corp.example', email_verified: true, groups_direct: ['acme/sre'] },
      userinfo: { groups: ['acme', 'acme/sre'], 'https://gitlab.org/claims/groups/developer': ['acme/sre'] },
    };
    const { cb, s } = await signIn(gl);
    const p = await provider.finish(cb, REDIRECT, s);
    expect(p).toMatchObject({ subject: '1234', username: 'dana', groups: ['acme', 'acme/sre'] });
    expect(idp.log).toContain('GET /userinfo');

    // groupsClaim: groups_direct reads the ID token claim, no userinfo needed.
    const direct = oidcSetup({ id: 'gitlab', groupsClaim: 'groups_direct' });
    const r = await direct.signIn(gl);
    expect((await direct.provider.finish(r.cb, REDIRECT, r.s)).groups).toEqual(['acme/sre']);
    expect(direct.idp.log).not.toContain('GET /userinfo');
  });

  it('rejects a tampered state, nonce, PKCE verifier or audience', async () => {
    const { provider, signIn, idp } = oidcSetup();

    let r = await signIn(alice);
    const cb = new URL(r.cb);
    cb.searchParams.set('state', 'forged');
    await expect(provider.finish(cb, REDIRECT, r.s)).rejects.toThrow();

    r = await signIn(alice);
    await expect(provider.finish(r.cb, REDIRECT, { ...r.s, verifier: oidc.randomPKCECodeVerifier() })).rejects.toThrow();

    r = await signIn(alice);
    idp.tamper = { nonce: 'other-nonce' };
    await expect(provider.finish(r.cb, REDIRECT, r.s)).rejects.toMatchObject({ cause: { message: expect.stringMatching(/"nonce"/) } });

    r = await signIn(alice);
    idp.tamper = { aud: 'someone-else' };
    await expect(provider.finish(r.cb, REDIRECT, r.s)).rejects.toMatchObject({ cause: { message: expect.stringMatching(/"aud"/) } });
    idp.tamper = {};

    // A code is good once.
    r = await signIn(alice);
    await provider.finish(r.cb, REDIRECT, r.s);
    await expect(provider.finish(r.cb, REDIRECT, r.s)).rejects.toThrow();
  });

  it('access_denied at the IdP is a cancellation', async () => {
    const { provider, idp } = oidcSetup();
    const s = secrets();
    const cb = idp.authorize(await provider.start(REDIRECT, s), alice, { error: 'access_denied' });
    await expect(provider.finish(cb, REDIRECT, s)).rejects.toBeInstanceOf(LoginCancelled);
  });

  it('allowedGroups and allowedDomains (verified emails only)', async () => {
    const g = oidcSetup({ allowedGroups: ['admins', 'ops'] });
    let r = await g.signIn(alice);
    await expect(g.provider.finish(r.cb, REDIRECT, r.s)).resolves.toBeTruthy();
    r = await g.signIn({ sub: 'u-carol', claims: { preferred_username: 'carol', email: 'c@example.com', groups: [] } });
    await expect(g.provider.finish(r.cb, REDIRECT, r.s)).rejects.toMatchObject({ reason: 'group' });

    const d = oidcSetup({ allowedDomains: ['example.com'] });
    r = await d.signIn(alice);
    await expect(d.provider.finish(r.cb, REDIRECT, r.s)).resolves.toBeTruthy();
    r = await d.signIn({ sub: 'u-x', claims: { email: 'x@evil.example', email_verified: true, name: 'X' } });
    await expect(d.provider.finish(r.cb, REDIRECT, r.s)).rejects.toBeInstanceOf(LoginDenied);
    // Right domain but unverified: refused, unless the provider is configured to trust emails.
    const unverified: FakeUser = { sub: 'u-y', claims: { email: 'y@example.com', email_verified: false, name: 'Y' } };
    r = await d.signIn(unverified);
    await expect(d.provider.finish(r.cb, REDIRECT, r.s)).rejects.toMatchObject({ reason: 'domain' });
    const t = oidcSetup({ allowedDomains: ['example.com'], trustEmail: true });
    r = await t.signIn(unverified);
    await expect(t.provider.finish(r.cb, REDIRECT, r.s)).resolves.toMatchObject({ emailVerified: true });
  });

  it('discovery failures are retried on the next login', async () => {
    const idp = new FakeOidcProvider();
    let fail = true;
    const provider = oidcProvider(
      { id: 'kc', type: 'oidc', name: 'K', issuer: idp.issuer, clientId: 'pulse', clientSecret: 'secret', scopes: ['openid'], trustEmail: false, allowHttp: false },
      { fetch: (i, init) => (fail ? Promise.reject(new Error('down')) : idp.fetch(i, init)) },
    );
    await expect(provider.start(REDIRECT, secrets())).rejects.toThrow();
    fail = false;
    await expect(provider.start(REDIRECT, secrets())).resolves.toBeInstanceOf(URL);
  });
});

function ghSetup(over: Partial<GithubProviderConfig> = {}) {
  const gh = new FakeGithub();
  const cfg: GithubProviderConfig = {
    id: 'github',
    type: 'github',
    name: 'GitHub',
    clientId: gh.clientId,
    clientSecret: gh.clientSecret,
    teamsAsGroups: true,
    webUrl: 'https://github.com',
    apiUrl: 'https://api.github.com',
    allowHttp: false,
    ...over,
  };
  const provider = githubProvider(cfg, { fetch: gh.fetch });
  const signIn = async (user: FakeGithubUser, s = secrets()) => ({ cb: gh.authorize(await provider.start(REDIRECT, s), user), s });
  return { gh, provider, signIn };
}

const octo: FakeGithubUser = {
  id: 583231,
  login: 'octocat',
  name: 'The Octocat',
  emails: [
    { email: 'octo@users.noreply.github.com', primary: false, verified: true },
    { email: 'octo@acme.example', primary: true, verified: true },
  ],
  orgs: ['acme', 'other'],
  teams: [
    { org: 'acme', slug: 'sre' },
    { org: 'acme', slug: 'platform' },
  ],
};

describe('GitHub provider', () => {
  it('authorize URL: scopes, state, PKCE S256', async () => {
    const { provider } = ghSetup();
    const s = secrets();
    const u = await provider.start(REDIRECT, s);
    expect(u.origin + u.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(u.searchParams.get('scope')).toBe('read:user user:email read:org');
    expect(u.searchParams.get('state')).toBe(s.state);
    expect(u.searchParams.get('code_challenge')).toBe(await oidc.calculatePKCECodeChallenge(s.verifier));
    expect(u.searchParams.get('code_challenge_method')).toBe('S256');
  });

  it('user, primary verified email, orgs and teams as groups (paginated)', async () => {
    const { provider, signIn, gh } = ghSetup({ allowedOrgs: ['ACME'] });
    gh.pageSize = 1;
    const { cb, s } = await signIn(octo);
    expect(await provider.finish(cb, REDIRECT, s)).toEqual({
      subject: '583231',
      username: 'octocat',
      displayName: 'The Octocat',
      email: 'octo@acme.example',
      emailVerified: true,
      avatarUrl: 'https://avatars.example/583231',
      groups: ['acme', 'other', 'acme/sre', 'acme/platform'],
    });
  });

  it('allowedOrgs gates sign-in; teamsAsGroups=false keeps orgs only', async () => {
    const denied = ghSetup({ allowedOrgs: ['initech'] });
    const r = await denied.signIn(octo);
    await expect(denied.provider.finish(r.cb, REDIRECT, r.s)).rejects.toMatchObject({ reason: 'org' });
    // Refused before teams/emails are read.
    expect(denied.gh.log.some((l) => l.endsWith('/user/teams'))).toBe(false);

    const orgsOnly = ghSetup({ teamsAsGroups: false });
    const r2 = await orgsOnly.signIn(octo);
    expect((await orgsOnly.provider.finish(r2.cb, REDIRECT, r2.s)).groups).toEqual(['acme', 'other']);
  });

  it('rejects a forged state and a wrong PKCE verifier; no verified email means none', async () => {
    const { provider, signIn } = ghSetup();
    let r = await signIn(octo);
    const cb = new URL(r.cb);
    cb.searchParams.set('state', 'x');
    await expect(provider.finish(cb, REDIRECT, r.s)).rejects.toThrow(/state/);
    r = await signIn(octo);
    await expect(provider.finish(r.cb, REDIRECT, { ...r.s, verifier: oidc.randomPKCECodeVerifier() })).rejects.toThrow(/token exchange/);
    r = await signIn({ ...octo, emails: [{ email: 'u@x.example', primary: true, verified: false }] });
    await expect(provider.finish(r.cb, REDIRECT, r.s)).resolves.toMatchObject({ email: null, emailVerified: false });
  });
});

describe('AUTH_PROVIDERS parsing', () => {
  const env = { KC: 'from-env' };
  it('resolves env: secrets, applies defaults, rejects bad input', () => {
    const [kc, gh] = parseProviders(
      JSON.stringify([
        { id: 'keycloak', type: 'oidc', name: 'Keycloak', issuer: 'http://127.0.0.1:8180/realms/pulse', clientId: 'pulse', clientSecret: 'env:KC', groupsClaim: 'groups' },
        { id: 'github', type: 'github', name: 'GitHub', clientId: 'x', clientSecret: 'y', allowedOrgs: ['acme'] },
      ]),
      env,
    );
    expect(kc).toMatchObject({ clientSecret: 'from-env', scopes: ['openid', 'profile', 'email'] });
    expect(gh).toMatchObject({ teamsAsGroups: true, apiUrl: 'https://api.github.com' });

    const one = (p: object) => () => parseProviders(JSON.stringify([{ type: 'oidc', name: 'X', issuer: 'https://i.example', clientId: 'a', clientSecret: 'b', ...p }]), env);
    expect(one({ id: 'password' })).toThrow(/reserved/);
    expect(one({ id: 'Bad Id' })).toThrow(/id/);
    expect(one({ id: 'x', issuer: 'http://idp.example' })).toThrow(/https/);
    expect(one({ id: 'x', issuer: 'http://keycloak:8080/realms/a', allowHttp: true })).not.toThrow();
    expect(one({ id: 'x', clientSecret: 'env:MISSING' })).toThrow(/MISSING/);
    expect(() => parseProviders('[{"id":"a","type":"github","name":"A","clientId":"1","clientSecret":"2"},{"id":"a","type":"github","name":"B","clientId":"1","clientSecret":"2"}]', env)).toThrow(/duplicate/);
    expect(() => parseProviders('not json', env)).toThrow(/JSON/);
  });
});
