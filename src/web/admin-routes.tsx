// /admin routes (docs/AUTH.md "Permissions"). Admins only: anyone else gets the 404 page, so the
// admin UI doesn't announce itself. Every change: CSRF, a fresh admin check (not the cached one), a
// row in admin_audit, authz cache invalidation, and a toast (htmx) or a redirect with a flash (no JS).
import type { Context, Env, Hono } from 'hono';
import { explainAccess } from '../authz/explain.js';
import '../authz/middleware.js';
import type { AdminMutationResult, AdminUser, AuditAction, AuthzStore } from '../authz/store.js';
import type { Authz, AuthzPrincipal, Grant, GrantInput, Role } from '../authz/types.js';
import type { AppInfo } from '../registry.js';
import type { ShellContext } from './components/index.js';
import { csrfToken, verifyCsrf } from './csrf.js';
import {
  AUDIT_PAGE,
  AccessContent,
  AccessPage,
  AdminDone,
  AuditCard,
  AuditMore,
  AuditPage,
  GrantDeleteDialog,
  GrantDeletePage,
  GrantDialog,
  GrantForm,
  GrantPage,
  NoAppsPage,
  USER_OPS,
  UserOpDialog,
  UserOpForm,
  UserOpPage,
  UserPage,
  UsersCard,
  UsersPage,
  accessUrl,
  matchAudit,
  matchUser,
  roleLabel,
  userOpBlocked,
  type AccessData,
  type AdminCtx,
  type UserOp,
} from './views/admin.js';

type Node = { toString(): string | Promise<string> };

export interface AdminDeps {
  authz: Authz;
  store: AuthzStore;
  /** Every configured app (admins manage grants for all of them). */
  apps: () => AppInfo[];
  shellOf: (c: Context) => ShellContext;
  notFound: (c: Context) => Response | Promise<Response>;
  now: () => number;
}

const isHx = (c: Context) => c.req.header('HX-Request') === 'true' && c.req.header('HX-History-Restore-Request') !== 'true';

async function page(c: Context, node: Node, status: 200 | 400 = 200) {
  return c.html(`<!doctype html>${await node.toString()}`, status);
}

const FLASH: Record<string, string> = {
  'make-admin': 'Made admin.',
  'remove-admin': 'Admin removed.',
  disable: 'User disabled and signed out.',
  enable: 'User enabled.',
  revoke: 'Sessions revoked.',
  'grant-saved': 'Grant saved.',
  'grant-removed': 'Grant removed.',
};

const DONE_TEXT: Record<UserOp, string> = {
  'make-admin': 'Made admin',
  'remove-admin': 'Admin removed',
  disable: 'Disabled and signed out',
  enable: 'Enabled',
  revoke: 'Sessions revoked',
};

const OP_ACTION: Record<UserOp, AuditAction> = {
  'make-admin': 'user.make_admin',
  'remove-admin': 'user.remove_admin',
  disable: 'user.disable',
  enable: 'user.enable',
  revoke: 'user.revoke_sessions',
};

/** "everyone" | "user:<id>" | "group:<provider:group>" → a grant subject, or an error. */
export function parseSubject(v: string | undefined): { subjectType: GrantInput['subjectType']; subject: string | null } | { error: string } {
  if (!v) return { error: 'Choose who gets access.' };
  if (v === 'everyone') return { subjectType: 'everyone', subject: null };
  if (v.startsWith('user:') && v.length > 5 && v.length <= 100) return { subjectType: 'user', subject: v.slice(5) };
  const g = v.startsWith('group:') ? v.slice(6) : '';
  // eslint-disable-next-line no-control-regex
  if (/^[^:\s]+:[^\u0000-\u001f]{1,300}$/.test(g)) return { subjectType: 'group', subject: g };
  return { error: 'Choose who gets access.' };
}

const parseRole = (v: string | undefined): Role | undefined => (v === 'read' || v === 'write' ? v : undefined);

