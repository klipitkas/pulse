/** Normalises a list of group names from a claim/header: strings only, trimmed, deduplicated, bounded. */
export function cleanGroups(values: unknown, max = 500): string[] {
  const list = Array.isArray(values) ? values : typeof values === 'string' ? [values] : [];
  const out = new Set<string>();
  for (const v of list) {
    if (typeof v !== 'string') continue;
    // Keycloak's "full group path" form starts with "/"; "/ops" and "ops" are the same group.
    const g = v.trim().replace(/^\//, '');
    // eslint-disable-next-line no-control-regex
    if (!g || g.length > 200 || /[\u0000-\u001f\u007f]/.test(g)) continue;
    out.add(g);
    if (out.size >= max) break;
  }
  return [...out];
}
