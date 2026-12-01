import type { Child } from 'hono/jsx';
import type { AppInfo } from '../../registry.js';
import { asset, isDev } from '../static.js';
import { CopyButton } from './CopyButton.js';
import { Icon, Mark, type IconName } from './Icon.js';
import { LiveIndicator } from './LiveIndicator.js';
import { ToastRegion } from './Toast.js';
import { SegmentedControl } from './SegmentedControl.js';

/**
 * htmx runtime config. `includeIndicatorStyles: false` stops htmx injecting an inline <style>
 * (blocked by our CSP); `allowEval: false` disables every code path that builds functions from
 * strings (trigger filters, hx-on, js: values). History snapshots are off: Back does a fresh load.
 */
export const HTMX_CONFIG = JSON.stringify({
  includeIndicatorStyles: false,
  allowEval: false,
  allowScriptTags: false,
  selfRequestsOnly: true,
  historyCacheSize: 0,
  refreshOnHistoryMiss: true,
  defaultSwapStyle: 'outerHTML',
});

export type NavKey = 'workflows' | 'queues' | 'overview';
/** Sections of /admin (admins only). */
export type AdminNavKey = 'users' | 'access' | 'audit';

/** App-wide facts every page needs. */
export interface ShellContext {
  apps: AppInfo[];
  actionsEnabled: boolean;
  pollIntervalS: number;
  /** This request's theme (pulse_theme cookie); rendered into the first paint, so no flash. */
  theme?: ThemeMode;
  /** The signed-in user (AUTH_MODE=password or proxy); `csrf` is set when there's a Sign out form. */
  user?: { name: string; email?: string; /** "Signed in", "Signed in via proxy", … */ note: string; csrf?: string };
  /** Show the Admin section (the principal is a Pulse admin and there is a Pulse database). */
  admin?: boolean;
  /** The current app is view-only for this principal (authz role read). */
  viewOnly?: boolean;
}

export function Document(props: { title: string; mode?: ThemeMode; children: Child }) {
  const mode = props.mode ?? 'system';
  return (
    <html lang="en" data-theme={mode} data-dev={isDev() ? '' : undefined}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <meta name="color-scheme" content={mode === 'system' ? 'light dark' : mode} />
        <meta name="referrer" content="no-referrer" />
        <meta name="htmx-config" content={HTMX_CONFIG} />
        <title>{`${props.title} · Pulse`}</title>
        <link rel="icon" href={asset('favicon.svg')} type="image/svg+xml" />
        <link rel="preload" href={asset('fonts/geist-latin.woff2')} as="font" type="font/woff2" crossorigin="anonymous" />
        {/* Sync, before the stylesheets paint: sets <html class="js"> so no-JS fallbacks never flash. */}
        <script src={asset('js-flag.js')}></script>
        <link rel="stylesheet" href={asset('pulse.css')} />
        <link rel="stylesheet" href={asset('theme-light.css')} media={LIGHT_SHEET_MEDIA[mode]} id="theme-light" />
        <script src={asset('vendor/htmx.min.js')} defer></script>
        <script src={asset('apply-gate.js')} defer></script>
        <script src={asset('pulse.js')} defer></script>
      </head>
      <body>{props.children}</body>
    </html>
  );
}

const ADMIN_NAV: { key: AdminNavKey; label: string; icon: IconName }[] = [
  { key: 'users', label: 'Users', icon: 'users' },
  { key: 'access', label: 'Access', icon: 'shield' },
  { key: 'audit', label: 'Audit', icon: 'list' },
];

const NAV: { key: NavKey; label: string; icon: IconName; soon: boolean }[] = [
  { key: 'overview', label: 'Overview', icon: 'chart', soon: false },
  { key: 'workflows', label: 'Workflows', icon: 'list', soon: false },
  { key: 'queues', label: 'Queues', icon: 'queue', soon: false },
];

/**
 * Page frame: sidebar (brand, app switcher, views, mode) and the main panel with the top bar
 * (breadcrumb + live indicator when `live` is set).
 */
/** One breadcrumb step after the app. The last step is the current page; `id` steps render in mono with a copy button. */
export interface Crumb {
  label: string;
  href?: string;
  id?: boolean;
}

