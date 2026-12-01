// /admin (admins only, docs/AUTH.md "Permissions"): Users, Access (grants per app) and Audit.
// Every change goes through a confirm/edit Dialog (htmx) or, without JS, the same form on a page.
import type { Child } from 'hono/jsx';
import type { AccessExplained } from '../../authz/explain.js';
import type { AdminUser, AuditRow } from '../../authz/store.js';
import type { Grant, Role } from '../../authz/types.js';
import type { AppInfo } from '../../registry.js';
import {
  Badge,
  Button,
  Callout,
  Card,
  DataRows,
  DataTable,
  Dialog,
  EmptyState,
  Icon,
  KeyValueList,
  LoadMore,
  Mono,
  MultiSelect,
  PageHeader,
  RelativeTime,
  SegmentedControl,
  Shell,
  TextField,
  TimeStamp,
  Toast,
  type AdminNavKey,
  type Column,
  type MultiSelectOption,
  type ShellContext,
} from '../components/index.js';

export interface AdminCtx {
  shell: ShellContext;
  now: number;
  csrf: string;
  /** The signed-in admin's user id (self-demotion is blocked). */
  me: string | null;
  /** One-line result after a no-JS change (?done=…). */
  flash?: string;
}

const REFRESH = 'pulse-refresh from:body';
const TITLE: Record<AdminNavKey, string> = { users: 'Users', access: 'Access', audit: 'Audit' };

function AdminShell(props: { ctx: AdminCtx; tab: AdminNavKey; title?: string; crumbs?: { label: string; href?: string }[]; children: Child }) {
  return (
    <Shell
      title={props.title ?? `${TITLE[props.tab]} · Admin`}
      ctx={props.ctx.shell}
      adminNav={props.tab}
      crumbs={[{ label: 'Admin', href: '/admin/users' }, ...(props.crumbs ?? [{ label: TITLE[props.tab] }])]}
    >
      {props.children}
      {props.ctx.flash && <Callout tone="info">{props.ctx.flash}</Callout>}
      <div id="dialog-root"></div>
    </Shell>
  );
}

// ---------------------------------------------------------------- shared bits

export const roleLabel = (r: Role) => (r === 'write' ? 'Write' : 'Read');

export function RoleBadge(props: { role: Role | null; admin?: boolean }) {
  if (props.admin) return <Badge tone="accent" icon="shield">Admin</Badge>;
  if (!props.role) return <span class="muted">No access</span>;
  return <Badge tone={props.role === 'write' ? 'success' : 'grey'}>{roleLabel(props.role)}</Badge>;
}

export function PayloadsBadge(props: { hidden: boolean }) {
  return props.hidden ? (
    <Badge tone="amber" icon="lock">
      Hidden
    </Badge>
  ) : (
    <span class="muted">Visible</span>
  );
}

function Avatar(props: { name: string }) {
  return (
    <span class="app-avatar" aria-hidden="true">
      {props.name.slice(0, 1).toUpperCase()}
    </span>
  );
}

const statusOf = (u: AdminUser) => (u.disabled ? <Badge tone="error" dot>Disabled</Badge> : <Badge tone="success" dot>Active</Badge>);

/** "keycloak · alice", one per identity. */
const providersText = (u: AdminUser) => u.identities.map((i) => (i.username ? `${i.provider} · ${i.username}` : i.provider)).join(', ');

export type SubjectNames = Map<string, string>;

/** A grant's subject in words, with its kind. */
export function SubjectCell(props: { g: Pick<Grant, 'subjectType' | 'subject'>; users: SubjectNames }) {
  const { g } = props;
  if (g.subjectType === 'everyone')
    return (
      <span class="subject">
        <Icon name="users" class="icon subject-icon" />
        <span class="subject-name">Everyone</span>
        <span class="subject-kind">all signed-in users</span>
      </span>
    );
  if (g.subjectType === 'group')
    return (
      <span class="subject" title={g.subject ?? ''}>
        <Icon name="users" class="icon subject-icon" />
        <span class="subject-name mono">{g.subject}</span>
        <span class="subject-kind">group</span>
      </span>
    );
  const name = props.users.get(g.subject ?? '') ?? 'Unknown user';
  return (
    <span class="subject" title={name}>
      <Avatar name={name} />
      <a class="subject-name" href={`/admin/users/${g.subject}`}>
        {name}
      </a>
      <span class="subject-kind">user</span>
    </span>
  );
}

