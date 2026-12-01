import { createHash } from 'node:crypto';
import type { Context } from 'hono';

/** Short stable hash of what a live fragment shows (never of `now`: times tick client-side). */
export function fingerprint(value: unknown): string {
  return createHash('sha1').update(JSON.stringify(value)).digest('base64url').slice(0, 16);
}

/** The client already shows this fragment: answer 204 so htmx doesn't swap. */
export function unchanged(c: Context, fp: string): boolean {
  return c.req.header('HX-Request') === 'true' && c.req.header('HX-Pulse-FP') === fp;
}
