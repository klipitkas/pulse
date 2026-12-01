import { Hono, type Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import type { Config } from './config.js';
import type { AppInfo, AppRegistry } from './registry.js';
import type { SysDbReader, WorkflowFilter } from './sysdb/types.js';
import { mountAuth, shellUser, type AuthEnv } from './web/auth.js';
import type { PulseStore } from './store/db.js';
import { LiveHubs } from './web/live.js';
import { actionUrl, listSearch, parseListQuery, toFilter, workflowUrl, type ListQuery } from './web/query.js';
import { securityHeaders } from './web/security.js';
import { mountStatic } from './web/static.js';
import { ErrorPanel, type ShellContext, type ThemeMode } from './web/components/index.js';
import { getCookie } from 'hono/cookie';
import { describeError, summarizeError } from './web/errors.js';
import { GalleryPage } from './web/views/gallery.js';
import { MessagePage, WorkflowNotFoundPage } from './web/views/pages.js';
import { QueuesLive, QueuesPage } from './web/views/queues.js';
import { OverviewLive, OverviewPage } from './web/views/overview.js';
import { overviewViewModel, queuesFingerprintInput, queuesViewModel, type OverviewViewModel } from './web/viewmodels/index.js';
import { overviewInputFromStats, queuesInputFromStats } from './web/viewmodels/from-reader.js';
import { ActionDialog, ActionDone, ActionForm, ActionPage, isRiskyResume } from './web/views/actions.js';
import { WorkflowHeaderOob, WorkflowLive, WorkflowPage, type WorkflowData } from './web/views/workflow.js';
import { fingerprint, unchanged } from './web/fingerprint.js';
import { ACTION_KINDS, UnknownAppError, WorkflowNotFoundError, type ActionKind, type ActionParams, type ActionService } from './actions/index.js';
import { csrfToken, verifyCsrf } from './web/csrf.js';
import { SharedReads, sharedReader } from './web/shared-reads.js';
import { keptParts, loadDetailData, loadDetailVersion } from './web/detail-data.js';
import { mountPayloadRoutes } from './web/payload-routes.js';
import { compression } from './web/compression.js';
import { createAuthz, type AppAccess, type Authz, type AuthzStore } from './authz/index.js';
import { enforceAuthz, READ_ONLY_REASON } from './authz/middleware.js';
import { payloadsHidden, redactDetail, redactingReader } from './authz/hide.js';
import { pgAuthzStore } from './authz/pg-store.js';
import { mountAdmin } from './web/admin-routes.js';
import { NoAccessPage } from './web/views/no-access.js';
import {
  CountsCard,
  MoreRows,
  PAGE_SIZE,
  Results,
  ResultsError,
  TableCard,
  countsFingerprint,
  tableFingerprint,
  WorkflowsPage,
  type FilterOptions,
  type ListData,
} from './web/views/workflows.js';

export interface AppDeps {
  config: Pick<Config, 'auth' | 'actionsEnabled' | 'pollIntervalS'> & Partial<Pick<Config, 'admins'>>;
  registry: AppRegistry;
  /** Clock, injectable for tests. */
  now?: () => number;
  /** Timeout for /readyz capability checks. */
  readyTimeoutMs?: number;
  /** Change hubs for SSE; the server passes its own so it can close streams on shutdown. */
  hubs?: LiveHubs;
  /** SSE heartbeat comment interval. */
  heartbeatMs?: number;
  /** Serve the component gallery at /_components (dev + fake data only). */
  gallery?: boolean;
  /** Workflow actions (cancel/resume/fork). */
  actions?: ActionService;
  /** Pulse's own database (PULSE_DATABASE_URL): users, groups, sessions; absent without it. */
  store?: PulseStore;
  /** Grants and the admin UI's data; defaults to Pulse's database (store.sql). Tests pass an in-memory one. */
  authzStore?: AuthzStore;
  /** Authorization; defaults to createAuthz(authzStore). Without either, everyone is admin (no Pulse DB). */
  authz?: Authz;
  /** Tests: who the request is for authorization (default: the auth middleware's principal). */
  principalOf?: (c: Context) => unknown;
}

type Node = { toString(): string | Promise<string> };

async function htmlDoc(c: Context, node: Node, status: 200 | 400 | 403 | 404 | 500 = 200) {
  return c.html(`<!doctype html>${await node.toString()}`, status);
}

/** An htmx request (history restores are full-page loads, not fragments). */
const isHx = (c: Context): boolean => c.req.header('HX-Request') === 'true' && c.req.header('HX-History-Restore-Request') !== 'true';

/**
 * A live region's refresh: when `target` asked, 204 while the page's copy (HX-Pulse-FP) is current,
 * otherwise the rendered fragment. Undefined when this isn't that region's request.
 */
function liveFragment(c: Context, target: string, fp: string, render: () => Node, share?: (key: string, load: () => Promise<string>) => Promise<string>): Response | Promise<Response> | undefined {
  if (!isHx(c) || c.req.header('HX-Target') !== target) return undefined;
  if (unchanged(c, fp)) return c.body(null, 204);
  // Viewers refreshing to the same fingerprint share one render (times in it tick client-side).
  if (share) return share(`html:${target}:${fp}`, async () => String(await render().toString())).then((html) => c.html(html));
  return c.html(render() as Parameters<Context['html']>[0]);
}

/** The pulse_theme cookie's choice; anything else is "system". */
function themeOf(c: Context): ThemeMode {
  const t = getCookie(c, 'pulse_theme');
  return t === 'light' || t === 'dark' ? t : 'system';
}

export { describeError };

async function loadList(reader: SysDbReader, filter: WorkflowFilter, cursor: string | undefined): Promise<ListData> {
  // Counts ignore the status filter, so the strip always shows every status and works as a toggle.
  const { status: _status, ...countFilter } = filter;
  const [counts, page] = await Promise.all([reader.statusCounts(countFilter), reader.listWorkflows(filter, cursor, PAGE_SIZE)]);
  return { counts, rows: page.rows, next: page.next };
}

/** Filter choices; `complete` is false when a lookup failed (then it isn't cached). */
async function loadOptions(reader: SysDbReader): Promise<{ options: FilterOptions; complete: boolean }> {
  let complete = true;
  const get = (f: 'name' | 'queue' | 'appVersion' | 'executor') =>
    reader.distinctValues(f).catch(() => {
      complete = false;
      return [] as string[];
    });
  const [name, queue, appVersion, executor] = await Promise.all([get('name'), get('queue'), get('appVersion'), get('executor')]);
  return { options: { name, queue, appVersion, executor }, complete };
}

/** How long filter choices are reused; new names/queues show up within this. */
const OPTIONS_TTL_MS = 60_000;

export function createApp(deps: AppDeps) {
  const { registry, config } = deps;
  const now = deps.now ?? Date.now;
  const shellBase: ShellContext = { apps: registry.list(), actionsEnabled: config.actionsEnabled, pollIntervalS: config.pollIntervalS };
  // Navigation lists only the apps this principal can see (set by enforceAuthz on every request).
  const shellOf = (c: Context): ShellContext => {
    const visible = new Set((c.get('visibleApps') as string[] | undefined) ?? []);
    return { ...shellBase, apps: shellBase.apps.filter((a) => visible.has(a.id)), admin: c.get('isAdmin') === true, viewOnly: (c.get('access') as AppAccess | undefined)?.role === 'read', theme: themeOf(c), user: shellUser(c) };
  };
  const authzStore = deps.authzStore ?? (deps.store?.sql ? pgAuthzStore(deps.store.sql) : null);
  const authz = deps.authz ?? createAuthz(authzStore, () => registry.list().map((a) => a.id));
  const app = new Hono<AuthEnv>();
  const hubs = deps.hubs ?? new LiveHubs((id) => registry.reader(id) as SysDbReader);
  // Live-refresh reads are shared across viewers per app, view and change token (P1-3).
  const shared = new SharedReads();
  // An action through Pulse also counts as a change, so the refresh right after it never reuses a read
  // from before it (the change token only moves on the hub's next check).
  const actionGen = new Map<string, number>();
  const tokenOf = (a: AppInfo) => () => {
    const t = hubs.get(a.id).token;
    return t === undefined ? undefined : `${t}#${actionGen.get(a.id) ?? 0}`;
  };
  const shareFor = (a: AppInfo) => (key: string, load: () => Promise<string>) => shared.get(`${a.id}\u0000${key}`, tokenOf(a)(), load);
  const sharedReaders = new Map<string, SysDbReader>();
  const readerOf = (a: AppInfo): SysDbReader => {
    let r = sharedReaders.get(a.id);
    if (!r) sharedReaders.set(a.id, (r = sharedReader(registry.reader(a.id) as SysDbReader, a.id, shared, tokenOf(a))));
    return r;
  };

  // One entry per configured app, so bounded by the registry.
  const optionsCache = new Map<string, { at: number; options: Promise<FilterOptions> }>();
  const optionsOf = (a: AppInfo): Promise<FilterOptions> => {
    const hit = optionsCache.get(a.id);
    if (hit && now() - hit.at < OPTIONS_TTL_MS) return hit.options;
    const entry = { at: now(), options: loadOptions(readerOf(a)).then((r) => {
      if (!r.complete && optionsCache.get(a.id) === entry) optionsCache.delete(a.id);
      return r.options;
    }) };
    optionsCache.set(a.id, entry);
    return entry.options;
  };

  // The adapter reuses overview stats for 30 s (same object), so the view-model and its fingerprint are too.
  const overviewMemo = new WeakMap<object, { vm: OverviewViewModel; fp: string }>();
  const overviewOf = (stats: Awaited<ReturnType<SysDbReader['overview']>>) => {
    let m = overviewMemo.get(stats);
    if (!m) {
      const vm = overviewViewModel(overviewInputFromStats(stats));
      m = { vm, fp: fingerprint(vm) };
      overviewMemo.set(stats, m);
    }
    return m;
  };
  const heartbeatMs = deps.heartbeatMs ?? 25_000;

  app.use(securityHeaders());
  // gzip for pages and fragments (never for the SSE stream); static assets come precompressed.
  app.use(compression());

  // Probes and static assets sit before auth: they expose nothing about the apps.
  app.get('/healthz', (c) => c.text('ok'));
  app.get('/readyz', async (c) => {
    const timeout = deps.readyTimeoutMs ?? 2_000;
    const probe = async <T,>(fn: () => Promise<T>): Promise<T> => {
      let timer: NodeJS.Timeout | undefined;
      try {
        return await Promise.race([
          fn(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error('timeout')), timeout);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    const [storeLine, appResults] = await Promise.all([
      deps.store
        ? probe(() => deps.store!.ping())
            .then(() => 'pulse: ok')
            .catch((err) => `pulse: ${err instanceof Error && err.message === 'timeout' ? 'timeout' : 'error'}`)
        : Promise.resolve(undefined),
      Promise.all(
        registry.list().map(async (a) => {
          try {
            const caps = await probe(() => readerOf(a).capabilities());
            return caps.supported && !caps.isSharded ? `${a.id}: ok` : `${a.id}: unsupported schema`;
          } catch (err) {
            return `${a.id}: ${err instanceof Error && err.message === 'timeout' ? 'timeout' : 'error'}`;
          }
        }),
      ),
    ]);
    const storeOk = !storeLine || storeLine.endsWith(': ok');
    // Partial app degradation shouldn't take the whole instance out of rotation; fail only if Pulse's own DB is down or every app is unhealthy.
    const appsOk = appResults.length === 0 || appResults.some((r) => r.endsWith(': ok'));
    const ok = storeOk && appsOk;
    const lines = [...(storeLine ? [storeLine] : []), ...appResults];
    return c.text(`${ok ? 'ready' : 'not ready'}\n${lines.join('\n')}\n`, ok ? 200 : 503);
  });
  mountStatic(app);

  // /login + /logout (password mode), then the auth middleware for everything below (docs/AUTH.md).
  mountAuth(app, config.auth, { theme: themeOf, now, store: deps.store, admins: config.admins });

  // Authorization (docs/AUTH.md "Permissions"): visible apps, per-app access (404 without), operator
  // for actions (403), and the payload flag for the rest of the request (src/authz).
  enforceAuthz(app, {
    authz,
    principalOf: deps.principalOf,
    known: (id) => registry.info(id) !== undefined,
    notFound: (c) => notFound(c),
    forbidden: (c, text) => (isHx(c) ? c.text(text, 403) : htmlDoc(c, <MessagePage shell={shellOf(c)} app={registry.info(c.req.path.split('/')[2] ?? '')} status={403} title="Read-only access" text={`${text}. Ask an admin for operator access to cancel, resume or fork workflows.`} backTo="workflows" />, 403)),
  });
  if (authzStore) mountAdmin(app, { authz, store: authzStore, apps: () => registry.list(), shellOf, notFound: (c) => notFound(c), now });

  app.get('/', (c) => {
    if (shellBase.apps.length === 0) return c.text('No apps configured', 500);
    const first = shellOf(c).apps[0];
    if (first) return c.redirect(`/apps/${first.id}/overview`);
    const p = c.get('principal') as { name?: string; email?: string; groups?: readonly string[] } | undefined;
    return htmlDoc(c, <NoAccessPage shell={shellOf(c)} name={p?.name ?? 'anonymous'} email={p?.email} groups={p?.groups ?? []} />);
  });

  if (deps.gallery) {
    app.get('/_components', (c) => htmlDoc(c, <GalleryPage shell={shellOf(c)} now={now()} />));
  }

  const appOr404 = (c: Context): AppInfo | undefined => registry.info(c.req.param('appId') ?? '');
  const notFound = (c: Context, appInfo?: AppInfo) =>
    htmlDoc(
      c,
      <MessagePage
        shell={shellOf(c)}
        app={appInfo}
        status={404}
        title="Not found"
        text="There is no page at this address. Check the app name in the link."
        backTo={/\/workflows(\/|$)/.test(c.req.path) ? 'workflows' : 'overview'}
      />,
      404,
    );

  app.get('/apps/:appId', (c) => {
    const a = appOr404(c);
    return a ? c.redirect(`/apps/${a.id}/overview`) : notFound(c);
  });

  app.get('/apps/:appId/workflows', async (c) => {
    const a = appOr404(c);
    if (!a) return notFound(c);
    const reader = readerOf(a);
    const hx = isHx(c);

    const parsed = parseListQuery(c.req.queries());
    if (!parsed.success) {
      const detail = parsed.error.issues.map((i) => `${i.path.join('.') || 'query'}: ${i.message}`).join('; ');
      if (hx) return c.html(<p class="notice-text">Invalid filter: {detail}</p>, 400);
      return htmlDoc(c, <MessagePage shell={shellOf(c)} app={a} status={400} title="Invalid filter" text={detail} />, 400);
    }
    const q: ListQuery = parsed.data;
    const t = now();
    const filter = toFilter(q, t);
    const ctx = { app: a, q, now: t, pollS: config.pollIntervalS };

    if (hx) {
      // HX-Target says which region asked: the counts strip, the table's first page (live poll),
      // the load-more row, or (default) the whole results region after a filter change.
      const target = c.req.header('HX-Target');
      try {
        if (target === 'counts') {
          const { status: _s, ...countFilter } = filter;
          const counts = await reader.statusCounts(countFilter);
          const fp = countsFingerprint({ q, counts });
          return liveFragment(c, target, fp, () => <CountsCard {...ctx} counts={counts} fp={fp} />, shareFor(a))!;
        }
        if (target === 'table') {
          const first = { ...ctx, q: { ...q, cursor: undefined } };
          const page = await reader.listWorkflows(filter, undefined, PAGE_SIZE);
          const tableData = { counts: {}, rows: page.rows, next: page.next };
          const fp = tableFingerprint({ ...first, data: tableData });
          return liveFragment(c, target, fp, () => <TableCard {...first} data={tableData} fp={fp} />, shareFor(a))!;
        }
        if (q.cursor) {
          const page = await reader.listWorkflows(filter, q.cursor, PAGE_SIZE);
          return c.html(<MoreRows {...ctx} data={{ counts: {}, rows: page.rows, next: page.next }} />);
        }
        // A form submit serialises every field (name=&queue=…); push the canonical URL instead.
        c.header('HX-Push-Url', `/apps/${a.id}/workflows${listSearch(q)}`);
        return c.html(<Results {...ctx} data={await loadList(reader, filter, q.cursor)} />);
      } catch (err) {
        // Whatever region failed, show the error in place of the whole results region.
        c.header('HX-Retarget', '#results');
        c.header('HX-Reswap', 'outerHTML');
        return c.html(<ResultsError {...ctx} error={describeError(err, a.id)} />);
      }
    }

    const [options, data] = await Promise.all([
      optionsOf(a),
      loadList(reader, filter, q.cursor).catch((err: unknown) => describeError(err, a.id)),
    ]);
    return htmlDoc(
      c,
      'rows' in data ? (
        <WorkflowsPage {...ctx} shell={shellOf(c)} options={options} data={data} />
      ) : (
        <WorkflowsPage {...ctx} shell={shellOf(c)} options={options} error={data} />
      ),
    );
  });

  // Server-sent events: `event: change` whenever this app's change token moves. One LiveHub per
  // app does the checking, however many tabs are connected.
  app.get('/apps/:appId/events', (c) => {
    const a = appOr404(c);
    if (!a) return c.text('Not found', 404);
    const hub = hubs.get(a.id);
    if (hub.size >= hub.maxClients) return c.text('Too many live connections for this app', 503);
    c.header('X-Accel-Buffering', 'no');
    return streamSSE(c, async (stream) => {
      let done!: () => void;
      const finished = new Promise<void>((resolve) => (done = resolve));
      const unsubscribe = hub.subscribe(
        () => void stream.writeSSE({ event: 'change', data: String(now()) }).catch(done),
        done,
      );
      if (!unsubscribe) return;
      stream.onAbort(done);
      let beat: NodeJS.Timeout | undefined;
      try {
        // `retry` tells EventSource how fast to reconnect; the ready event lets the page show "Live".
        await stream.writeSSE({ event: 'ready', data: 'ok', retry: 3000 });
        beat = setInterval(() => void stream.write(': keep-alive\n\n').catch(done), heartbeatMs);
        await finished;
      } finally {
        clearInterval(beat);
        unsubscribe();
      }
    });
  });

  // ---------------------------------------------------------------- workflow detail + actions

  // The detail page reads its light version first (no payloads) and fingerprints that; the full read
  // runs only when the page has to render (src/web/detail-data.ts).
  /**
   * The detail data as this principal may see it: payloads redacted when hidden (the shared read
   * stays intact), action buttons disabled for read-only users. Its fingerprint is tagged with the access, so
   * a page rendered for one access level is never "unchanged" for another.
   */
  const forAccess = (c: Context, d: WorkflowData): WorkflowData => {
    const acc = c.get('access') as AppAccess | undefined;
    let out = acc?.hidePayloads ? redactDetail(d) : d;
    if (acc && acc.role !== 'write') out = { ...out, buttons: out.buttons.map((b) => ({ ...b, allowed: false, reason: `${READ_ONLY_REASON}.`, detail: undefined, why: 'disabled' as const })) };
    return out;
  };
  const accessFp = (c: Context, fp: string): string => {
    const acc = c.get('access') as AppAccess | undefined;
    const tag = acc ? `${acc.role === 'write' ? '' : 'v'}${acc.hidePayloads ? 'h' : ''}` : '';
    return tag ? `${tag}-${fp}` : fp;
  };

  const detailDeps = (a: AppInfo) => ({ app: a, reader: readerOf(a), actions: deps.actions, actionsEnabled: config.actionsEnabled, shared, token: tokenOf(a) });

  // Large payloads: slices, the tree on demand, plain text; step bodies on first open.
  // While payloads are hidden (authz), the payload reads come back redacted.
  mountPayloadRoutes(app, { appOf: appOr404, readerOf: (a) => (payloadsHidden() ? redactingReader(readerOf(a)) : readerOf(a)) });

  app.get('/apps/:appId/workflows/:workflowId', async (c) => {
    const a = appOr404(c);
    const id = c.req.param('workflowId');
    if (!a || id.length > 500) return notFound(c, a);
    const url = workflowUrl(a, id);
    const hx = isHx(c);
    const live = hx && c.req.header('HX-Target') === 'wf-live';
    // ?step=N (the no-JS link of a step row): that step renders open, with its payloads.
    const stepQ = c.req.query('step');
    const openStep = !hx && stepQ && /^\d{1,9}$/.test(stepQ) ? Number(stepQ) : undefined;
    let data: WorkflowData | null;
    let fp = '';
    try {
      const dd = detailDeps(a);
      const v = await loadDetailVersion(dd, id);
      // The live check when nothing moved: no payload read, no render.
      if (v && live && unchanged(c, accessFp(c, v.fp))) return c.body(null, 204);
      data = v && (await loadDetailData(dd, id, v));
      if (v) fp = accessFp(c, v.fp);
      if (data && openStep !== undefined) {
        const step = await dd.reader.getStep(id, openStep);
        if (step) data = { ...data, steps: data.steps.map((s) => (s.functionId === openStep ? step : s)) };
      }
    } catch (err) {
      const error = describeError(err, a.id);
      if (hx) return c.html(<p class="error-text">{error.title}</p>);
      return htmlDoc(c, <MessagePage shell={shellOf(c)} app={a} status={500} title={error.title} text={error.detail} />, 500);
    }
    if (!data) {
      return htmlDoc(c, <WorkflowNotFoundPage shell={shellOf(c)} app={a} id={id} />, 404);
    }
    data = forAccess(c, data);
    const ctx = { app: a, now: now(), data, url };
    // Payload cards the page already shows unchanged aren't sent again (hx-preserve keeps them).
    const keep = live ? keptParts(c.req.header('HX-Pulse-FP'), fp) : undefined;
    const fragment = liveFragment(c, 'wf-live', fp, () => (
      <>
        <WorkflowLive {...ctx} fp={fp} keep={keep} />
        <WorkflowHeaderOob app={a} data={data} />
      </>
    ));
    if (fragment) return fragment;
    const done = c.req.query('done');
    return htmlDoc(c, <WorkflowPage {...ctx} fp={fp} openStep={openStep} shell={shellOf(c)} done={done && /^(cancel|resume|fork)$/.test(done) ? done : undefined} />);
  });

  const actionKind = (k: string): ActionKind | undefined => ((ACTION_KINDS as readonly string[]).includes(k) ? (k as ActionKind) : undefined);

  /** Dialog/form choices from query or form fields (strings) to ActionParams; execute() re-validates. */
  const toParams = (get: (k: string) => string | undefined): ActionParams => {
    const p: ActionParams = {};
    const step = get('startStep');
    if (step !== undefined && step !== '' && /^\d{1,9}$/.test(step)) p.startStep = Number(step);
    const cc = get('cancelChildren');
    if (cc !== undefined) p.cancelChildren = cc === 'on' || cc === 'true';
    const v = get('applicationVersion');
    if (v) p.applicationVersion = v.slice(0, 200);
    return p;
  };

  /** The plan, or undefined when the app or workflow doesn't exist (callers answer 404). */
  const planOr404 = async (a: AppInfo, kind: ActionKind, id: string, params: ActionParams) => {
    try {
      const plan = await deps.actions!.plan(a.id, kind, id, params);
      // The error summary is payload: not shown while payloads are hidden.
      return payloadsHidden() ? { ...plan, errorSummary: undefined } : plan;
    } catch (err) {
      if (err instanceof UnknownAppError || err instanceof WorkflowNotFoundError) return undefined;
      throw err;
    }
  };

  app.get('/apps/:appId/workflows/:workflowId/actions/:kind', async (c) => {
    const a = appOr404(c);
    const kind = actionKind(c.req.param('kind'));
    const id = c.req.param('workflowId');
    if (!a || !kind || !deps.actions || id.length > 500) return notFound(c, a);
    const hx = isHx(c);
    let plan;
    try {
      plan = await planOr404(a, kind, id, toParams((k) => c.req.query(k)));
    } catch (err) {
      const error = describeError(err, a.id);
      return hx ? c.html(<ErrorPanel error={error} />, 500) : htmlDoc(c, <MessagePage shell={shellOf(c)} app={a} status={500} title={error.title} text={error.detail ?? ''} backTo="workflows" />, 500);
    }
    if (!plan) return notFound(c, a);
    const props = { app: a, plan, csrf: csrfToken(c), url: actionUrl(a, id, kind) };
    if (hx && c.req.header('HX-Target') === 'action-form') return c.html(<ActionForm {...props} modal={true} />);
    if (hx) return c.html(<ActionDialog {...props} />);
    return htmlDoc(c, <ActionPage {...props} shell={shellOf(c)} />);
  });

  app.post('/apps/:appId/workflows/:workflowId/actions/:kind', async (c) => {
    const a = appOr404(c);
    const kind = actionKind(c.req.param('kind'));
    const id = c.req.param('workflowId');
    if (!a || !kind || !deps.actions || id.length > 500) return notFound(c, a);
    const form = await c.req.parseBody();
    const field = (k: string) => (typeof form[k] === 'string' ? (form[k] as string) : undefined);
    if (!verifyCsrf(c, field('csrf'))) return c.text('Invalid or missing CSRF token. Reload the page and try again.', 403);
    // enforceAuthz already refused read-only users; checked again where the action runs.
    if ((c.get('access') as AppAccess | undefined)?.role !== 'write') return c.text(READ_ONLY_REASON, 403);
    const params = toParams(field);
    const hx = isHx(c);
    try {
      // Resuming a still-active workflow needs the explicit "it has stopped" confirmation (also without JS).
      if (kind === 'resume' && field('confirmActive') !== 'yes') {
        const plan0 = await planOr404(a, kind, id, params).catch(() => undefined);
        if (plan0 && isRiskyResume(kind, plan0.currentStatus)) {
          const p0 = { app: a, plan: plan0, csrf: csrfToken(c), url: actionUrl(a, id, kind), error: 'Confirm that the executor running this workflow has stopped before resuming it.' };
          if (hx) return c.html(<ActionForm {...p0} modal={true} />);
          return htmlDoc(c, <ActionPage {...p0} shell={shellOf(c)} />, 400);
        }
      }
      const actor = c.get('actor')?.name ?? 'anonymous';
      const result = await deps.actions.execute(a.id, kind, id, params, actor);
      actionGen.set(a.id, (actionGen.get(a.id) ?? 0) + 1);
      const url = actionUrl(a, id, kind);
      if (result.ok) {
        if (!hx) return c.redirect(`${workflowUrl(a, result.newWorkflowId ?? id)}?done=${kind}`, 303);
        // Keep the dialog in place and let pulse.js play its close animation (HX-Trigger), while the
        // toast arrives out of band; the toast triggers a page refresh.
        c.header('HX-Reswap', 'none');
        c.header('HX-Trigger', 'pulse-close-dialog');
        return c.html(<ActionDone app={a} kind={kind} workflowId={id} newWorkflowId={result.newWorkflowId} />);
      }
      const plan = await planOr404(a, kind, id, params);
      if (!plan) return notFound(c, a);
      const props = { app: a, plan, csrf: csrfToken(c), url, error: result.error ?? 'The action failed.' };
      if (hx) return c.html(<ActionForm {...props} modal={true} />);
      return htmlDoc(c, <ActionPage {...props} shell={shellOf(c)} />, 400);
    } catch (err) {
      const error = describeError(err, a.id);
      return hx ? c.html(<ErrorPanel error={error} />, 500) : htmlDoc(c, <MessagePage shell={shellOf(c)} app={a} status={500} title={error.title} text={error.detail ?? ''} backTo="workflows" />, 500);
    }
  });

  app.get('/apps/:appId/queues', async (c) => {
    const a = appOr404(c);
    if (!a) return notFound(c);
    const url = `/apps/${a.id}/queues`;
    try {
      const stats = queuesInputFromStats(await readerOf(a).queues());
      const vm = queuesViewModel(stats, now());
      // The raw stats and health, not the vm: its wait texts move with the clock (they tick in the page).
      const fp = fingerprint(queuesFingerprintInput(stats, vm));
      return liveFragment(c, 'queues-live', fp, () => <QueuesLive app={a} vm={vm} url={url} fp={fp} />) ?? htmlDoc(c, <QueuesPage shell={shellOf(c)} app={a} vm={vm} fp={fp} url={url} />);
    } catch (err) {
      return htmlDoc(c, <QueuesPage shell={shellOf(c)} app={a} error={describeError(err, a.id)} url={url} />);
    }
  });

  app.get('/apps/:appId/overview', async (c) => {
    const a = appOr404(c);
    if (!a) return notFound(c);
    const range = c.req.query('range') === '7d' ? '7d' : '24h';
    const url = `/apps/${a.id}/overview${range === '7d' ? '?range=7d' : ''}`;
    try {
      const { vm, fp } = overviewOf(await readerOf(a).overview(range, { comparePrevious: true }));
      const fragment = liveFragment(c, 'overview-live', fp, () => {
        c.header('HX-Push-Url', url);
        return <OverviewLive app={a} vm={vm} url={url} fp={fp} />;
      });
      return fragment ?? htmlDoc(c, <OverviewPage shell={shellOf(c)} app={a} range={range} vm={vm} fp={fp} url={url} />);
    } catch (err) {
      return htmlDoc(c, <OverviewPage shell={shellOf(c)} app={a} range={range} error={describeError(err, a.id)} url={url} />);
    }
  });

  app.notFound((c) => notFound(c));
  app.onError((err, c) => {
    console.error(`[pulse] unhandled error on ${c.req.method} ${c.req.path}: ${summarizeError(err)}`);
    const accept = c.req.header('Accept') ?? '';
    if (accept.includes('text/plain') && !accept.includes('text/html')) return c.text('Something went wrong. The server log has the details.', 500);
    if (isHx(c)) return c.html(<ErrorPanel error={{ kind: 'failed', title: 'Something went wrong', detail: 'Pulse hit an unexpected error. The server log has the details.' }} />, 500);
    return htmlDoc(c, <MessagePage shell={shellOf(c)} status={500} title="Something went wrong" text="Pulse hit an unexpected error. The server log has the details." />, 500);
  });

  return app;
}
