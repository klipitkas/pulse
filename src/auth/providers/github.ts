import { createHash, timingSafeEqual } from 'node:crypto';
import type { GithubProviderConfig } from '../../config.js';
import { cleanGroups } from '../../shared/groups.js';
import { checkPolicy, LoginCancelled, LoginDenied, timedFetch, type ExternalProfile, type LoginProvider, type ProviderOptions } from './index.js';

/**
 * GitHub (OAuth App or GitHub App user tokens; OAuth2 web flow, not OIDC): state + PKCE (S256, which
 * GitHub supports on the web flow), then the user, the primary verified email, organizations and teams.
 *
 *  - subject: the numeric user id (stable across renames); username: the login.
 *  - groups: each organization ("acme") and, with teamsAsGroups, each team ("acme/sre").
 *  - allowedOrgs: sign-in only for members of one of them (checked before anything is stored).
 *
 * Scopes: read:user user:email read:org. Organizations that restrict OAuth App access only show up once
 * an org owner approves the app (docs/AUTH.md).
 */

export const GITHUB_SCOPES = 'read:user user:email read:org';
const MAX_PAGES = 10;

type Json = Record<string, unknown>;

const s256 = (v: string) => createHash('sha256').update(v).digest('base64url');
const sameString = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export function githubProvider(cfg: GithubProviderConfig, opts: ProviderOptions = {}): LoginProvider {
  const f = timedFetch(opts.fetch ?? fetch);
  const web = cfg.webUrl.replace(/\/+$/, '');
  const api = cfg.apiUrl.replace(/\/+$/, '');

  const getJson = async (token: string, path: string): Promise<{ body: unknown; next: string | null }> => {
    const res = await f(path.startsWith('http') ? path : `${api}${path}`, {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'pulse' },
    });
    if (!res.ok) throw new Error(`GitHub API ${new URL(path, api).pathname}: HTTP ${res.status}`);
    const link = res.headers.get('link') ?? '';
    const next = /<([^>]+)>;\s*rel="next"/.exec(link)?.[1] ?? null;
    // Only follow pagination on the API host.
    return { body: await res.json(), next: next && next.startsWith(`${api}/`) ? next : null };
  };
  const getAll = async (token: string, path: string): Promise<Json[]> => {
    const out: Json[] = [];
    let url: string | null = `${path}${path.includes('?') ? '&' : '?'}per_page=100`;
    for (let i = 0; url && i < MAX_PAGES; i++) {
      const { body, next }: { body: unknown; next: string | null } = await getJson(token, url);
      if (!Array.isArray(body)) throw new Error(`GitHub API ${path}: expected a list`);
      out.push(...(body.filter((x) => x && typeof x === 'object') as Json[]));
      url = next;
    }
    return out;
  };

  return {
    id: cfg.id,
    name: cfg.name,
    type: 'github',

    authorizeOrigins: () => [new URL(web).origin],

    async start(redirectUri, secrets) {
      const u = new URL(`${web}/login/oauth/authorize`);
      u.search = new URLSearchParams({
        client_id: cfg.clientId,
        redirect_uri: redirectUri,
        scope: GITHUB_SCOPES,
        state: secrets.state,
        code_challenge: s256(secrets.verifier),
        code_challenge_method: 'S256',
        allow_signup: 'false',
      }).toString();
      return u;
    },

    async finish(callbackUrl, redirectUri, secrets) {
      const q = callbackUrl.searchParams;
      if (q.get('error') === 'access_denied') throw new LoginCancelled();
      if (q.get('error')) throw new Error(`GitHub returned error ${q.get('error')}`);
      const state = q.get('state');
      if (!state || !sameString(state, secrets.state)) throw new Error('state mismatch');
      const code = q.get('code');
      if (!code) throw new Error('no code in the callback');

      const tokenRes = await f(`${web}/login/oauth/access_token`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': 'pulse' },
        body: new URLSearchParams({ client_id: cfg.clientId, client_secret: cfg.clientSecret, code, redirect_uri: redirectUri, code_verifier: secrets.verifier }),
      });
      const tok = (await tokenRes.json().catch(() => ({}))) as Json;
      // GitHub answers 200 with {error} for a bad code/verifier.
      if (!tokenRes.ok || typeof tok.access_token !== 'string') throw new Error(`token exchange failed: ${typeof tok.error === 'string' ? tok.error : `HTTP ${tokenRes.status}`}`);
      const token = tok.access_token;

      const user = (await getJson(token, '/user')).body as Json;
      if (typeof user?.id !== 'number' || typeof user.login !== 'string') throw new Error('GitHub /user returned no id');
      const orgs = (await getAll(token, '/user/orgs')).map((o) => o.login).filter((l): l is string => typeof l === 'string');
      const orgSet = new Set(orgs.map((o) => o.toLowerCase()));
      if (cfg.allowedOrgs?.length && !cfg.allowedOrgs.some((o) => orgSet.has(o.toLowerCase()))) {
        throw new LoginDenied('org', `${user.login} is not a member of ${cfg.allowedOrgs.join(', ')}`);
      }
      const teams = cfg.teamsAsGroups
        ? (await getAll(token, '/user/teams'))
            .map((t) => {
              const org = (t.organization as Json | undefined)?.login;
              return typeof org === 'string' && typeof t.slug === 'string' ? `${org}/${t.slug}` : null;
            })
            .filter((t): t is string => t !== null)
        : [];
      const emails = await getAll(token, '/user/emails').catch(() => [] as Json[]);
      const primary = emails.find((e) => e.primary === true && e.verified === true && typeof e.email === 'string');

      const profile: ExternalProfile = {
        subject: String(user.id),
        username: user.login,
        displayName: typeof user.name === 'string' && user.name.trim() ? user.name.trim().slice(0, 200) : user.login,
        email: primary ? (primary.email as string) : null,
        emailVerified: !!primary,
        avatarUrl: typeof user.avatar_url === 'string' && user.avatar_url.startsWith('https://') ? user.avatar_url : null,
        groups: cleanGroups([...orgs, ...teams]),
      };
      checkPolicy(cfg, profile);
      return profile;
    },
  };
}
