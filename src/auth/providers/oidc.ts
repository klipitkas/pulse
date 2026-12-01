import * as client from 'openid-client';
import type { OidcProviderConfig } from '../../config.js';
import { cleanGroups } from '../../shared/groups.js';
import { checkPolicy, LoginCancelled, type ExternalProfile, type LoginProvider, type ProviderOptions } from './index.js';

/**
 * Generic OpenID Connect (Keycloak, Authentik, GitLab, …) with openid-client: discovery (cached, retried
 * after a failure), Authorization Code + PKCE (S256) + state + nonce, ID token validation (signature via
 * the cached JWKS, iss, aud, exp, nonce), RFC 9207 `iss` checks when the IdP sends it, and userinfo when
 * the ID token lacks the profile or the groups claim (GitLab only puts `groups` in userinfo).
 */
export function oidcProvider(cfg: OidcProviderConfig, opts: ProviderOptions = {}): LoginProvider {
  let configP: Promise<client.Configuration> | undefined;
  let authOrigin: string | undefined;
  const issuerUrl = new URL(cfg.issuer);
  const insecure = issuerUrl.protocol === 'http:';

  const config = (): Promise<client.Configuration> => {
    configP ??= client
      .discovery(issuerUrl, cfg.clientId, undefined, client.ClientSecretPost(cfg.clientSecret), {
        ...(insecure ? { execute: [client.allowInsecureRequests] } : {}),
        ...(opts.fetch ? { [client.customFetch]: opts.fetch as client.CustomFetch } : {}),
        timeout: 10,
      })
      .then((c) => {
        const ep = c.serverMetadata().authorization_endpoint;
        if (ep) authOrigin = new URL(ep).origin;
        return c;
      })
      .catch((err: unknown) => {
        configP = undefined; // retry on the next login
        throw err;
      });
    return configP;
  };

  return {
    id: cfg.id,
    name: cfg.name,
    type: 'oidc',

    authorizeOrigins: () => [...new Set([issuerUrl.origin, ...(authOrigin ? [authOrigin] : [])])],

    async warm() {
      try {
        await config();
      } catch (err) {
        console.warn(`[pulse] auth: discovery for provider "${cfg.id}" failed (will retry at sign-in): ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    async start(redirectUri, secrets) {
      const c = await config();
      return client.buildAuthorizationUrl(c, {
        redirect_uri: redirectUri,
        scope: cfg.scopes.join(' '),
        state: secrets.state,
        nonce: secrets.nonce ?? '',
        code_challenge: await client.calculatePKCECodeChallenge(secrets.verifier),
        code_challenge_method: 'S256',
      });
    },

    async finish(callbackUrl, redirectUri, secrets) {
      if (callbackUrl.searchParams.get('error') === 'access_denied') throw new LoginCancelled();
      const c = await config();
      const tokens = await client.authorizationCodeGrant(
        c,
        callbackUrl,
        { pkceCodeVerifier: secrets.verifier, expectedState: secrets.state, expectedNonce: secrets.nonce, idTokenExpected: true },
        { redirect_uri: redirectUri },
      );
      const idClaims = tokens.claims();
      if (!idClaims) throw new Error('no ID token in the token response');
      let claims: Record<string, unknown> = { ...idClaims };
      const missing = !claims.email || !(claims.name || claims.preferred_username) || (cfg.groupsClaim !== undefined && claims[cfg.groupsClaim] === undefined);
      if (missing && c.serverMetadata().userinfo_endpoint) {
        const info = await client.fetchUserInfo(c, tokens.access_token, idClaims.sub);
        // The ID token wins where both have a claim; userinfo only fills gaps.
        // Never pair an ID token's email with UserInfo's email_verified for a different address.
        const idEmail = str(claims.email);
        const infoEmail = str(info.email);
        const safeInfo: Record<string, unknown> =
          idEmail && (!infoEmail || infoEmail.toLowerCase() !== idEmail.toLowerCase()) ? { ...info, email_verified: undefined } : info;
        claims = { ...safeInfo, ...claims };
      }
      const profile = profileFromClaims(cfg, claims);
      checkPolicy(cfg, profile);
      return profile;
    },
  };
}

const str = (v: unknown, max = 320): string | null => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null);

/** Maps standard OIDC claims (plus `nickname`, GitLab's username) to a profile. */
export function profileFromClaims(cfg: Pick<OidcProviderConfig, 'groupsClaim' | 'trustEmail'>, claims: Record<string, unknown>): ExternalProfile {
  const subject = str(claims.sub, 255);
  if (!subject) throw new Error('ID token without a subject');
  const username = str(claims.preferred_username, 200) ?? str(claims.nickname, 200);
  const email = str(claims.email);
  const displayName = str(claims.name, 200) ?? username ?? email ?? subject;
  return {
    subject,
    username,
    displayName,
    email,
    emailVerified: !!email && (claims.email_verified === true || claims.email_verified === 'true' || cfg.trustEmail === true),
    avatarUrl: str(claims.picture, 2000)?.match(/^https:\/\//) ? str(claims.picture, 2000) : null,
    groups: cfg.groupsClaim ? cleanGroups(claims[cfg.groupsClaim]) : [],
  };
}
