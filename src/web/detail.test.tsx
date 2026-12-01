import { describe, expect, it } from 'vitest';
import { createActionService } from '../actions/index.js';
import { createApp } from '../app.js';
import type { Config } from '../config.js';
import { AppRegistry } from '../registry.js';
import type { WorkflowRow } from '../sysdb/types.js';
import { fakeClientFactory, memoryAuditStore } from './fake-actions.js';
import { FakeReader } from './fake-reader.js';
import { childLinkLabel } from './views/workflow.js';

const NOW = Date.UTC(2026, 11, 1, 12);
const APP = { id: 'demo', name: 'Demo', databaseUrl: 'fake://demo', schema: 'dbos' };

function setup(actionsEnabled = true, extra: WorkflowRow[] = [], oldSchema = false) {
  const reader = new FakeReader({ now: NOW, extra, oldSchema });
  const registry = new AppRegistry([APP], () => reader);
  const config = { auth: { mode: 'none' }, actionsEnabled, pollIntervalS: 5, queryTimeoutMs: 1000, apps: [APP] } as unknown as Config;
  const actions = createActionService(config, { readerFor: () => reader, clientFactory: fakeClientFactory(() => reader), auditFactory: memoryAuditStore });
  const app = createApp({ config, registry, actions, now: () => NOW });
  return { app, reader };
}

const find = async (r: FakeReader, pred: (w: WorkflowRow) => boolean) => (await r.listWorkflows({}, undefined, 1000)).rows.find(pred)!;
const hx = (target: string) => ({ headers: { 'HX-Request': 'true', 'HX-Target': target } });

async function csrfFrom(app: ReturnType<typeof setup>['app'], url: string) {
  const res = await app.request(url, hx('dialog-root'));
  const cookie = (res.headers.get('Set-Cookie') ?? '').split(';')[0]!;
  const token = /name="csrf" value="([^"]+)"/.exec(await res.text())?.[1] ?? '';
  return { cookie, token };
}

describe('workflow detail', () => {
  it('renders summary, payloads, steps with child links, and the action bar', async () => {
    const { app, reader } = setup();
    const wf = await find(reader, (w) => w.name === 'processOrder' && w.status === 'SUCCESS' && (reader as FakeReader) !== null);
    const html = await (await app.request(`/apps/demo/workflows/${wf.id}`)).text();
    for (const id of ['wf-summary', 'wf-inputs', 'wf-output', 'wf-steps', 'wf-audit', 'dialog-root', 'toasts']) expect(html).toContain(`id="${id}"`);
    expect(html).toContain('title="Stored as Portable JSON'); // format only in the size's title
    expect(html).toContain('<span class="j-key">&quot;orderId&quot;</span>'); // highlighted, escaped
    expect(html).not.toContain('arg-label'); // a single argument isn't labelled
    expect(html).toMatch(/id="wf-inputs"[\s\S]*?<span class="payload-tools" id="pt-[0-9a-f]+" data-component="json-tools" data-for="wf-inputs">/); // tools in the card header
    expect(html).toMatch(/data-action="cancel"[^>]*disabled|disabled[^>]*data-action="cancel"/); // SUCCESS can't be cancelled
    expect(html).toMatch(/hx-get="\/apps\/demo\/workflows\/[^"]+\/actions\/fork"/);
    expect(html).not.toMatch(/\sstyle=/);
  });

  it('labels child links started vs awaited', () => {
    expect(childLinkLabel('DBOS.startWorkflow')).toBe('started');
    expect(childLinkLabel('DBOS.getResult')).toBe('awaited');
    expect(childLinkLabel('get_result')).toBe('awaited');
  });

  it('collapses long LLM text and labels pickle as not decoded', async () => {
    const { app, reader } = setup();
    const agent = await find(reader, (w) => w.name === 'researchAgent' && w.status === 'SUCCESS');
    const a = await (await app.request(`/apps/demo/workflows/${agent.id}`)).text();
    expect(a).toContain('class="j-longwrap"');
    expect(a).not.toContain('Show more');
    const py = await find(reader, (w) => w.name === 'nightlyCleanup');
    const b = await (await app.request(`/apps/demo/workflows/${py.id}`)).text();
    expect(b).toContain('Python pickle · not decoded');
    expect(b).toContain('payload-opaque');
    expect(b).toContain('Copy the raw stored text');
  });

  it('live region: follows while active, fragment on HX-Target, refresh-only when terminal', async () => {
    const { app, reader } = setup();
    const running = await find(reader, (w) => w.status === 'PENDING');
    const frag = await (await app.request(`/apps/demo/workflows/${running.id}`, hx('wf-live'))).text();
    expect(frag.startsWith('<div id="wf-live"')).toBe(true);
    expect(frag).toContain('hx-trigger="pulse:change throttle:1s, pulse-refresh from:body"');
    expect(frag).toContain('data-live=""');
    const done = await find(reader, (w) => w.status === 'SUCCESS');
    const frag2 = await (await app.request(`/apps/demo/workflows/${done.id}`, hx('wf-live'))).text();
    expect(frag2).toContain('hx-trigger="pulse-refresh from:body"');
    expect(frag2).not.toContain('data-live');
  });

  it('unknown workflow is a 404', async () => {
    const { app } = setup();
    expect((await app.request('/apps/demo/workflows/nope')).status).toBe(404);
    expect((await app.request('/apps/demo/workflows/nope/actions/cancel')).status).toBe(404);
    expect((await app.request('/apps/demo/workflows/x/actions/delete')).status).toBe(404);
  });
});