// ---------------------------------------------------------------- Users

function userColumns(ctx: AdminCtx): Column<AdminUser>[] {
  return [
    {
      key: 'user',
      header: 'Name',
      cell: (u) => (
        <span class="user-cell">
          <Avatar name={u.displayName} />
          <a class="row-link" href={`/admin/users/${u.id}`}>
            {u.displayName}
          </a>
          {u.id === ctx.me && <span class="you">you</span>}
        </span>
      ),
    },
    { key: 'email', header: 'Email', title: (u) => u.email ?? undefined, cell: (u) => (u.email ? u.email : <span class="muted">—</span>) },
    { key: 'providers', header: 'Providers', title: providersText, cell: (u) => (u.identities.length ? <Mono>{providersText(u)}</Mono> : <span class="muted">—</span>) },
    { key: 'groups', header: 'Groups', title: (u) => u.groups.join(', '), cell: (u) => (u.groups.length ? <Mono>{u.groups.join(', ')}</Mono> : <span class="muted">—</span>) },
    { key: 'admin', header: 'Admin', cell: (u) => (u.isAdmin ? <Badge tone="accent" icon="shield">Admin</Badge> : '') },
    { key: 'seen', header: 'Last seen', align: 'right', cell: (u) => (u.lastSeenAt ? <RelativeTime ms={u.lastSeenAt} now={ctx.now} /> : <span class="muted">never</span>) },
    { key: 'status', header: 'Status', cell: statusOf },
  ];
}

/** The users table card; refreshes itself after a change (pulse-refresh). */
export function UsersCard(props: { ctx: AdminCtx; users: AdminUser[]; total: number; q: string; url: string }) {
  return (
    <Card
      id="admin-users"
      title="Users"
      class="table-card"
      actions={<span class="card-meta num">{props.q ? `${props.users.length} of ${props.total}` : props.total}</span>}
      attrs={{ 'hx-get': props.url, 'hx-trigger': REFRESH, 'hx-swap': 'outerHTML' }}
    >
      <DataTable
        columns={userColumns(props.ctx)}
        rows={props.users}
        label="Users"
        class="admin-users-table"
        empty={
          <EmptyState
            inset
            mark={false}
            title={props.q ? 'No users match' : 'No users yet'}
            text={props.q ? 'Try a name, an email, a username or a group.' : 'People show up here after their first sign-in.'}
          />
        }
      />
    </Card>
  );
}

export function UsersPage(props: { ctx: AdminCtx; users: AdminUser[]; total: number; q: string }) {
  const url = `/admin/users${props.q ? `?q=${encodeURIComponent(props.q)}` : ''}`;
  return (
    <AdminShell ctx={props.ctx} tab="users">
      <PageHeader title="Users" sub="Everyone who has signed in to Pulse. Open a user to change their admin flag, disable them or see their access." />
      <form
        class="admin-search"
        method="get"
        action="/admin/users"
        hx-get="/admin/users"
        hx-target="#admin-users"
        hx-swap="outerHTML"
        hx-push-url="true"
        hx-trigger="submit, change"
        hx-sync="this:replace"
        role="search"
      >
        <TextField name="q" label="Search" type="search" value={props.q} placeholder="Name, email, username or group" />
      </form>
      <UsersCard ctx={props.ctx} users={props.users} total={props.total} q={props.q} url={url} />
    </AdminShell>
  );
}

/** Case-insensitive match on name, email, provider usernames and groups. */
export function matchUser(u: AdminUser, q: string): boolean {
  const t = q.trim().toLowerCase();
  if (!t) return true;
  return [u.displayName, u.email ?? '', ...u.identities.flatMap((i) => [i.provider, i.username ?? '']), ...u.groups].some((s) => s.toLowerCase().includes(t));
}

// ---------------------------------------------------------------- User detail

export type UserOp = 'make-admin' | 'remove-admin' | 'disable' | 'enable' | 'revoke';
export const USER_OPS: readonly UserOp[] = ['make-admin', 'remove-admin', 'disable', 'enable', 'revoke'];

