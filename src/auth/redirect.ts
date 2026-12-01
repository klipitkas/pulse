/**
 * Open-redirect guard for `next=`: only a same-origin, relative path ("/apps/x?y=1") passes.
 * Anything else ("//evil.example", "/\evil", "https://…", "javascript:", control characters,
 * the login page itself) falls back to "/".
 */
export function safeNext(next: string | undefined | null): string {
  if (!next || next.length > 2048) return '/';
  if (!next.startsWith('/') || next.startsWith('//') || next.includes('\\')) return '/';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(next)) return '/';
  let u: URL;
  try {
    u = new URL(next, 'http://pulse.invalid');
  } catch {
    return '/';
  }
  if (u.origin !== 'http://pulse.invalid') return '/';
  if (u.pathname === '/login' || u.pathname === '/logout') return '/';
  return `${u.pathname}${u.search}${u.hash}`;
}

/** "/login?next=…" for the given path, or plain "/login" when there's nowhere worth returning to. */
export function loginUrl(next: string | undefined): string {
  const n = safeNext(next);
  return n === '/' ? '/login' : `/login?next=${encodeURIComponent(n)}`;
}
