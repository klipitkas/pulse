// Plain-text formatting shared by the web views and the action service (no JSX, no web imports).

/** Hash-like versions show their first 8 chars (like git); anything else is shown as is. */
export function shortVersion(v: string): string {
  return /^[0-9a-f]{16,}$/i.test(v) ? v.slice(0, 8) : v;
}

/** "1 step", "3 steps", "1 recovery"/"2 recoveries" (pass `many`). */
export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}