export const USER_OP_TEXT: Record<UserOp, { button: string; title: (n: string) => string; text: (n: string) => string; confirm: string; danger?: boolean }> = {
  'make-admin': {
    button: 'Make admin',
    title: (n) => `Make ${n} an admin?`,
    text: (n) => `${n} will be able to manage users and access, and gets write access with payloads on every app.`,
    confirm: 'Make admin',
  },
  'remove-admin': {
    button: 'Remove admin',
    title: (n) => `Remove admin from ${n}?`,
    text: (n) => `${n} keeps only the access their grants give them. A PULSE_ADMINS match makes them admin again at their next sign-in.`,
    confirm: 'Remove admin',
    danger: true,
  },
  disable: {
    button: 'Disable',
    title: (n) => `Disable ${n}?`,
    text: (n) => `${n} is signed out everywhere at once and can't sign in again until enabled. Their grants are kept.`,
    confirm: 'Disable user',
    danger: true,
  },
  enable: { button: 'Enable', title: (n) => `Enable ${n}?`, text: (n) => `${n} can sign in again and gets the access their grants give them.`, confirm: 'Enable user' },
  revoke: {
    button: 'Revoke sessions',
    title: (n) => `Revoke ${n}'s sessions?`,
    text: (n) => `${n} is signed out on every device and has to sign in again.`,
    confirm: 'Revoke sessions',
    danger: true,
  },
};

/** Why an op isn't offered for this user (self-demotion, own account), or undefined. */
export function userOpBlocked(op: UserOp, u: AdminUser, me: string | null): string | undefined {
  if (u.id !== me) return undefined;
  if (op === 'remove-admin') return "You can't remove your own admin flag. Ask another admin.";
  if (op === 'disable') return "You can't disable your own account.";
  return undefined;
}

function UserActions(props: { ctx: AdminCtx; u: AdminUser }) {
  const { u } = props;
  const ops: UserOp[] = [u.isAdmin ? 'remove-admin' : 'make-admin', u.disabled ? 'enable' : 'disable', 'revoke'];
  return (
    <div class="action-bar" id="user-actions">
      {ops.map((op) => {
        const blocked = userOpBlocked(op, u, props.ctx.me) ?? (op === 'revoke' && u.sessions === 0 ? 'No active sessions.' : undefined);
        const url = `/admin/users/${u.id}/${op}`;
        return blocked ? (
          <Button variant="quiet" disabled title={blocked}>
            {USER_OP_TEXT[op].button}
          </Button>
        ) : (
          <Button variant="quiet" href={url} attrs={{ 'hx-get': url, 'hx-target': '#dialog-root', 'hx-swap': 'innerHTML', 'hx-push-url': 'false' }}>
            {USER_OP_TEXT[op].button}
          </Button>
        );
      })}
    </div>
  );
}

export interface AppAccessRow {
  app: AppInfo;
  explained: AccessExplained;
}

function accessColumns(users: SubjectNames): Column<AppAccessRow>[] {
  return [
    {
      key: 'app',
      header: 'App',
      cell: (r) => (
        <a class="row-link" href={`/admin/access?app=${encodeURIComponent(r.app.id)}`}>
          {r.app.name}
        </a>
      ),
    },
    { key: 'role', header: 'Access', cell: (r) => <RoleBadge role={r.explained.access?.role ?? null} admin={r.explained.basis === 'admin'} /> },
    { key: 'payloads', header: 'Payloads', cell: (r) => (r.explained.access ? <PayloadsBadge hidden={r.explained.access.hidePayloads} /> : <span class="muted">—</span>) },
    { key: 'via', header: 'Because of', cell: (r) => <Because e={r.explained} users={users} /> },
  ];
}

/** The grants behind an access decision, in words. */
export function Because(props: { e: AccessExplained; users: SubjectNames }) {
  const { e } = props;
  if (e.basis === 'admin') return <span class="muted">Admin: write on every app</span>;
  if (e.basis === 'disabled') return <span class="muted">Disabled: no access</span>;
  if (e.basis === 'none') return <span class="muted">No grant applies</span>;
  return (
    <span class="because">
      {e.because.map((g) => (
        <span class="because-item">
          <SubjectCell g={g} users={props.users} />
          {g.hidePayloads && <Icon name="lock" class="icon because-lock" />}
        </span>
      ))}
    </span>
  );
}

