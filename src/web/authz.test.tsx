// Authorization end to end through createApp: enforcement per route type, navigation, payload
// hiding (grep tests: no payload byte in any response), and the admin UI's routes.
import { describe, expect, it } from 'vitest';
import { createActionService } from '../actions/index.js';
import { createApp } from '../app.js';
import { MemoryAuthzStore } from '../authz/memory-store.js';
import type { AuthzPrincipal } from '../authz/types.js';
import type { Config } from '../config.js';
import { AppRegistry } from '../registry.js';
import type { EventRow, MessageRow, RawPayload, StepRow, WorkflowDetail, WorkflowRow, WorkflowVersion } from '../sysdb/types.js';
import { workflowVersionOf } from '../sysdb/version.js';
import { fakeClientFactory, memoryAuditStore } from './fake-actions.js';
import { FakeReader } from './fake-reader.js';

const NOW = Date.UTC(2026, 11, 1, 12);
const MARK = 'SECRETMARKER7f3a';
const ID = 'wf-secret-0001';
const pj = (v: unknown): RawPayload => ({ text: JSON.stringify(v), serialization: 'portable_json' });

/** The fake data, plus one failed workflow whose every payload carries MARK. */
class MarkerReader extends FakeReader {
  row: WorkflowRow = { id: ID, status: 'ERROR', name: 'chargeCard', createdAt: NOW - 60_000, startedAt: NOW - 60_000, completedAt: NOW - 30_000, recoveryAttempts: 1, queue: 'payments' };
  wf: WorkflowDetail = {
    ...this.row,
    inputs: pj([{ card: `${MARK}-input`, amount: 42 }]),
    output: pj({ receipt: `${MARK}-output` }),
    error: pj({ name: 'CardDeclinedError', message: `${MARK}-error declined`, stack: `CardDeclinedError: ${MARK}-error declined\n    at charge (/app/src/pay.ts:10:5)` }),
  };
  steps: StepRow[] = [
    { functionId: 0, name: 'lookupCustomer', output: pj({ email: `${MARK}-step-output@example.com` }), error: { text: null, serialization: null }, startedAt: NOW - 59_000, completedAt: NOW - 58_000 },
    { functionId: 1, name: 'DBOS.sleep', output: pj(NOW + 3_600_000), error: { text: null, serialization: null }, startedAt: NOW - 58_000, completedAt: NOW - 57_000 },
    { functionId: 2, name: 'charge', output: { text: null, serialization: null }, error: pj({ name: 'Error', message: `${MARK}-step-error` }), startedAt: NOW - 57_000, completedAt: NOW - 30_000 },
  ];
  events: EventRow[] = [{ key: 'progress', value: pj({ note: `${MARK}-event` }), history: [{ functionId: 0, value: pj({ note: `${MARK}-event-history` }) }] }];
  messages: MessageRow[] = [{ topic: 'approval', message: pj({ by: `${MARK}-message` }), createdAt: NOW - 50_000, consumed: true }];

  override async listWorkflows(...a: Parameters<FakeReader['listWorkflows']>) {
    const page = await super.listWorkflows(...a);
    return a[1] ? page : { ...page, rows: [this.row, ...page.rows] };
  }
  override async getWorkflow(id: string) {
    return id === ID ? this.wf : super.getWorkflow(id);
  }
  override async listSteps(id: string) {
    return id === ID ? this.steps : super.listSteps(id);
  }
  override async getStep(id: string, n: number) {
    return id === ID ? (this.steps.find((s) => s.functionId === n) ?? null) : super.getStep(id, n);
  }
  override async listEvents(id: string) {
    return id === ID ? this.events : super.listEvents(id);
  }
  override async listMessages(id: string) {
    return id === ID ? this.messages : super.listMessages(id);
  }
  override async listChildren(id: string) {
    return id === ID ? [] : super.listChildren(id);
  }
  override async workflowVersion(id: string): Promise<WorkflowVersion | null> {
    return id === ID ? workflowVersionOf(this.wf, this.steps, [], this.events, this.messages) : super.workflowVersion(id);
  }
}