export function Shell(props: {
  title: string;
  ctx: ShellContext;
  app?: AppInfo;
  nav?: NavKey;
  /** Shorthand for a single current-page crumb. Ignored when `crumbs` is given. */
  section?: string;
  crumbs?: Crumb[];
  live?: boolean;
  /** Per-app action support when the page knows it (detail page). */
  actionsMode?: 'enabled' | 'unavailable';
  /** The current /admin section. */
  adminNav?: AdminNavKey;
  children: Child;
}) {
  const { ctx, app, nav } = props;
  const viewApp = app ?? ctx.apps[0];
  const trail: Crumb[] = props.crumbs ?? (props.section ? [{ label: props.section }] : []);
  return (
    <Document title={props.title} mode={ctx.theme}>
      <a class="skip" href="#main">
        Skip to content
      </a>
      <div class="shell">
        <aside class="sidebar" id="nav-drawer" aria-label="Navigation">
          <a class="brand" href="/">
            <span class="brand-tile">
              <Mark class="brand-mark" />
            </span>
            <span class="brand-text">
              <span class="brand-name">Pulse</span>
              <span class="brand-sub">DBOS workflows</span>
            </span>
          </a>

          {ctx.apps.length > 0 && (
          <nav class="side-section" aria-label="Applications">
            <h2 class="side-label">Apps</h2>
            <ul class="side-list">
              {ctx.apps.map((a) => (
                <li>
                  {/* Switching apps keeps the section (Queues stays Queues); filters and detail pages don't carry over. */}
                  <a class="app-link" href={`/apps/${a.id}/${nav ?? 'overview'}`} aria-current={app?.id === a.id ? 'true' : undefined}>
                    <span class="app-avatar" aria-hidden="true">
                      {a.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span class="app-text">
                      <span class="app-name">{a.name}</span>
                      {a.id !== a.name && <span class="app-id">{a.id}</span>}
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </nav>
          )}

          {viewApp && (
            <nav class="side-section" aria-label="Views">
              <h2 class="side-label">View</h2>
              <ul class="side-list">
                {NAV.map((n) => (
                  <li>
                    <a class="nav-link" href={`/apps/${viewApp.id}/${n.key}`} aria-current={app && nav === n.key ? 'page' : undefined}>
                      <Icon name={n.icon} class="nav-icon" />
                      <span>{n.label}</span>
                      {n.soon && <span class="soon">Soon</span>}
                    </a>
                  </li>
                ))}
              </ul>
            </nav>
          )}

          {ctx.admin && (
            <nav class="side-section" aria-label="Admin">
              <h2 class="side-label">Admin</h2>
              <ul class="side-list">
                {ADMIN_NAV.map((n) => (
                  <li>
                    <a class="nav-link" href={`/admin/${n.key}`} aria-current={props.adminNav === n.key ? 'page' : undefined}>
                      <Icon name={n.icon} class="nav-icon" />
                      <span>{n.label}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </nav>
          )}

          {/* Order (user-approved): app-specific actions card, then the theme preference, then the account at the bottom edge. */}
          <div class="side-foot">
            <AccountCard user={ctx.user} access={accessState(ctx, props.actionsMode)} theme={ctx.theme} />
          </div>
        </aside>
        <div class="drawer-backdrop" data-drawer-close="" hidden></div>

        <main class="main" id="main">
          <div class="topbar">
            {/* Phones/tablets (< 900px): the sidebar becomes a slide-in drawer opened from here. */}
            <button type="button" class="nav-toggle" data-component="drawer" aria-controls="nav-drawer" aria-expanded="false" aria-label="Open navigation">
              <Icon name="list" class="icon" />
            </button>
            <nav class="crumbs" aria-label="Breadcrumb">
              {app && (
                <>
                  <a href={`/apps/${app.id}/overview`}>{app.name}</a>
                  <span class="crumb-sep" aria-hidden="true">
                    /
                  </span>
                </>
              )}
              {trail.map((c, i) => {
                const last = i === trail.length - 1;
                const text = c.id ? (
                  <span class="crumb-id mono" title={c.label}>
                    {c.label}
                  </span>
                ) : (
                  c.label
                );
                return (
                  <>
                    {last ? (
                      <span class="crumb-current" aria-current="page">
                        {text}
                        {c.id && <CopyButton value={c.label} label="Copy workflow ID" />}
                      </span>
                    ) : c.href ? (
                      <a href={c.href}>{text}</a>
                    ) : (
                      <span>{text}</span>
                    )}
                    {!last && (
                      <span class="crumb-sep" aria-hidden="true">
                        /
                      </span>
                    )}
                  </>
                );
              })}
            </nav>
            {props.live && app && <LiveIndicator eventsUrl={`/apps/${app.id}/events`} pollS={ctx.pollIntervalS} />}
          </div>
          <div class="page">{props.children}</div>
          <ToastRegion />
        </main>
      </div>
    </Document>
  );
}

/**
 * Sidebar footer card with the signed-in user (same card style as the mode card). When the auth mode
 * can sign out (`csrf` set), a Sign out button (POST /logout with CSRF). Fixed
 * height, the name truncates: no layout shift.
 */
/** The access line under the account name: what the current context lets you do, as a dot + short label. */
interface AccessState {
  tone: 'actions' | 'ro' | 'unavailable';
  label: string;
  detail: string;
}
function accessState(ctx: ShellContext, actionsMode: string | undefined): AccessState | null {
  if (ctx.apps.length === 0 && !ctx.admin) return null;
  if (ctx.actionsEnabled && ctx.viewOnly) return { tone: 'ro', label: 'Read-only access', detail: 'You can see this app but not cancel, resume or fork.' };
  if (ctx.actionsEnabled && actionsMode === 'unavailable') return { tone: 'unavailable', label: 'Actions unavailable', detail: 'This app runs an older DBOS version.' };
  if (ctx.actionsEnabled) return { tone: 'actions', label: 'Actions enabled', detail: 'Cancel, resume and fork are available.' };
  return { tone: 'ro', label: 'Read-only', detail: 'Pulse is only reading the system database.' };
}

/**
 * One card at the bottom of the sidebar (user-approved): avatar, name (or "Local access" without login), the
 * access line, and a ⋯ menu holding the theme switch and Sign out. A <details> popover like the dropdowns:
 * outside click / Esc close it (pulse.js), and it works as a plain disclosure without JS.
 */
function AccountCard(props: { user: ShellContext['user']; access: AccessState | null; theme?: ThemeMode }) {
  const u = props.user;
  const name = u?.name ?? 'Local access';
  const a = props.access;
  return (
    <div class="acct">
      <span class="app-avatar" aria-hidden="true">
        {u ? u.name.slice(0, 1).toUpperCase() : <Icon name="monitor" class="icon" />}
      </span>
      <span class="acct-text">
        <span class="acct-name" title={u?.email ? `${u.name} (${u.email})` : undefined}>
          {name}
        </span>
        {a ? (
          <span class={`acct-access is-${a.tone}`} title={a.detail}>
            {a.label}
          </span>
        ) : (
          <span class="acct-access">{u?.note ?? 'No login configured'}</span>
        )}
      </span>
      <details class="acct-menu" data-component="acct-menu">
        <summary class="acct-more" aria-label="Account and theme">
          <Icon name="more-vertical" class="icon acct-more-icon" />
        </summary>
        <div class="menu acct-pop">
          {u && (
            <div class="acct-pop-who">
              <span class="acct-pop-name">{u.name}</span>
              {u.email && <span class="acct-pop-note">{u.email}</span>}
              <span class="acct-pop-note">{u.note}</span>
            </div>
          )}
          <div class="acct-pop-row">
            <span class="acct-pop-label">Theme</span>
            <ThemeToggle mode={props.theme} />
          </div>
          {u?.csrf && (
            <form method="post" action="/logout" class="acct-pop-out">
              <input type="hidden" name="csrf" value={u.csrf} />
              <button type="submit" class="acct-pop-item">
                <Icon name="logout" class="icon" />
                Sign out
              </button>
            </form>
          )}
        </div>
      </details>
    </div>
  );
}

export type ThemeMode = 'system' | 'light' | 'dark';

/** System / Light / Dark switch (pulse.js data-component="theme" applies and persists it). */
export function ThemeToggle(props: { mode?: ThemeMode }) {
  return (
    <div class="theme-toggle" data-component="theme">
      <SegmentedControl
        name="theme"
        legend="Theme"
        value={props.mode ?? 'system'}
        class="segmented-sm"
        options={[
          { value: 'system', label: 'System theme', icon: 'monitor' },
          { value: 'light', label: 'Light theme', icon: 'sun' },
          { value: 'dark', label: 'Dark theme', icon: 'moon' },
        ]}
      />
    </div>
  );
}

/** The light sheet follows the OS for "system", and is forced on or off otherwise (pulse.js mirrors this). */
const LIGHT_SHEET_MEDIA: Record<ThemeMode, string> = { system: '(prefers-color-scheme: light)', light: 'all', dark: 'not all' };