export function UserDetailContent(props: { ctx: AdminCtx; u: AdminUser; access: AppAccessRow[]; users: SubjectNames }) {
  const { u, ctx } = props;
  const url = `/admin/users/${u.id}`;
  return (
    <div id="user-live" class="admin-stack" hx-get={url} hx-trigger={REFRESH} hx-swap="outerHTML" hx-select="#user-live" hx-disinherit="*">
      <PageHeader
        title={u.displayName}
        sub={
          <span class="wf-sub">
            {statusOf(u)}
            {u.isAdmin && (
              <Badge tone="accent" icon="shield">
                Admin
              </Badge>
            )}
            {u.id === ctx.me && <span class="you">you</span>}
          </span>
        }
        actions={<UserActions ctx={ctx} u={u} />}
      />
      <Card id="user-profile" title="Profile">
        <div class="card-body">
          <KeyValueList
            items={[
              { label: 'Email', value: u.email ?? <span class="muted">—</span> },
              { label: 'Status', value: statusOf(u) },
              { label: 'Admin', value: u.isAdmin ? <Badge tone="accent" icon="shield">Admin</Badge> : <span class="muted">No</span> },
              { label: 'Last seen', value: u.lastSeenAt ? <TimeStamp ms={u.lastSeenAt} now={ctx.now} /> : <span class="muted">never</span> },
              { label: 'First seen', value: u.createdAt ? <TimeStamp ms={u.createdAt} now={ctx.now} /> : <span class="muted">—</span> },
              { label: 'Active sessions', value: <span class="num">{u.sessions}</span> },
              {
                label: 'Identities',
                wide: true,
                value: u.identities.length ? (
                  <span class="chip-list">
                    {u.identities.map((i) => (
                      <span class="chip mono">{i.username ? `${i.provider} · ${i.username}` : i.provider}</span>
                    ))}
                  </span>
                ) : (
                  <span class="muted">—</span>
                ),
              },
              {
                label: 'Groups',
                wide: true,
                value: u.groups.length ? (
                  <span class="chip-list">
                    {u.groups.map((g) => (
                      <span class="chip mono">{g}</span>
                    ))}
                  </span>
                ) : (
                  <span class="muted">None (refreshed at each sign-in)</span>
                ),
              },
              { label: 'User ID', value: <Mono muted>{u.id}</Mono>, wide: true },
            ]}
          />
        </div>
      </Card>
      <Card id="user-access" title="Effective access" class="table-card" actions={<span class="card-meta">per app</span>}>
        <DataTable
          columns={accessColumns(props.users)}
          rows={props.access}
          label={`${u.displayName}'s access per app`}
          class="admin-access-table"
          empty={<EmptyState inset mark={false} title="No apps configured" />}
        />
      </Card>
    </div>
  );
}

export function UserPage(props: { ctx: AdminCtx; u: AdminUser; access: AppAccessRow[]; users: SubjectNames }) {
  const { u } = props;
  return (
    <AdminShell ctx={props.ctx} tab="users" title={`${u.displayName} · Users · Admin`} crumbs={[{ label: 'Users', href: '/admin/users' }, { label: u.displayName }]}>
      <UserDetailContent {...props} />
    </AdminShell>
  );
}

/** Confirm form for a user change (in a Dialog, or on a page without JS). */
export function UserOpForm(props: { ctx: AdminCtx; u: AdminUser; op: UserOp; modal: boolean; error?: string }) {
  const t = USER_OP_TEXT[props.op];
  const url = `/admin/users/${props.u.id}/${props.op}`;
  return (
    <form id="admin-form" class="action-form" method="post" action={url} hx-post={url} hx-target="#admin-form" hx-swap="outerHTML">
      <input type="hidden" name="csrf" value={props.ctx.csrf} />
      <p class="admin-confirm-text">{t.text(props.u.displayName)}</p>
      {props.error && (
        <Callout tone="danger" title="Not changed">
          {props.error}
        </Callout>
      )}
      <div class="action-foot">
        {props.modal ? (
          <Button variant="ghost" attrs={{ 'data-close': '' }}>
            Cancel
          </Button>
        ) : (
          <Button variant="ghost" href={`/admin/users/${props.u.id}`}>
            Cancel
          </Button>
        )}
        <Button variant="primary" type="submit" class={t.danger ? 'btn-danger' : undefined} loading>
          {t.confirm}
        </Button>
      </div>
    </form>
  );
}

export function UserOpDialog(props: { ctx: AdminCtx; u: AdminUser; op: UserOp }) {
  return (
    <Dialog id="admin-dialog" title={USER_OP_TEXT[props.op].title(props.u.displayName)}>
      <UserOpForm {...props} modal={true} />
    </Dialog>
  );
}