const APPS = [
  { id: 'storefront', name: 'storefront', databaseUrl: 'fake://s', schema: 'dbos' },
  { id: 'billing', name: 'billing', databaseUrl: 'fake://b', schema: 'dbos' },
  { id: 'ledger', name: 'ledger', databaseUrl: 'fake://l', schema: 'dbos' },
];

const USERS: Record<string, AuthzPrincipal & { name: string }> = {
  alice: { userId: 'u-alice', isAdmin: true, groups: ['kc:ops'], name: 'alice' },
  ops: { userId: 'u-olly', isAdmin: false, groups: ['kc:ops'], name: 'olly' },
  bob: { userId: 'u-bob', isAdmin: false, groups: ['kc:viewers'], name: 'bob' },
  hops: { userId: 'u-hana', isAdmin: false, groups: ['kc:hidden-ops'], name: 'hana' },
  carol: { userId: 'u-carol', isAdmin: false, groups: [], name: 'carol' },
};

function setup() {
  const reader = new MarkerReader({ now: NOW });
  const registry = new AppRegistry(APPS, () => reader);
  const config = { auth: { mode: 'none' }, actionsEnabled: true, pollIntervalS: 5, queryTimeoutMs: 1000, apps: APPS } as unknown as Config;
  const actions = createActionService(config, { readerFor: () => reader, clientFactory: fakeClientFactory(() => reader), auditFactory: memoryAuditStore });
  const user = (k: string, p: AuthzPrincipal & { name: string }) => ({ id: p.userId!, displayName: p.name, email: `${k}@example.com`, isAdmin: p.isAdmin, disabled: false, createdAt: NOW - 86_400_000, lastSeenAt: NOW - 60_000, groups: [...p.groups], identities: [{ provider: 'kc', username: k }], sessions: 1 });
  const store = new MemoryAuthzStore(
    {
      users: Object.entries(USERS).map(([k, p]) => user(k, p)),
      grants: [
        { appId: 'storefront', subjectType: 'group', subject: 'kc:ops', role: 'write', hidePayloads: false },
        { appId: 'storefront', subjectType: 'group', subject: 'kc:viewers', role: 'read', hidePayloads: true },
        { appId: 'billing', subjectType: 'group', subject: 'kc:viewers', role: 'read', hidePayloads: true },
        { appId: 'storefront', subjectType: 'group', subject: 'kc:hidden-ops', role: 'write', hidePayloads: true },
      ],
    },
    () => NOW,
  );
  const app = createApp({
    config,
    registry,
    actions,
    now: () => NOW,
    authzStore: store,
    principalOf: (c) => USERS[c.req.header('X-Test-User') ?? ''] ?? { userId: null, isAdmin: false, groups: [] },
  });
  const get = (who: string, url: string, headers: Record<string, string> = {}) => app.request(url, { headers: { 'X-Test-User': who, ...headers } });
  return { app, store, reader, get };
}

const hx = (target?: string) => ({ 'HX-Request': 'true', ...(target ? { 'HX-Target': target } : {}) });

async function csrf(get: ReturnType<typeof setup>['get'], who: string, url: string) {
  const res = await get(who, url, hx('dialog-root'));
  const cookie = (res.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  const token = /name="csrf" value="([^"]+)"/.exec(await res.text())?.[1] ?? '';
  return { cookie, token };
}

async function post(s: ReturnType<typeof setup>, who: string, url: string, form: Record<string, string>, tok: { cookie: string; token: string }, extra: Record<string, string> = {}) {
  return s.app.request(url, {
    method: 'POST',
    headers: { 'X-Test-User': who, 'Content-Type': 'application/x-www-form-urlencoded', Cookie: tok.cookie, ...extra },
    body: new URLSearchParams({ csrf: tok.token, ...form }).toString(),
  });
}

// ---------------------------------------------------------------- enforcement