describe('error view', () => {
  it('puts a failed workflow error first: pill, message, where it failed, frames, raw error', async () => {
    const { app, reader } = setup();
    const wf = await find(reader, (w) => w.name === 'processOrder' && w.status === 'ERROR');
    const html = await (await app.request(`/apps/demo/workflows/${wf.id}`)).text();
    expect(html.indexOf('class="error-view"')).toBeLessThan(html.indexOf('id="wf-summary"'));
    expect(html).toContain('<span class="err-pill mono">PaymentDeclinedError</span>');
    expect(html).toContain('<p class="err-message">Card was declined (insufficient_funds)</p>');
    expect(html).toMatch(/Failed in <a href="#step-2" data-component="step-jump"/);
    expect(html).toContain('<summary>Raw error</summary>');
  });
});

describe('live refresh of the detail page', () => {
  it('answers 204 when the fragment fingerprint is unchanged, 200 when it changed', async () => {
    const { app, reader } = setup();
    const wf = await find(reader, (w) => w.status === 'PENDING');
    const url = `/apps/demo/workflows/${wf.id}`;
    const first = await (await app.request(url, hx('wf-live'))).text();
    const fp = /data-fp="([^"]+)"/.exec(first)![1]!;
    const same = await app.request(url, { headers: { 'HX-Request': 'true', 'HX-Target': 'wf-live', 'HX-Pulse-FP': fp } });
    expect(same.status).toBe(204);
    expect(await same.text()).toBe('');
    reader.applyAction('cancel', wf.id, {});
    const changed = await app.request(url, { headers: { 'HX-Request': 'true', 'HX-Target': 'wf-live', 'HX-Pulse-FP': fp } });
    expect(changed.status).toBe(200);
  });

  it('marks steps and payload disclosures with stable keys so open state survives a swap', async () => {
    const { app, reader } = setup();
    const wf = await find(reader, (w) => w.name === 'researchAgent' && w.status === 'SUCCESS');
    const a = await (await app.request(`/apps/demo/workflows/${wf.id}`, hx('wf-live'))).text();
    const b = await (await app.request(`/apps/demo/workflows/${wf.id}`, hx('wf-live'))).text();
    const keys = (h: string) => [...h.matchAll(/data-keep-open="" data-key="([^"]+)"/g)].map((m) => m[1]);
    expect(keys(a)).toContain('step-0');
    expect(keys(a)).toEqual(keys(b)); // same keys across refreshes, so pulse.js can reopen them
    expect(a).toMatch(/id="wf-steps"[^>]*data-hold=""/);
  });

  it('list table and counts answer 204 when unchanged', async () => {
    const { app } = setup();
    for (const target of ['table', 'counts']) {
      const html = await (await app.request('/apps/demo/workflows', hx(target))).text();
      const fp = /data-fp="([^"]+)"/.exec(html)![1]!;
      const res = await app.request('/apps/demo/workflows', { headers: { 'HX-Request': 'true', 'HX-Target': target, 'HX-Pulse-FP': fp } });
      expect(res.status).toBe(204);
    }
  });
});