export function UserOpPage(props: { ctx: AdminCtx; u: AdminUser; op: UserOp; error?: string }) {
  return (
    <AdminShell ctx={props.ctx} tab="users" crumbs={[{ label: 'Users', href: '/admin/users' }, { label: props.u.displayName, href: `/admin/users/${props.u.id}` }, { label: USER_OP_TEXT[props.op].button }]}>
      <PageHeader title={USER_OP_TEXT[props.op].title(props.u.displayName)} />
      <Card title="Confirm" class="action-card">
        <div class="card-body">
          <UserOpForm {...props} modal={false} />
        </div>
      </Card>
    </AdminShell>
  );
}

/** htmx success: the dialog closes (pulse-close-dialog) and the toast refreshes the page's regions. */
export function AdminDone(props: { text: string; tone?: 'ok' | 'error' }) {
  return (
    <div id="toasts" hx-swap-oob="beforeend">
      <Toast tone={props.tone ?? 'ok'}>{props.text}</Toast>
    </div>
  );
}

// ---------------------------------------------------------------- Access

export interface AccessData {
  apps: AppInfo[];
  app: AppInfo;
  grants: Grant[];
  users: AdminUser[];
  /** The user picked for the preview, and their access to `app`. */
  preview?: { user: AdminUser; explained: AccessExplained };
}

export const accessUrl = (appId: string, user?: string) => `/admin/access?app=${encodeURIComponent(appId)}${user ? `&user=${encodeURIComponent(user)}` : ''}`;

function grantColumns(ctx: AdminCtx, d: AccessData, names: SubjectNames): Column<Grant>[] {
  return [
    { key: 'subject', header: 'Subject', cell: (g) => <SubjectCell g={g} users={names} /> },
    { key: 'role', header: 'Role', cell: (g) => <RoleBadge role={g.role} /> },
    { key: 'payloads', header: 'Payloads', cell: (g) => <PayloadsBadge hidden={g.hidePayloads} /> },
    { key: 'added', header: 'Added', align: 'right', cell: (g) => (g.createdAt ? <RelativeTime ms={g.createdAt} now={ctx.now} /> : '') },
    {
      key: 'actions',
      header: 'Actions',
      align: 'right',
      cell: (g) => {
        const edit = `/admin/access/grants/${g.id}/edit`;
        const del = `/admin/access/grants/${g.id}/delete`;
        const hx = (u: string) => ({ 'hx-get': u, 'hx-target': '#dialog-root', 'hx-swap': 'innerHTML', 'hx-push-url': 'false' });
        return (
          <span class="row-actions">
            <Button variant="link" href={edit} attrs={hx(edit)}>
              Edit
            </Button>
            <Button variant="link" href={del} class="link-danger" attrs={hx(del)}>
              Remove
            </Button>
          </span>
        );
      },
    },
  ];
}

export const namesOf = (users: AdminUser[]): SubjectNames => new Map(users.map((u) => [u.id, u.displayName]));

export function AccessContent(props: { ctx: AdminCtx; d: AccessData }) {
  const { d, ctx } = props;
  const names = namesOf(d.users);
  const url = accessUrl(d.app.id, d.preview?.user.id);
  return (
    <div id="access-live" class="admin-stack" hx-get={url} hx-trigger={REFRESH} hx-swap="outerHTML" hx-select="#access-live" hx-disinherit="*">
      <Card id="access-grants" title={`Grants for ${d.app.name}`} class="table-card" actions={<span class="card-meta num">{d.grants.length}</span>}>
        <DataTable
          columns={grantColumns(ctx, d, names)}
          rows={d.grants}
          label={`Grants for ${d.app.name}`}
          class="admin-grants-table"
          empty={<EmptyState inset mark={false} title="Nobody has access yet" text={`Only admins can see ${d.app.name}. Add a grant to let a user, a group or everyone in.`} />}
        />
      </Card>
      <Card id="access-preview" title="Effective access" actions={<span class="card-meta">{d.preview ? d.preview.user.displayName : 'preview'}</span>}>
        <div class="card-body">
          {d.preview ? (
            <KeyValueList
              items={[
                { label: 'User', value: <a href={`/admin/users/${d.preview.user.id}`}>{d.preview.user.displayName}</a> },
                { label: 'Access', value: <RoleBadge role={d.preview.explained.access?.role ?? null} admin={d.preview.explained.basis === 'admin'} /> },
                { label: 'Payloads', value: d.preview.explained.access ? <PayloadsBadge hidden={d.preview.explained.access.hidePayloads} /> : <span class="muted">—</span> },
                { label: 'Because of', value: <Because e={d.preview.explained} users={names} />, wide: true },
              ]}
            />
          ) : (
            <EmptyState inset compact mark={false} title="Pick a user to preview" text={`Shows what they get on ${d.app.name} and which grants decide it.`} />
          )}
        </div>
      </Card>
    </div>
  );
}