describe('enforcement per route type', () => {
  const routes = [
    ['page', '/apps/billing/overview', {}],
    ['app root', '/apps/billing', {}],
    ['list page', '/apps/billing/workflows', {}],
    ['fragment', '/apps/billing/workflows', hx('table')],
    ['detail', `/apps/billing/workflows/${ID}`, {}],
    ['live fragment', `/apps/billing/workflows/${ID}`, hx('wf-live')],
    ['SSE', '/apps/billing/events', { Accept: 'text/event-stream' }],
    ['action GET', `/apps/billing/workflows/${ID}/actions/resume`, hx('dialog-root')],
    ['lazy step body', `/apps/billing/workflows/${ID}/steps/0`, hx()],
    ['payload route', `/apps/billing/workflows/${ID}/payload?of=inputs&view=text`, {}],
    ['queues', '/apps/billing/queues', {}],
  ] as const;

  it.each(routes)('no access → 404 like an unknown app: %s', async (_k, url, headers) => {
    const s = setup();
    const res = await s.get('ops', url, headers); // ops has storefront only
    expect(res.status).toBe(404);
    const unknown = await s.get('ops', url.replace('/billing', '/no-such-app'), headers);
    expect(unknown.status).toBe(404);
    const body = await res.text();
    expect(body).not.toContain(MARK);
    expect(body).not.toContain('billing'); // the app's name doesn't leak (nav lists only visible apps)
  });

  it('no access → 404 for the action POST too', async () => {
    const s = setup();
    const tok = await csrf(s.get, 'ops', `/apps/storefront/workflows/${ID}/actions/resume`);
    const res = await post(s, 'ops', `/apps/billing/workflows/${ID}/actions/resume`, {}, tok);
    expect(res.status).toBe(404);
  });

  it('read-only users get pages but 403 on actions (GET and POST), with the buttons disabled and a reason', async () => {
    const s = setup();
    expect((await s.get('bob', '/apps/storefront/overview')).status).toBe(200);
    const detail = await (await s.get('bob', `/apps/storefront/workflows/${ID}`)).text();
    expect(detail).toMatch(/<button[^>]*disabled[^>]*title="You have read-only access to this app\."[^>]*data-action="resume"/);
    expect(detail).toContain('You have read-only access to this app.'); // the note under the header
    expect(detail).toContain('Read-only access'); // the sidebar access line
    expect(detail).not.toMatch(/hx-get="[^"]*\/actions\//);
    expect((await s.get('bob', `/apps/storefront/workflows/${ID}/actions/resume`, hx('dialog-root'))).status).toBe(403);
    expect((await s.get('bob', `/apps/storefront/workflows/${ID}/actions/resume`)).status).toBe(403);
    const tok = await csrf(s.get, 'ops', `/apps/storefront/workflows/${ID}/actions/resume`);
    const res = await post(s, 'bob', `/apps/storefront/workflows/${ID}/actions/fork`, { startStep: '0' }, tok);
    expect(res.status).toBe(403);
    expect(await res.text()).toContain('read-only');
  });

  it('write users can open and run actions', async () => {
    const s = setup();
    const wf = (await s.reader.listWorkflows({ status: ['SUCCESS'] }, undefined, 5)).rows.find((r) => r.id !== ID)!;
    const url = `/apps/storefront/workflows/${wf.id}/actions/fork`;
    expect((await s.get('ops', url, hx('dialog-root'))).status).toBe(200);
    const tok = await csrf(s.get, 'ops', url);
    const done = await post(s, 'ops', url, { startStep: '0' }, tok, hx());
    expect(done.status).toBe(200);
    expect(done.headers.get('HX-Trigger')).toBe('pulse-close-dialog');
  });

  it('the live fingerprint differs per access level', async () => {
    const s = setup();
    const fpOf = async (who: string) => /id="wf-live"[^>]*data-fp="([^"]+)"/.exec(await (await s.get(who, `/apps/storefront/workflows/${ID}`)).text())?.[1];
    const [op, viewer, hidden] = await Promise.all([fpOf('ops'), fpOf('bob'), fpOf('hops')]);
    expect(new Set([op, viewer, hidden]).size).toBe(3);
    // a page's own fingerprint is "unchanged" for the same access
    const live = await s.get('bob', `/apps/storefront/workflows/${ID}`, { ...hx('wf-live'), 'HX-Pulse-FP': viewer! });
    expect(live.status).toBe(204);
  });
});

