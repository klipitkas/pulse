/**
 * PULSE_ADMINS: who is made admin at sign-in, so the first admin can get in (docs/AUTH.md).
 * A comma list; each entry is one of
 *   provider:sub:<id>       a configured provider id and the account's immutable subject (recommended)
 *   provider:name@host      a verified email scoped to a specific provider id
 *   provider:username       a configured provider id (or "password" / "proxy") and the account's username
 *   name@example.com        a verified email address (any provider)
 *   octocat                 a GitHub login (any provider of type github)
 * Matching ignores case. Unverified emails never match.
 */

export interface BootstrapCandidate {
  provider: string;
  providerType: 'oidc' | 'github' | 'password' | 'proxy';
  subject?: string | null;
  username: string | null;
  /** Only a verified address. */
  email: string | null;
}

export function parseAdmins(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

export function isBootstrapAdmin(admins: readonly string[], who: BootstrapCandidate): boolean {
  const subject = who.subject?.toLowerCase() ?? null;
  const username = who.username?.toLowerCase() ?? null;
  const email = who.email?.toLowerCase() ?? null;
  const provider = who.provider.toLowerCase();
  return admins.some((entry) => {
    const colon = entry.indexOf(':');
    if (colon > 0) {
      if (entry.slice(0, colon) !== provider) return false;
      const rest = entry.slice(colon + 1);
      if (rest.startsWith('sub:')) return subject !== null && rest.slice(4) === subject;
      if (rest.includes('@')) return email !== null && rest === email;
      return username !== null && rest === username;
    }
    if (entry.includes('@')) return email !== null && entry === email;
    return who.providerType === 'github' && username !== null && entry === username;
  });
}