export function AccessPage(props: { ctx: AdminCtx; d: AccessData }) {
  const { d } = props;
  const add = `/admin/access/grants/new?app=${encodeURIComponent(d.app.id)}`;
  return (
    <AdminShell ctx={props.ctx} tab="access">
      <PageHeader
        title="Access"
        sub="Who can see each app and what they can do. No grant means no access: the app is hidden."
        actions={
          <Button variant="primary" href={add} attrs={{ 'hx-get': add, 'hx-target': '#dialog-root', 'hx-swap': 'innerHTML', 'hx-push-url': 'false' }}>
            Add grant
          </Button>
        }
      />
      <form class="admin-search admin-filters" method="get" action="/admin/access" hx-get="/admin/access" hx-target="#access-live" hx-select="#access-live" hx-swap="outerHTML" hx-push-url="true" hx-trigger="change" role="search">
        <MultiSelect mode="single" name="app" label="App" noun="apps" options={d.apps.map((a) => ({ value: a.id, label: a.name, tag: a.id !== a.name ? a.id : undefined }))} selected={[d.app.id]} />
        <MultiSelect
          mode="single"
          wide
          name="user"
          label="Preview"
          noun="users"
          options={d.users.map((u) => ({ value: u.id, label: u.displayName, tag: u.email ?? undefined }))}
          selected={d.preview ? [d.preview.user.id] : []}
        />
        <noscript>
          <Button variant="primary" type="submit">
            Show
          </Button>
        </noscript>
      </form>
      <AccessContent ctx={props.ctx} d={d} />
    </AdminShell>
  );
}

/** Subject choices for a new grant: Everyone, users and groups seen at login. */
export function subjectOptions(users: AdminUser[], groups: string[]): MultiSelectOption[] {
  return [
    { value: 'everyone', label: 'Everyone', tag: 'all signed-in users' },
    ...users.map((u) => ({ value: `user:${u.id}`, label: u.displayName, tag: u.email ?? 'user' })),
    ...groups.map((g) => ({ value: `group:${g}`, label: g, tag: 'group' })),
  ];
}

export interface GrantFormProps {
  ctx: AdminCtx;
  app: AppInfo;
  /** Editing an existing grant (subject fixed). */
  grant?: Grant;
  users: AdminUser[];
  groups: string[];
  values?: { subject?: string; role: Role; hidePayloads: boolean };
  error?: string;
  modal: boolean;
}

export function GrantForm(props: GrantFormProps) {
  const g = props.grant;
  const v = props.values ?? { subject: undefined, role: g?.role ?? 'read', hidePayloads: g?.hidePayloads ?? false };
  const url = g ? `/admin/access/grants/${g.id}` : '/admin/access/grants';
  const back = accessUrl(props.app.id);
  return (
    <form id="admin-form" class="action-form" method="post" action={url} hx-post={url} hx-target="#admin-form" hx-swap="outerHTML">
      <input type="hidden" name="csrf" value={props.ctx.csrf} />
      <input type="hidden" name="app" value={props.app.id} />
      <div class="form-field">
        <span class="form-label">Who</span>
        {g ? (
          <span class="subject-fixed">
            <SubjectCell g={g} users={namesOf(props.users)} />
          </span>
        ) : (
          <>
            <MultiSelect mode="single" block name="subject" label="Subject" noun="users and groups" options={subjectOptions(props.users, props.groups)} selected={v.subject ? [v.subject] : []} />
            <span class="form-hint">A user, a group (as seen at sign-in), or everyone who can sign in.</span>
          </>
        )}
      </div>
      <div class="form-field">
        <span class="form-label">Role</span>
        <SegmentedControl
          name="role"
          legend="Role"
          value={v.role}
          options={[
            { value: 'read', label: 'Read' },
            { value: 'write', label: 'Write' },
          ]}
        />
        <span class="form-hint">Read: see the app. Write: also cancel, resume and fork workflows.</span>
      </div>
      <label class="check-row">
        <input type="checkbox" name="hidePayloads" value="on" checked={v.hidePayloads} />
        <span>
          Hide payloads <span class="muted">(inputs, outputs, errors, step outputs, events and messages)</span>
        </span>
      </label>
      {props.error && (
        <Callout tone="danger" title="Not saved">
          {props.error}
        </Callout>
      )}
      <div class="action-foot">
        {props.modal ? (
          <Button variant="ghost" attrs={{ 'data-close': '' }}>
            Cancel
          </Button>
        ) : (
          <Button variant="ghost" href={back}>
            Cancel
          </Button>
        )}
        <Button variant="primary" type="submit" loading>
          {g ? 'Save' : 'Add grant'}
        </Button>
      </div>
    </form>
  );
}