describe('navigation', () => {
  it('lists only visible apps and lands on the first', async () => {
    const s = setup();
    const page = await (await s.get('ops', '/apps/storefront/overview')).text();
    expect(page).toContain('href="/apps/storefront/overview"');
    expect(page).not.toContain('/apps/billing/');
    expect(page).not.toContain('href="/admin/users"'); // not an admin
    const root = await s.get('bob', '/');
    expect(root.status).toBe(302);
    expect(root.headers.get('Location')).toBe('/apps/storefront/overview');
    const nf = await (await s.get('ops', '/nope')).text();
    expect(nf).not.toContain('billing');
  });

  it('"No access yet" for a principal with no app', async () => {
    const s = setup();
    const res = await s.get('carol', '/');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('No access yet');
    expect(html).toContain('Ask an admin to give you access');
    expect(html).not.toMatch(/href="\/apps\//);
  });

  it('admins see every app and the Admin section', async () => {
    const s = setup();
    const page = await (await s.get('alice', '/apps/ledger/overview')).text();
    for (const a of ['storefront', 'billing', 'ledger']) expect(page).toContain(`href="/apps/${a}/overview"`);
    expect(page).toContain('href="/admin/users"');
    expect(page).toContain('aria-label="Admin"');
  });
});

// ---------------------------------------------------------------- payload hiding

describe('payload hiding: no payload bytes leave the server', () => {
  const routes: [string, string, Record<string, string>][] = [
    ['detail page', `/apps/storefront/workflows/${ID}`, {}],
    ['detail page, no-JS step', `/apps/storefront/workflows/${ID}?step=0`, {}],
    ['live fragment', `/apps/storefront/workflows/${ID}`, hx('wf-live')],
    ['lazy step body (output)', `/apps/storefront/workflows/${ID}/steps/0`, hx()],
    ['lazy step body (error)', `/apps/storefront/workflows/${ID}/steps/2`, hx()],
    ['payload text (inputs)', `/apps/storefront/workflows/${ID}/payload?of=inputs&view=text`, {}],
    ['payload tree (output)', `/apps/storefront/workflows/${ID}/payload?of=output&view=tree&sk=wf-output`, hx()],
    ['payload text (error)', `/apps/storefront/workflows/${ID}/payload?of=error`, {}],
    ['payload (step)', `/apps/storefront/workflows/${ID}/payload?of=step&n=0&part=output&view=text`, {}],
    ['payload (event)', `/apps/storefront/workflows/${ID}/payload?of=event&key=progress&view=text`, {}],
    ['payload (event history)', `/apps/storefront/workflows/${ID}/payload?of=event&key=progress&h=0&view=text`, {}],
    ['payload (message)', `/apps/storefront/workflows/${ID}/payload?of=message&n=0&view=text`, {}],
    ['list page', '/apps/storefront/workflows', {}],
    ['list fragment', '/apps/storefront/workflows', hx('table')],
  ];

  it.each(routes)('hidden (read): %s', async (_k, url, headers) => {
    const s = setup();
    const body = await (await s.get('bob', url, headers)).text();
    expect(body).not.toContain(MARK);
  });

  it.each(routes)('hidden (write with hidden payloads): %s', async (_k, url, headers) => {
    const s = setup();
    const body = await (await s.get('hops', url, headers)).text();
    expect(body).not.toContain(MARK);
  });

  it('the action dialog has no error summary while hidden, and shows it otherwise', async () => {
    const s = setup();
    const hidden = await (await s.get('hops', `/apps/storefront/workflows/${ID}/actions/resume`, hx('dialog-root'))).text();
    expect(hidden).toContain('id="action-form"');
    expect(hidden).not.toContain(MARK);
    expect(hidden).not.toContain('action-err');
    const shown = await (await s.get('ops', `/apps/storefront/workflows/${ID}/actions/resume`, hx('dialog-root'))).text();
    expect(shown).toContain(`${MARK}-error`);
  });

  it('visible (write): the same routes do carry the payloads', async () => {
    const s = setup();
    const detail = await (await s.get('ops', `/apps/storefront/workflows/${ID}`)).text();
    for (const part of ['input', 'output', 'error', 'step-error', 'event', 'event-history', 'message']) expect(detail).toContain(`${MARK}-${part}`);
    expect(await (await s.get('ops', `/apps/storefront/workflows/${ID}/steps/0`, hx())).text()).toContain(`${MARK}-step-output`);
    expect(await (await s.get('ops', `/apps/storefront/workflows/${ID}/payload?of=inputs&view=text`)).text()).toContain(`${MARK}-input`);
  });

  it('renders the placeholder in place of every payload, keeps failure status, drops copy and lazy links', async () => {
    const s = setup();
    const html = await (await s.get('bob', `/apps/storefront/workflows/${ID}`)).text();
    const placeholders = html.match(/Hidden by your permissions<\/span>/g) ?? [];
    // workflow error, inputs, output, failed step error, event value + history, message
    expect(placeholders.length).toBeGreaterThanOrEqual(7);
    expect(html).toContain('class="payload payload-hidden');
    expect(html).toContain('Failed in'); // where it failed still shows
    expect(html).not.toContain('CardDeclinedError'); // but not the headline
    expect(html).toMatch(/class="step is-failed"/);
    expect(html).not.toMatch(/data-component="json-tools"/);
    expect(html).not.toMatch(/payload\?of=/); // no tree/text/copy routes
    expect(html).not.toContain('Sleeps until'); // a sleep's wake-up time is its output
    const step = await (await s.get('bob', `/apps/storefront/workflows/${ID}/steps/0`, hx())).text();
    expect(step).toContain('Hidden by your permissions');
    expect((await s.get('bob', `/apps/storefront/workflows/${ID}/payload?of=inputs&view=text`)).status).toBe(403);
  });
});

// ---------------------------------------------------------------- admin

describe('admin routes', () => {
  const adminUrls = ['/admin', '/admin/users', '/admin/users/u-bob', '/admin/users/u-bob/disable', '/admin/access', '/admin/access/grants/new?app=storefront', '/admin/audit'];

  it.each(adminUrls)('non-admins get 404: %s', async (url) => {
    const s = setup();
    const res = await s.get('ops', url);
    expect(res.status).toBe(404);
    expect(await res.text()).not.toContain('Users');
  });

  it('is not there without a Pulse database', async () => {
    const reader = new MarkerReader({ now: NOW });
    const config = { auth: { mode: 'none' }, actionsEnabled: false, pollIntervalS: 5, apps: APPS } as unknown as Config;
    const app = createApp({ config, registry: new AppRegistry(APPS, () => reader), now: () => NOW });
    expect((await app.request('/admin/users')).status).toBe(404);
    // and everyone sees every app, payloads included
    const page = await (await app.request(`/apps/billing/workflows/${ID}`)).text();
    expect(page).toContain(`${MARK}-input`);
    expect(page).not.toContain('href="/admin/users"');
  });

  it('lists and searches users, shows a user with effective access per app', async () => {
    const s = setup();
    const list = await (await s.get('alice', '/admin/users')).text();
    for (const n of ['alice', 'olly', 'bob', 'carol']) expect(list).toContain(`>${n}</a>`);
    expect(list).toContain('kc · bob');
    expect(list).not.toMatch(/\sstyle=/);
    const found = await (await s.get('alice', '/admin/users?q=viewers', hx('admin-users'))).text();
    expect(found).toContain('>bob</a>');
    expect(found).not.toContain('>carol</a>');
    expect(found).not.toContain('<html');
    const bob = await (await s.get('alice', '/admin/users/u-bob')).text();
    expect(bob).toContain('Effective access');
    expect(bob).toMatch(/storefront[\s\S]*Read[\s\S]*Hidden/);
    expect(bob).toMatch(/ledger<\/a><\/td><td[^>]*><span class="muted">No access/);
  });

  it('blocks self-demotion and self-disable', async () => {
    const s = setup();
    const self = await (await s.get('alice', '/admin/users/u-alice')).text();
    expect(self).toMatch(/<button[^>]*disabled[^>]*title="You can&#39;t remove your own admin flag/);
    const tok = await csrf(s.get, 'alice', '/admin/users/u-bob/make-admin');
    const res = await post(s, 'alice', '/admin/users/u-alice/remove-admin', {}, tok, hx());
    expect(await res.text()).toContain("remove your own admin flag");
    expect((await s.store.getUser('u-alice'))!.isAdmin).toBe(true);
    await post(s, 'alice', '/admin/users/u-alice/disable', {}, tok, hx());
    expect((await s.store.getUser('u-alice'))!.disabled).toBe(false);
    expect(s.store.auditRows).toHaveLength(0);
  });

  it('user changes: CSRF, fresh admin check, audit row, cache invalidation, toast', async () => {
    const s = setup();
    const tok = await csrf(s.get, 'alice', '/admin/users/u-bob/disable');
    expect((await post(s, 'alice', '/admin/users/u-bob/disable', {}, { ...tok, token: 'nope' }, hx())).status).toBe(403);
    // bob can see storefront before
    expect((await s.get('bob', '/apps/storefront/overview')).status).toBe(200);
    const res = await post(s, 'alice', '/admin/users/u-bob/disable', {}, tok, hx());
    expect(res.status).toBe(200);
    expect(res.headers.get('HX-Trigger')).toBe('pulse-close-dialog');
    expect(await res.text()).toContain('data-component="toast"');
    expect(s.store.auditRows[0]).toMatchObject({ actor: 'u-alice', action: 'user.disable', target: { userId: 'u-bob', name: 'bob' } });
    // at once, not after the cache TTL
    expect((await s.get('bob', '/apps/storefront/overview')).status).toBe(404);
    // no JS: a redirect with a flash
    const nojs = await post(s, 'alice', '/admin/users/u-bob/enable', {}, tok);
    expect(nojs.status).toBe(303);
    expect(nojs.headers.get('Location')).toBe('/admin/users/u-bob?done=enable');
    // an admin demoted meanwhile can't change anything (checked against the store, not the cache)
    await s.store.setAdmin('u-alice', false);
    expect((await post(s, 'alice', '/admin/users/u-bob/make-admin', {}, tok, hx())).status).toBe(404);
  });

  it('grants: add, edit, remove; each audited and effective at once', async () => {
    const s = setup();
    const tok = await csrf(s.get, 'alice', '/admin/access/grants/new?app=ledger');
    expect((await s.get('carol', '/apps/ledger/overview')).status).toBe(404);
    const add = await post(s, 'alice', '/admin/access/grants', { app: 'ledger', subject: 'user:u-carol', role: 'read', hidePayloads: 'on' }, tok, hx());
    expect(add.status).toBe(200);
    expect(await add.text()).toContain('Added: Read (payloads hidden) on ledger.');
    expect((await s.get('carol', '/apps/ledger/overview')).status).toBe(200);
    const page = await (await s.get('carol', `/apps/ledger/workflows/${ID}`)).text();
    expect(page).not.toContain(MARK);
    const g = s.store.grants.find((x) => x.appId === 'ledger')!;
    expect(s.store.auditRows[0]).toMatchObject({ action: 'grant.create', target: { appId: 'ledger', subjectType: 'user', subject: 'u-carol', subjectName: 'carol', role: 'read', hidePayloads: true } });

    const access = await (await s.get('alice', '/admin/access?app=ledger&user=u-carol')).text();
    expect(access).toContain('Grants for ledger');
    expect(access).toContain(`/admin/access/grants/${g.id}/edit`);
    expect(access).toMatch(/id="access-preview"[\s\S]*Read[\s\S]*Hidden/);

    await post(s, 'alice', `/admin/access/grants/${g.id}`, { role: 'write' }, tok, hx());
    expect(s.store.auditRows[0]).toMatchObject({ action: 'grant.update', target: { role: 'write', hidePayloads: false, before: { role: 'read', hidePayloads: true } } });
    expect(await (await s.get('carol', `/apps/ledger/workflows/${ID}`)).text()).toContain(MARK);

    await post(s, 'alice', `/admin/access/grants/${g.id}/delete`, {}, tok, hx());
    expect(s.store.auditRows[0]).toMatchObject({ action: 'grant.delete' });
    expect((await s.get('carol', '/apps/ledger/overview')).status).toBe(404);

    const audit = await (await s.get('alice', '/admin/audit')).text();
    expect(audit).toContain('Removed grant');
    expect(audit).toContain('carol on ledger');
    expect(audit).toContain('Added grant');
  });

  it('rejects bad grant input with the form, not a change', async () => {
    const s = setup();
    const tok = await csrf(s.get, 'alice', '/admin/access/grants/new?app=ledger');
    const res = await post(s, 'alice', '/admin/access/grants', { app: 'ledger', subject: '', role: 'read' }, tok, hx());
    expect(await res.text()).toContain('Choose who gets access.');
    const bad = await post(s, 'alice', '/admin/access/grants', { app: 'ledger', subject: 'everyone', role: 'owner' }, tok, hx());
    expect(await bad.text()).toContain('Choose a role.');
    expect((await post(s, 'alice', '/admin/access/grants', { app: 'nope', subject: 'everyone', role: 'read' }, tok, hx())).status).toBe(404);
    expect(s.store.grants.filter((g) => g.appId === 'ledger')).toHaveLength(0);
    expect(s.store.auditRows).toHaveLength(0);
  });

  it('cannot remove or disable the last active admin even under concurrent requests', async () => {
    const s = setup();
    // Promote bob so alice and bob are both active admins.
    await s.store.setAdmin('u-bob', true);
    const tokAlice = await csrf(s.get, 'alice', '/admin/users/u-bob/remove-admin');
    const tokBob = await csrf(s.get, 'bob', '/admin/users/u-alice/remove-admin');
    // Both concurrently try to demote each other.
    const [rAlice, rBob] = await Promise.all([
      post(s, 'alice', '/admin/users/u-bob/remove-admin', {}, tokAlice, hx()),
      post(s, 'bob', '/admin/users/u-alice/remove-admin', {}, tokBob, hx()),
    ]);
    const activeAdmins = [...s.store.users.values()].filter((u) => u.isAdmin && !u.disabled);
    expect(activeAdmins).toHaveLength(1);
    expect([rAlice.status, rBob.status].sort()).toEqual([200, 404]);
  });

  it('invalidates authz cache immediately after DB mutation even if audit logging fails', async () => {
    const s = setup();
    const tok = await csrf(s.get, 'alice', '/admin/users/u-bob/disable');
    expect((await s.get('bob', '/apps/storefront/overview')).status).toBe(200);
    const origAudit = s.store.audit.bind(s.store);
    s.store.audit = async () => {
      throw new Error('audit db error');
    };
    const res = await post(s, 'alice', '/admin/users/u-bob/disable', {}, tok, hx());
    expect(res.status).toBe(500);
    s.store.audit = origAudit;
    // Cache was already invalidated before audit() threw, so bob is locked out immediately.
    expect((await s.get('bob', '/apps/storefront/overview')).status).toBe(404);
  });

  it('the grant dialog offers users, groups seen at login and Everyone', async () => {
    const s = setup();
    const html = await (await s.get('alice', '/admin/access/grants/new?app=billing', hx('dialog-root'))).text();
    expect(html).toContain('data-component="dialog"');
    expect(html).toContain('value="everyone"');
    expect(html).toContain('value="user:u-carol"');
    expect(html).toContain('value="group:kc:viewers"');
    expect(html).toContain('data-component="segmented"');
    expect(html).toContain('name="hidePayloads"');
  });
});
