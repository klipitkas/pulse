/**
 * Identity, not permission. An auth mode (none / password / proxy / oidc) only
 * answers "who is this?" with a Principal; what that principal may do on an app is decided by the
 * authorization layer (src/authz), which never reads cookies or headers.
 */

/** How the principal was established. */
export type PrincipalVia = 'none' | 'password' | 'proxy' | 'oidc';

export interface Principal {
  /** pulse_app.users id; null without PULSE_DATABASE_URL (and in AUTH_MODE=none). */
  userId: string | null;
  /** Display name; also what the audit log records as the actor. */
  name: string;
  email?: string;
  /** Global admin: manages users and grants, write on every app. */
  isAdmin: boolean;
  /** "provider:group" (e.g. "keycloak:ops", "github:acme/sre", "proxy:admins"); empty when the source has none. */
  groups: string[];
  via: PrincipalVia;
}

/**
 * AUTH_MODE=none: nobody signs in. Pulse is only reachable by people you already trust (loopback, an
 * SSH tunnel, a private network), so the anonymous principal is admin, as before roles existed.
 */
export const ANONYMOUS: Readonly<Principal> = Object.freeze({ userId: null, name: 'anonymous', isAdmin: true, groups: [], via: 'none' as const });

/** "provider:group" for each group name from one provider. */
export const qualifyGroups = (provider: string, groups: readonly string[]): string[] => groups.map((g) => `${provider}:${g}`);
