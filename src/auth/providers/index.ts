import type { ProviderConfig } from '../../config.js';
import { githubProvider } from './github.js';
import { oidcProvider } from './oidc.js';

/**
 * Login providers for AUTH_MODE=oidc. Each one runs the redirect flow with its IdP and returns an
 * ExternalProfile; it never touches cookies or the database (src/web/auth.ts does).
 */

/** What a login transaction must remember between the redirect and the callback. */
export interface LoginSecrets {
  state: string;
  /** PKCE code_verifier. */
  verifier: string;
  /** OIDC only. */
  nonce?: string;
}

export interface ExternalProfile {
  subject: string;
  username: string | null;
  displayName: string;
  /** The address the provider gave, verified or not. */
  email: string | null;
  emailVerified: boolean;
  avatarUrl: string | null;
  /** Group names as the provider calls them (no "provider:" prefix). */
  groups: string[];
}

export interface LoginProvider {
  readonly id: string;
  readonly name: string;
  readonly type: ProviderConfig['type'];
  /** The IdP authorization URL for a new transaction. */
  start(redirectUri: string, secrets: LoginSecrets): Promise<URL>;
  /** Exchanges the callback (the full external URL, with its query) for the user's profile. */
  finish(callbackUrl: URL, redirectUri: string, secrets: LoginSecrets): Promise<ExternalProfile>;
  /**
   * Origins the browser is redirected to when sign-in starts, for the login page's CSP `form-action`
   * (browsers check the redirect after a form POST against it).
   */
  authorizeOrigins(): string[];
  /** Fetches discovery metadata ahead of the first login (OIDC); logs, never throws. */
  warm?(): Promise<void>;
}

/** Sign-in refused by policy: the message the user sees depends on the reason, nothing more. */
export class LoginDenied extends Error {
  constructor(
    readonly reason: 'org' | 'domain' | 'group' | 'disabled',
    detail: string,
  ) {
    super(detail);
    this.name = 'LoginDenied';
  }
}

/** The user stopped at the IdP (error=access_denied). */
export class LoginCancelled extends Error {
  constructor() {
    super('cancelled at the provider');
    this.name = 'LoginCancelled';
  }
}

export interface ProviderOptions {
  /** Replaces global fetch (tests). */
  fetch?: typeof fetch;
}

export function createLoginProvider(cfg: ProviderConfig, opts: ProviderOptions = {}): LoginProvider {
  return cfg.type === 'github' ? githubProvider(cfg, opts) : oidcProvider(cfg, opts);
}

/** allowedDomains / allowedGroups, shared by every provider type. Throws LoginDenied. */
export function checkPolicy(cfg: Pick<ProviderConfig, 'allowedDomains' | 'allowedGroups'>, p: ExternalProfile): void {
  if (cfg.allowedDomains?.length) {
    const domain = p.emailVerified && p.email ? p.email.slice(p.email.lastIndexOf('@') + 1).toLowerCase() : null;
    if (!domain || !cfg.allowedDomains.includes(domain)) throw new LoginDenied('domain', `email domain ${domain ?? '(no verified email)'} not allowed`);
  }
  if (cfg.allowedGroups?.length) {
    const have = new Set(p.groups.map((g) => g.toLowerCase()));
    if (!cfg.allowedGroups.some((g) => have.has(g.replace(/^\//, '').toLowerCase()))) throw new LoginDenied('group', 'not in an allowed group');
  }
}

/** fetch with a timeout, so a hung IdP doesn't hold the callback forever. */
export function timedFetch(base: typeof fetch = fetch, ms = 10_000): typeof fetch {
  return (input, init) => base(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(ms) });
}