export function mountAdmin<E extends Env>(app: Hono<E>, deps: AdminDeps): void {
  const { store, authz } = deps;
  const known = (id: string) => deps.apps().find((a) => a.id === id);

  const ctxOf = (c: Context, flash?: string): AdminCtx => ({
    shell: deps.shellOf(c),
    now: deps.now(),
    csrf: csrfToken(c),
    me: (c.get('authzPrincipal') as AuthzPrincipal | undefined)?.userId ?? null,
    flash: flash && FLASH[flash],
  });

  // Admins only; the same 404 page as any unknown address otherwise.
  const gate = async (c: Context, next: () => Promise<void>) => {
    if (!authz.managed || c.get('isAdmin') !== true) return deps.notFound(c);
    await next();
  };
  app.use('/admin', gate as never);
  app.use('/admin/*', gate as never);

  /** The form fields; the CSRF check; and the admin flag read fresh from the database. */
  const mutation = async (c: Context): Promise<{ field: (k: string) => string | undefined; actor: string | null } | Response> => {
    const form = await c.req.parseBody();
    const field = (k: string) => (typeof form[k] === 'string' ? (form[k] as string) : undefined);
    if (!verifyCsrf(c, field('csrf'))) return c.text('Invalid or missing CSRF token. Reload the page and try again.', 403);
    const p = c.get('authzPrincipal') as AuthzPrincipal;
    const state = p.userId ? await store.userState(p.userId) : null;
    const admin = state ? state.isAdmin && !state.disabled : p.isAdmin;
    if (!admin) return deps.notFound(c);
    return { field, actor: p.userId };
  };

  /** Success: htmx closes the dialog and shows a toast (which refreshes the page's regions); no JS redirects. */
  const done = (c: Context, text: string, redirect: string, flash: string) => {
    authz.invalidate();
    if (!isHx(c)) return c.redirect(`${redirect}${redirect.includes('?') ? '&' : '?'}done=${flash}`, 303);
    c.header('HX-Reswap', 'none');
    c.header('HX-Trigger', 'pulse-close-dialog');
    return c.html(<AdminDone text={text} />);
  };

  app.get('/admin', (c) => c.redirect('/admin/users', 302));

  // ---------------------------------------------------------------- users

  app.get('/admin/users', async (c) => {
    const q = (c.req.query('q') ?? '').slice(0, 200);
    const all = await store.listUsers();
    const users = all.filter((u) => matchUser(u, q));
    const url = `/admin/users${q ? `?q=${encodeURIComponent(q)}` : ''}`;
    const ctx = ctxOf(c, c.req.query('done'));
    if (isHx(c) && c.req.header('HX-Target') === 'admin-users') return c.html(<UsersCard ctx={ctx} users={users} total={all.length} q={q} url={url} />);
    return page(c, <UsersPage ctx={ctx} users={users} total={all.length} q={q} />);
  });

  const userAccess = async (u: AdminUser) => {
    const grants = await store.allGrants();
    const p: AuthzPrincipal = { userId: u.id, isAdmin: u.isAdmin, groups: u.groups };
    const state = { isAdmin: u.isAdmin, disabled: u.disabled };
    return deps.apps().map((a) => ({ app: a, explained: explainAccess(grants.filter((g) => g.appId === a.id), p, state) }));
  };

  app.get('/admin/users/:id', async (c) => {
    const u = await store.getUser(c.req.param('id'));
    if (!u) return deps.notFound(c);
    const [access, users] = await Promise.all([userAccess(u), store.listUsers()]);
    return page(c, <UserPage ctx={ctxOf(c, c.req.query('done'))} u={u} access={access} users={new Map(users.map((x) => [x.id, x.displayName]))} />);
  });

  const userOp = (c: Context): UserOp | undefined => {
    const op = c.req.param('op');
    return (USER_OPS as readonly string[]).includes(op ?? '') ? (op as UserOp) : undefined;
  };

  app.get('/admin/users/:id/:op', async (c) => {
    const op = userOp(c);
    const u = op && (await store.getUser(c.req.param('id')));
    if (!op || !u) return deps.notFound(c);
    const ctx = ctxOf(c);
    const error = userOpBlocked(op, u, ctx.me);
    if (isHx(c)) return c.html(error ? <UserOpForm ctx={ctx} u={u} op={op} modal error={error} /> : <UserOpDialog ctx={ctx} u={u} op={op} />);
    return page(c, <UserOpPage ctx={ctx} u={u} op={op} error={error} />);
  });

  app.post('/admin/users/:id/:op', async (c) => {
    const op = userOp(c);
    if (!op) return deps.notFound(c);
    const m = await mutation(c);
    if (m instanceof Response) return m;
    const u = await store.getUser(c.req.param('id'));
    if (!u) return deps.notFound(c);
    const ctx = ctxOf(c);
    const blocked = userOpBlocked(op, u, m.actor);
    if (blocked) {
      if (isHx(c)) return c.html(<UserOpForm ctx={ctx} u={u} op={op} modal error={blocked} />);
      return page(c, <UserOpPage ctx={ctx} u={u} op={op} error={blocked} />, 400);
    }
    let note = '';
    let result: AdminMutationResult = 'ok';
    if (op === 'make-admin' || op === 'remove-admin') result = await store.setAdmin(u.id, op === 'make-admin', m.actor);
    else if (op === 'disable' || op === 'enable') result = await store.setDisabled(u.id, op === 'disable', m.actor);
    else note = ` (${await store.revokeSessions(u.id)})`;
    if (result === 'not-admin') return deps.notFound(c);
    if (result === 'last-admin') {
      const err = 'Cannot remove or disable the last active admin.';
      if (isHx(c)) return c.html(<UserOpForm ctx={ctx} u={u} op={op} modal error={err} />);
      return page(c, <UserOpPage ctx={ctx} u={u} op={op} error={err} />, 400);
    }
    authz.invalidate();
    await store.audit(m.actor, OP_ACTION[op], { userId: u.id, name: u.displayName });
    return done(c, `${DONE_TEXT[op]}: ${u.displayName}${note}.`, `/admin/users/${u.id}`, op);
  });

  // ---------------------------------------------------------------- access (grants)

  const accessData = async (appId: string | undefined, userId: string | undefined): Promise<AccessData | null> => {
    const apps = deps.apps();
    const a = (appId && known(appId)) || apps[0];
    if (!a) return null;
    const [grants, users] = await Promise.all([store.grantsFor(a.id), store.listUsers()]);
    const user = userId ? users.find((u) => u.id === userId) : undefined;
    const preview = user
      ? { user, explained: explainAccess(grants, { userId: user.id, isAdmin: user.isAdmin, groups: user.groups }, { isAdmin: user.isAdmin, disabled: user.disabled }) }
      : undefined;
    return { apps, app: a, grants, users, preview };
  };

  app.get('/admin/access', async (c) => {
    const d = await accessData(c.req.query('app'), c.req.query('user') || undefined);
    const ctx = ctxOf(c, c.req.query('done'));
    if (!d) return page(c, <NoAppsPage ctx={ctx} />);
    if (isHx(c) && c.req.header('HX-Target') === 'access-live') return c.html(<AccessContent ctx={ctx} d={d} />);
    return page(c, <AccessPage ctx={ctx} d={d} />);
  });

  const grantForm = async (c: Context, a: AppInfo, grant: Grant | undefined, extra: { values?: { subject?: string; role: Role; hidePayloads: boolean }; error?: string } = {}, status: 200 | 400 = 200) => {
    const [users, groups] = await Promise.all([store.listUsers(), store.knownGroups()]);
    const props = { ctx: ctxOf(c), app: a, grant, users, groups, ...extra };
    if (isHx(c)) return c.html(extra.error ? <GrantForm {...props} modal /> : <GrantDialog {...props} />);
    return page(c, <GrantPage {...props} />, status);
  };

  app.get('/admin/access/grants/new', async (c) => {
    const a = known(c.req.query('app') ?? '');
    if (!a) return deps.notFound(c);
    return grantForm(c, a, undefined);
  });

  const grantAndApp = async (c: Context) => {
    const g = await store.getGrant(c.req.param('id') ?? '');
    const a = g ? known(g.appId) : undefined;
    return g && a ? { g, a } : undefined;
  };

  app.get('/admin/access/grants/:id/edit', async (c) => {
    const ga = await grantAndApp(c);
    if (!ga) return deps.notFound(c);
    return grantForm(c, ga.a, ga.g);
  });

  /** Audit target for a grant: ids plus names, so the log reads well after deletions. */
  const grantTarget = async (g: Pick<Grant, 'appId' | 'subjectType' | 'subject' | 'role' | 'hidePayloads'> & { id?: string }, before?: Grant | null) => {
    const subjectName = g.subjectType === 'user' && g.subject ? ((await store.getUser(g.subject))?.displayName ?? null) : null;
    return {
      grantId: g.id,
      appId: g.appId,
      appName: known(g.appId)?.name ?? g.appId,
      subjectType: g.subjectType,
      subject: g.subject,
      subjectName,
      role: g.role,
      hidePayloads: g.hidePayloads,
      ...(before ? { before: { role: before.role, hidePayloads: before.hidePayloads } } : {}),
    };
  };

  app.post('/admin/access/grants', async (c) => {
    const m = await mutation(c);
    if (m instanceof Response) return m;
    const a = known(m.field('app') ?? '');
    if (!a) return deps.notFound(c);
    const role = parseRole(m.field('role'));
    const hidePayloads = m.field('hidePayloads') === 'on';
    const subjectRaw = m.field('subject');
    const subject = parseSubject(subjectRaw);
    const values = { subject: subjectRaw, role: role ?? 'read', hidePayloads };
    if ('error' in subject) return grantForm(c, a, undefined, { values, error: subject.error }, 400);
    if (!role) return grantForm(c, a, undefined, { values, error: 'Choose a role.' }, 400);
    if (subject.subjectType === 'user' && !(await store.getUser(subject.subject!))) return grantForm(c, a, undefined, { values, error: 'That user no longer exists.' }, 400);
    const { grant, before } = await store.putGrant({ appId: a.id, ...subject, role, hidePayloads }, m.actor);
    authz.invalidate();
    await store.audit(m.actor, before ? 'grant.update' : 'grant.create', await grantTarget(grant, before));
    return done(c, `${before ? 'Updated' : 'Added'}: ${roleLabel(role)}${hidePayloads ? ' (payloads hidden)' : ''} on ${a.name}.`, accessUrl(a.id), 'grant-saved');
  });

  app.post('/admin/access/grants/:id', async (c) => {
    const m = await mutation(c);
    if (m instanceof Response) return m;
    const ga = await grantAndApp(c);
    if (!ga) return deps.notFound(c);
    const role = parseRole(m.field('role'));
    const hidePayloads = m.field('hidePayloads') === 'on';
    if (!role) return grantForm(c, ga.a, ga.g, { values: { role: ga.g.role, hidePayloads }, error: 'Choose a role.' }, 400);
    const grant = await store.updateGrant(ga.g.id, { role, hidePayloads });
    if (!grant) return deps.notFound(c);
    authz.invalidate();
    await store.audit(m.actor, 'grant.update', await grantTarget(grant, ga.g));
    return done(c, `Updated: ${roleLabel(role)}${hidePayloads ? ' (payloads hidden)' : ''} on ${ga.a.name}.`, accessUrl(ga.a.id), 'grant-saved');
  });

  app.get('/admin/access/grants/:id/delete', async (c) => {
    const ga = await grantAndApp(c);
    if (!ga) return deps.notFound(c);
    const users = await store.listUsers();
    const props = { ctx: ctxOf(c), app: ga.a, grant: ga.g, users };
    return isHx(c) ? c.html(<GrantDeleteDialog {...props} />) : page(c, <GrantDeletePage {...props} />);
  });

  app.post('/admin/access/grants/:id/delete', async (c) => {
    const m = await mutation(c);
    if (m instanceof Response) return m;
    const ga = await grantAndApp(c);
    if (!ga) return deps.notFound(c);
    const removed = await store.deleteGrant(ga.g.id);
    if (!removed) return deps.notFound(c);
    authz.invalidate();
    await store.audit(m.actor, 'grant.delete', await grantTarget(removed));
    return done(c, `Removed access to ${ga.a.name}.`, accessUrl(ga.a.id), 'grant-removed');
  });

  // ---------------------------------------------------------------- audit

  app.get('/admin/audit', async (c) => {
    const before = c.req.query('before');
    const q = (c.req.query('q') ?? '').trim().slice(0, 100);
    const batch = await store.listAudit({ limit: q ? 500 : AUDIT_PAGE + 1, before });
    const matched = q ? batch.filter((r) => matchAudit(r, q)) : batch;
    const next = matched.length > AUDIT_PAGE ? matched[AUDIT_PAGE - 1]!.id : undefined;
    const shown = matched.slice(0, AUDIT_PAGE);
    const ctx = ctxOf(c);
    const target = isHx(c) ? c.req.header('HX-Target') : undefined;
    if (target === 'audit-rows') return c.html(<AuditMore ctx={ctx} rows={shown} next={next} q={q} />);
    if (target === 'admin-audit') return c.html(<AuditCard ctx={ctx} rows={shown} next={next} q={q} />);
    return page(c, <AuditPage ctx={ctx} rows={shown} next={next} q={q} />);
  });
}