const grantTitle = (p: { grant?: Grant; app: AppInfo }) => (p.grant ? `Edit access to ${p.app.name}` : `Give access to ${p.app.name}`);

export function GrantDialog(props: Omit<GrantFormProps, 'modal'>) {
  return (
    <Dialog id="admin-dialog" title={grantTitle(props)}>
      <GrantForm {...props} modal={true} />
    </Dialog>
  );
}

export function GrantPage(props: Omit<GrantFormProps, 'modal'>) {
  return (
    <AdminShell ctx={props.ctx} tab="access" crumbs={[{ label: 'Access', href: accessUrl(props.app.id) }, { label: props.grant ? 'Edit grant' : 'Add grant' }]}>
      <PageHeader title={grantTitle(props)} />
      <Card title={props.grant ? 'Grant' : 'New grant'} class="action-card">
        <div class="card-body">
          <GrantForm {...props} modal={false} />
        </div>
      </Card>
    </AdminShell>
  );
}

export function GrantDeleteForm(props: { ctx: AdminCtx; app: AppInfo; grant: Grant; users: AdminUser[]; modal: boolean }) {
  const url = `/admin/access/grants/${props.grant.id}/delete`;
  return (
    <form id="admin-form" class="action-form" method="post" action={url} hx-post={url} hx-target="#admin-form" hx-swap="outerHTML">
      <input type="hidden" name="csrf" value={props.ctx.csrf} />
      <div class="action-subject">
        <SubjectCell g={props.grant} users={namesOf(props.users)} />
        <RoleBadge role={props.grant.role} />
      </div>
      <p class="admin-confirm-text">They lose this grant's access to {props.app.name} at once (other grants and admin access still apply).</p>
      <div class="action-foot">
        {props.modal ? (
          <Button variant="ghost" attrs={{ 'data-close': '' }}>
            Cancel
          </Button>
        ) : (
          <Button variant="ghost" href={accessUrl(props.app.id)}>
            Cancel
          </Button>
        )}
        <Button variant="primary" type="submit" class="btn-danger" loading>
          Remove grant
        </Button>
      </div>
    </form>
  );
}

export function GrantDeleteDialog(props: { ctx: AdminCtx; app: AppInfo; grant: Grant; users: AdminUser[] }) {
  return (
    <Dialog id="admin-dialog" title={`Remove access to ${props.app.name}?`}>
      <GrantDeleteForm {...props} modal={true} />
    </Dialog>
  );
}

export function GrantDeletePage(props: { ctx: AdminCtx; app: AppInfo; grant: Grant; users: AdminUser[] }) {
  return (
    <AdminShell ctx={props.ctx} tab="access" crumbs={[{ label: 'Access', href: accessUrl(props.app.id) }, { label: 'Remove grant' }]}>
      <PageHeader title={`Remove access to ${props.app.name}?`} />
      <Card title="Confirm" class="action-card">
        <div class="card-body">
          <GrantDeleteForm {...props} modal={false} />
        </div>
      </Card>
    </AdminShell>
  );
}

export function NoAppsPage(props: { ctx: AdminCtx }) {
  return (
    <AdminShell ctx={props.ctx} tab="access">
      <PageHeader title="Access" />
      <EmptyState title="No apps configured" text="Add apps with PULSE_APPS or PULSE_CONFIG; then grant access to them here." />
    </AdminShell>
  );
}

// ---------------------------------------------------------------- Audit

const AUDIT_LABEL: Record<string, string> = {
  'user.make_admin': 'Made admin',
  'user.remove_admin': 'Removed admin',
  'user.disable': 'Disabled user',
  'user.enable': 'Enabled user',
  'user.revoke_sessions': 'Revoked sessions',
  'grant.create': 'Added grant',
  'grant.update': 'Changed grant',
  'grant.delete': 'Removed grant',
};

const str = (v: unknown) => (typeof v === 'string' ? v : undefined);