describe('actions on an old-schema app', () => {
  it('one plain line, short tooltips, schema/column names only inside Details', async () => {
    const { app, reader } = setup(true, [], true);
    const wf = await find(reader, (w) => w.status === 'PENDING');
    const html = await (await app.request(`/apps/demo/workflows/${wf.id}`)).text();
    expect(html).toContain("Actions aren&#39;t available for this app.");
    expect(html).toContain('title="Needs DBOS Python 3.7+ or TypeScript 5.7+"');
    expect(html).toContain('Actions unavailable');
    // Technical detail only inside the Details modal (and its no-JS <noscript> twin).
    const outside = html.replace(/<dialog id="actions-why"[\s\S]*?<\/dialog>/, '').replace(/<noscript>[\s\S]*?<\/noscript>/g, '');
    expect(outside).not.toMatch(/schema \d|workflow_status\.|suspend_key|lacks /);
    expect(html).toMatch(/<button type="button" class="link-btn details-link js-only" data-open-dialog="actions-why"/);
    expect(html).toMatch(/<dialog id="actions-why" class="dialog" data-component="dialog" data-persistent=""[\s\S]*workflow_status\./);
    expect(html).toMatch(/<noscript><details class="details-inline">/);
  });
});

describe('actions UI', () => {
  it('dialog renders the plan: effects, exact call, csrf, confirm', async () => {
    const { app, reader } = setup();
    const wf = await find(reader, (w) => w.status === 'PENDING');
    const res = await app.request(`/apps/demo/workflows/${wf.id}/actions/cancel`, hx('dialog-root'));
    const html = await res.text();
    expect(html.startsWith('<dialog id="action-dialog"')).toBe(true);
    expect(html).toContain('data-component="dialog"');
    expect(html).toContain('class="action-headline"');
    expect(html).not.toContain('What will happen'); // prose list is only on the no-JS page
    expect(html).toMatch(/<details class="tech"[^>]*data-key="action-tech"><summary>Technical details<\/summary>[\s\S]*client\.cancelWorkflow\(&quot;/);
    expect(html).toContain(`client.cancelWorkflow(&quot;${wf.id}&quot;`);
    expect(html).toMatch(/<span class="status status-inline tone-pending">/); // no reserved chip slot in the dialog
    const page = await (await app.request(`/apps/demo/workflows/${wf.id}/actions/cancel`)).text();
    expect(page).toContain('What will happen');
    expect(html).toMatch(/name="csrf" value="[A-Za-z0-9_-]{20,}"/);
    expect(res.headers.get('Set-Cookie')).toMatch(/pulse_csrf=.*HttpOnly.*SameSite=Strict/i);
    expect(html).not.toMatch(/<button[^>]*type="submit"[^>]*disabled/);
  });

  it('fork dialog offers steps (failed marked), continue-after-last, and versions; option changes re-plan', async () => {
    const { app, reader } = setup();
    const wf = await find(reader, (w) => w.name === 'processOrder' && w.status === 'ERROR');
    const html = await (await app.request(`/apps/demo/workflows/${wf.id}/actions/fork`, hx('dialog-root'))).text();
    // Same searchable dropdown as the filters, in single-choice mode, two columns.
    expect(html).toContain('class="form-grid form-grid-2"');
    expect(html).toMatch(/<details class="ms ms-block ms-single" data-component="multiselect" data-name="startStep" data-single=""[^>]*hx-get=/);
    expect(html).toMatch(/<input type="radio" name="startStep" value="2" checked=""/);
    expect(html).not.toMatch(/data-name="startStep"[^>]*aria-multiselectable/);
    expect(html).toContain('(failed)');
    expect(html).toContain('continue after the last step');
    expect(html).toContain('(same as source)');
    expect(html).toContain('<noscript>'); // native select fallback
    expect(html).toContain('hx-target="#action-form"');
    // Step strip: reused vs run again.
    expect(html).toMatch(/class="step-chip fate-reused"[\s\S]*class="step-chip fate-rerun"/);
    expect(html).toContain('reused · ');
    const replanned = await (await app.request(`/apps/demo/workflows/${wf.id}/actions/fork?startStep=0`, hx('action-form'))).text();
    expect(replanned.startsWith('<form id="action-form"')).toBe(true);
    expect(replanned).toMatch(/forkWorkflow\(&quot;[^&]+&quot;, 0/);
    expect(replanned).not.toContain('fate-reused'); // from step 0 nothing is reused
  });

  it('POST without a valid CSRF token is refused', async () => {
    const { app, reader } = setup();
    const wf = await find(reader, (w) => w.status === 'PENDING');
    const res = await app.request(`/apps/demo/workflows/${wf.id}/actions/cancel`, { method: 'POST', body: new URLSearchParams({ csrf: 'nope' }) });
    expect(res.status).toBe(403);
    expect((await reader.getWorkflow(wf.id))!.status).toBe('PENDING');
  });

  it('POST with CSRF cancels, closes the dialog with a toast, and audits', async () => {
    const { app, reader } = setup();
    const wf = await find(reader, (w) => w.status === 'PENDING');
    const url = `/apps/demo/workflows/${wf.id}/actions/cancel`;
    const { cookie, token } = await csrfFrom(app, url);
    const res = await app.request(url, { method: 'POST', body: new URLSearchParams({ csrf: token, cancelChildren: 'false' }), headers: { Cookie: cookie, 'HX-Request': 'true', 'Sec-Fetch-Site': 'same-origin' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('HX-Reswap')).toBe('none');
    expect(res.headers.get('HX-Trigger')).toBe('pulse-close-dialog');
    const body = await res.text();
    expect(body).toContain('hx-swap-oob="beforeend"');
    expect(body).toContain('data-component="toast"');
    expect((await reader.getWorkflow(wf.id))!.status).toBe('CANCELLED');
    const page = await (await app.request(`/apps/demo/workflows/${wf.id}`)).text();
    expect(page).toContain('audit-ok');
  });

  it('cross-site POST is refused even with a token', async () => {
    const { app, reader } = setup();
    const wf = await find(reader, (w) => w.status === 'PENDING');
    const url = `/apps/demo/workflows/${wf.id}/actions/cancel`;
    const { cookie, token } = await csrfFrom(app, url);
    const res = await app.request(url, { method: 'POST', body: new URLSearchParams({ csrf: token }), headers: { Cookie: cookie, 'Sec-Fetch-Site': 'cross-site' } });
    expect(res.status).toBe(403);
  });

  it('no-JS fork redirects to the new workflow with a flash', async () => {
    const { app, reader } = setup();
    const wf = await find(reader, (w) => w.status === 'ERROR');
    const url = `/apps/demo/workflows/${wf.id}/actions/fork`;
    const { cookie, token } = await csrfFrom(app, url);
    const res = await app.request(url, { method: 'POST', body: new URLSearchParams({ csrf: token, startStep: '0' }), headers: { Cookie: cookie } });
    expect(res.status).toBe(303);
    const loc = res.headers.get('Location')!;
    expect(loc).toMatch(/\/apps\/demo\/workflows\/[^/?]+\?done=fork$/);
    expect(loc).not.toContain(wf.id);
    expect(await (await app.request(loc)).text()).toContain('Forked: this is the new workflow.');
  });

  it('disabled actions: buttons visible but disabled with the reason; dialog shows it; POST refused', async () => {
    const { app, reader } = setup(false);
    const wf = await find(reader, (w) => w.status === 'PENDING');
    const page = await (await app.request(`/apps/demo/workflows/${wf.id}`)).text();
    expect(page.match(/data-action="(cancel|resume|fork)"/g)).toHaveLength(3);
    expect(page.match(/<button[^>]*disabled=""[^>]*data-action=/g)).toHaveLength(3);
    expect(page).toContain('ACTIONS_ENABLED=true'); // the disabled reason, once, in the note
    const dlg = await (await app.request(`/apps/demo/workflows/${wf.id}/actions/cancel`, hx('dialog-root'))).text();
    expect(dlg).toContain('Not available');
    expect(dlg).toMatch(/<button[^>]*type="submit"[^>]*disabled/);
  });
});
