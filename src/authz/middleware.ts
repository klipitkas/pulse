// Server-side enforcement. Mounted after the auth middleware
// (which puts `principal` on the context):
//  - every request: the principal's visible apps and admin flag (navigation reads these);
//  - /apps/:id and /apps/:id/*: no access → the 404 page (an app you can't see doesn't exist);
//    access goes on the context, and the rest of the request runs with its payload flag
//    (withPayloadAccess), which the payload components and the redaction read;
//  - actions (GET dialog and POST) need write, otherwise 403;
//  - the raw payload route answers 403 while payloads are hidden.
import type { Context, Env, Hono, MiddlewareHandler } from 'hono';
import { withPayloadAccess } from './hide.js';
import { asAuthzPrincipal, type AppAccess, type Authz, type AuthzPrincipal } from './types.js';

export type AuthzVariables = {
  authzPrincipal: AuthzPrincipal;
  /** App ids this principal can see, in registry order. */
  visibleApps: string[];
  /** May use /admin (needs a Pulse database). */
  isAdmin: boolean;
  /** This request's access to the app in its path (set on /apps/:id routes only). */
  access: AppAccess;
};
export type AuthzEnv = { Variables: AuthzVariables };

// Visible to every Context, whatever the app's Env (the auth middleware's AuthEnv stays as it is).
declare module 'hono' {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type -- declaration merging needs an interface
  interface ContextVariableMap extends AuthzVariables {}
}

export const READ_ONLY_REASON = 'You have read-only access to this app';

export interface EnforceOptions {
  authz: Authz;
  /** Whether an app id is configured (unknown ids are left to the routes' own 404). */
  known: (appId: string) => boolean;
  /** The 404 page, identical to an unknown app's. */
  notFound: (c: Context) => Response | Promise<Response>;
  /** Who the request is; default the auth middleware's `principal` (tests pass their own). */
  principalOf?: (c: Context) => unknown;
  /** 403 for actions without write. */
  forbidden: (c: Context, text: string) => Response | Promise<Response>;
}

const APP_PATH = /^\/apps\/([^/]+)(\/.*)?$/;
const ACTION_PATH = /^\/workflows\/[^/]+\/actions(\/|$)/;
const PAYLOAD_PATH = /^\/workflows\/[^/]+\/payload\/?$/;
const EVENTS_PATH = /^\/events\/?$/;

function appIdOf(path: string): { id: string; rest: string } | undefined {
  const m = APP_PATH.exec(path);
  if (!m) return undefined;
  try {
    return { id: decodeURIComponent(m[1]!), rest: m[2] ?? '' };
  } catch {
    return undefined;
  }
}

export function enforceAuthz<E extends Env>(app: Hono<E>, opts: EnforceOptions): void {
  const { authz } = opts;
  const mw: MiddlewareHandler = async (c, next) => {
    const p = asAuthzPrincipal(opts.principalOf ? opts.principalOf(c) : c.get('principal'));
    c.set('authzPrincipal', p);
    const [visible, admin] = await Promise.all([authz.visibleApps(p), authz.isAdmin(p)]);
    c.set('visibleApps', visible);
    c.set('isAdmin', admin);

    const target = appIdOf(c.req.path);
    if (!target || !opts.known(target.id)) return next();
    const access = await authz.accessFor(p, target.id);
    if (!access) {
      // The live stream and fragments get a bare 404; pages the normal 404 page.
      if (EVENTS_PATH.test(target.rest)) return c.text('Not found', 404);
      return opts.notFound(c);
    }
    c.set('access', access);
    if (ACTION_PATH.test(target.rest) && access.role !== 'write') return opts.forbidden(c, READ_ONLY_REASON);
    if (access.hidePayloads && PAYLOAD_PATH.test(target.rest)) return c.text('Hidden by your permissions', 403);
    await withPayloadAccess(access.hidePayloads, () => next());
  };
  app.use(mw as unknown as MiddlewareHandler<E>);
}