/** The audit row's target in words (from the stored JSON, so it survives deleted users and grants). */
export function auditTarget(r: AuditRow): string {
  const t = r.target;
  if (r.action.startsWith('user.')) return str(t.name) ?? str(t.userId) ?? '';
  if (r.action.startsWith('grant.')) {
    const who = t.subjectType === 'everyone' ? 'Everyone' : (str(t.subjectName) ?? str(t.subject) ?? '?');
    const role = str(t.role);
    const hide = t.hidePayloads === true ? ', payloads hidden' : '';
    const app = str(t.appName) ?? str(t.appId) ?? '?';
    return r.action === 'grant.delete' ? `${who} on ${app}` : `${who} → ${role ? roleLabel(role as Role) : '?'}${hide} on ${app}`;
  }
  return JSON.stringify(t).slice(0, 200);
}

function auditColumns(ctx: AdminCtx): Column<AuditRow>[] {
  return [
    { key: 'at', header: 'When', cell: (r) => <TimeStamp ms={r.at} now={ctx.now} /> },
    { key: 'actor', header: 'Who', title: (r) => r.actorName ?? r.actor ?? 'system', cell: (r) => (r.actorName ? r.actorName : <span class="muted">{r.actor ? 'deleted user' : 'system'}</span>) },
    { key: 'action', header: 'What', cell: (r) => AUDIT_LABEL[r.action] ?? r.action },
    { key: 'target', header: 'Target', title: auditTarget, cell: auditTarget },
  ];
}

export const AUDIT_PAGE = 50;

/** Case-insensitive match on admin actor, action label/code, and target description. */
export function matchAudit(r: AuditRow, q: string): boolean {
  const t = q.trim().toLowerCase();
  if (!t) return true;
  return [r.actorName ?? '', r.actor ?? '', AUDIT_LABEL[r.action] ?? '', r.action, auditTarget(r)].some((s) => s.toLowerCase().includes(t));
}

export function auditUrl(q?: string, before?: string): string {
  const p = new URLSearchParams();
  if (q) p.set('q', q);
  if (before) p.set('before', before);
  const s = p.toString();
  return s ? `/admin/audit?${s}` : '/admin/audit';
}

export function AuditCard(props: { ctx: AdminCtx; rows: AuditRow[]; next?: string; q?: string }) {
  const q = props.q ?? '';
  return (
    <Card id="admin-audit" title="Admin changes" class="table-card" attrs={{ 'hx-get': auditUrl(q), 'hx-trigger': REFRESH, 'hx-swap': 'outerHTML' }}>
      <DataTable
        columns={auditColumns(props.ctx)}
        rows={props.rows}
        label="Admin changes"
        class="admin-audit-table"
        bodyId="audit-rows"
        footer={<LoadMore bodyId="audit-rows" nextUrl={props.next ? auditUrl(q, props.next) : undefined} />}
        empty={
          <EmptyState
            inset
            mark={false}
            title={q ? 'No changes match' : 'No changes yet'}
            text={q ? 'Try an admin name, action or target.' : 'Admin flags, disabled users, revoked sessions and grant changes are recorded here.'}
          />
        }
      />
    </Card>
  );
}

export function AuditPage(props: { ctx: AdminCtx; rows: AuditRow[]; next?: string; q?: string }) {
  const q = props.q ?? '';
  return (
    <AdminShell ctx={props.ctx} tab="audit">
      <PageHeader title="Audit" sub="Every change to users and access, newest first. Workflow actions are in each app's actions log." />
      <form
        class="admin-search"
        method="get"
        action="/admin/audit"
        hx-get="/admin/audit"
        hx-target="#admin-audit"
        hx-swap="outerHTML"
        hx-push-url="true"
        hx-trigger="input changed delay:200ms, search, submit"
        hx-sync="this:replace"
        role="search"
      >
        <TextField name="q" label="Search" type="search" value={q} placeholder="Admin, action or target" />
      </form>
      <AuditCard {...props} q={q} />
    </AdminShell>
  );
}

/** "Load more": rows appended to the table, and a new footer out of band. */
export function AuditMore(props: { ctx: AdminCtx; rows: AuditRow[]; next?: string; q?: string }) {
  return (
    <>
      <DataRows columns={auditColumns(props.ctx)} rows={props.rows} />
      <LoadMore bodyId="audit-rows" nextUrl={props.next ? auditUrl(props.q, props.next) : undefined} oob />
    </>
  );
}
