import { UnsupportedSchemaError } from '../sysdb/types.js';

/** A reader error turned into something safe to show. */
export interface ViewError {
  title: string;
  detail: string;
  kind: 'unsupported' | 'unreachable' | 'timeout' | 'failed';
}

interface ErrLike {
  name?: string;
  code?: string;
  message?: string;
  errors?: unknown[];
}

const CONNECT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'CONNECT_TIMEOUT', 'CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED']);

/** The error itself, or the first nested one of an AggregateError (postgres.js tries each address). */
function root(err: unknown): ErrLike {
  const e = (err ?? {}) as ErrLike;
  if (Array.isArray(e.errors) && e.errors.length > 0 && !e.message) {
    // Error fields are non-enumerable: copy them explicitly.
    const first = (e.errors[0] ?? {}) as ErrLike;
    return { name: first.name, message: first.message, code: first.code ?? e.code };
  }
  return e;
}

/**
 * One-line, secret-free summary for logs, e.g. "AggregateError ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:5433".
 * Node/postgres.js messages carry host:port at most, never the connection string or password;
 * anything URL-shaped is masked anyway.
 */
export function summarizeError(err: unknown): string {
  const outer = (err ?? {}) as ErrLike;
  const r = root(err);
  const code = r.code ?? outer.code;
  const msg = (r.message || outer.message || '').replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, '<url>');
  const name = outer.name ?? 'Error';
  return `${name}${code ? ` ${code}` : ''}${msg ? `: ${msg}` : ''}`;
}

const lastLogged = new Map<string, { at: number; suppressed: number }>();

/** console.error with per-key de-duplication: an identical message logs at most once per 30 s, with a count. */
export function logRateLimited(key: string, message: string, now = Date.now()): void {
  const k = `${key}\u0000${message}`;
  const prev = lastLogged.get(k);
  if (prev && now - prev.at < 30_000) {
    prev.suppressed++;
    return;
  }
  const extra = prev && prev.suppressed > 0 ? ` (repeated ${prev.suppressed}× in the last 30 s)` : '';
  lastLogged.set(k, { at: now, suppressed: 0 });
  if (lastLogged.size > 500) lastLogged.delete(lastLogged.keys().next().value!);
  console.error(`${message}${extra}`);
}

/** Details go to the log, never to the page (UnsupportedSchemaError messages are written for users). */
export function describeError(err: unknown, appId: string): ViewError {
  if (err instanceof UnsupportedSchemaError) {
    return { kind: 'unsupported', title: 'This system database is not supported', detail: err.message };
  }
  logRateLimited(appId, `[pulse] app=${appId} read failed: ${summarizeError(err)}`);
  const r = root(err);
  const code = r.code ?? (err as ErrLike | undefined)?.code;
  if (code && CONNECT_CODES.has(code)) {
    const why = code === 'ECONNREFUSED' ? 'connection refused' : code === 'ENOTFOUND' || code === 'EAI_AGAIN' ? 'host not found' : code.toLowerCase().replace(/_/g, ' ');
    return { kind: 'unreachable', title: `Can't reach the system database (${why})`, detail: 'Check that Postgres is running and reachable from Pulse. Pulse keeps retrying.' };
  }
  const timeout = /statement timeout|canceling statement|timed? ?out/i.test(r.message ?? '');
  return timeout
    ? { kind: 'timeout', title: 'The query timed out', detail: 'The system database took too long to answer. Try a narrower time range or fewer filters.' }
    : { kind: 'failed', title: 'Could not read the system database', detail: 'The query failed. The server log has the details.' };
}
