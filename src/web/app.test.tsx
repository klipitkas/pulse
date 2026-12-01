import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { AppConfig } from '../config.js';
import { AppRegistry } from '../registry.js';
import { UnsupportedSchemaError, type SysDbReader, type WorkflowRow } from '../sysdb/types.js';
import { FakeReader, encodeCursor } from './fake-reader.js';
import { LiveHub, LiveHubs } from './live.js';
import { parseListQuery, toFilter } from './query.js';
import { CSP } from './security.js';
import { PUBLIC_DIR, asset, mountStatic } from './static.js';

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const APPS: AppConfig[] = [
  { id: 'demo', name: 'Demo', databaseUrl: 'postgres://secret-user:secret-pass@db/x', schema: 'dbos' },
  { id: 'other', name: 'Other', databaseUrl: 'postgres://u:p@db/y', schema: 'dbos' },
];

const XSS = '<script>alert(1)</script>';
const evil: WorkflowRow = {
  id: 'evil-0000-"><img src=x onerror=alert(1)>',
  status: 'ERROR',
  name: XSS,
  className: '<b>Cls</b>',
  queue: '"><svg onload=alert(1)>',
  createdAt: NOW - 1000,
  recoveryAttempts: 0,
};

function setup(reader: SysDbReader = new FakeReader({ now: NOW, extra: [evil] }), extra: Partial<Parameters<typeof createApp>[0]> = {}) {
  const spy = vi.spyOn(reader, 'listWorkflows');
  const counts = vi.spyOn(reader, 'statusCounts');
  const registry = new AppRegistry(APPS, () => reader);
  const app = createApp({
    config: { auth: { mode: 'none' }, actionsEnabled: false, pollIntervalS: 5 },
    registry,
    now: () => NOW,
    ...extra,
  });
  return { app, reader, spy, counts };
}

const hx = (target?: string) => ({ headers: { 'HX-Request': 'true', ...(target ? { 'HX-Target': target } : {}) } });

afterEach(() => vi.restoreAllMocks());

describe('workflow list', () => {
  it('renders the full page with rows, counts and filters', async () => {
    const { app } = setup();
    const res = await app.request('/apps/demo/workflows?range=all');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toContain('id="results"');
    expect(html).toContain('id="counts"');
    expect(html).toContain('class="data-table wf-table"');
    expect(html.match(/<tr>/g)?.length).toBeGreaterThan(10);
    expect(html).toContain('data-component="multiselect"');
    expect(html).toContain('name="queue"');
    expect(html).toContain('/apps/other/workflows'); // app switcher
    expect(html).toContain('Read-only');
  });

  it('maps query params to the WorkflowFilter', async () => {
    const { app, spy, counts } = setup();
    await app.request(
      '/apps/demo/workflows?status=ERROR&status=PENDING&name=processOrder&queue=payments&version=v1&executor=local&id=abc&range=1h',
    );
    expect(spy).toHaveBeenCalledWith(
      {
        status: ['ERROR', 'PENDING'],
        name: ['processOrder'],
        queue: ['payments'],
        appVersion: ['v1'],
        executor: ['local'],
        idPrefix: 'abc',
        createdFrom: NOW - 3_600_000,
      },
      undefined,
      50,
    );
    // Counts ignore the status filter so every status stays visible as a toggle.
    expect(counts.mock.calls[0]?.[0]).not.toHaveProperty('status');
  });

  it('treats custom from/to as UTC and drops empty values', () => {
    const r = parseListQuery({ range: ['custom'], from: ['2026-11-30T10:00'], to: ['2026-12-01T00:00'], name: [''], id: [''] });
    expect(r.success).toBe(true);
    const f = toFilter(r.data!, NOW);
    expect(f).toEqual({ createdFrom: Date.UTC(2026, 10, 30, 10), createdTo: Date.UTC(2026, 11, 1) });
  });

  it('rejects invalid params with 400', async () => {
    const { app } = setup();
    expect((await app.request('/apps/demo/workflows?status=bad%20status')).status).toBe(400);
    expect((await app.request('/apps/demo/workflows?range=forever')).status).toBe(400);
  });

  it('returns only the results fragment for an htmx request, and pushes a clean URL', async () => {
    const { app } = setup();
    const res = await app.request('/apps/demo/workflows?range=all&name=&queue=payments', hx('results'));
    const html = await res.text();
    expect(html.startsWith('<div id="results"')).toBe(true);
    expect(html).not.toContain('<html');
    expect(html).not.toContain('class="sidebar"');
    expect(res.headers.get('HX-Push-Url')).toBe('/apps/demo/workflows?range=all&queue=payments');
  });

  it('returns the counts strip or the table for their own live refreshes', async () => {
    const { app } = setup();
    const counts = await (await app.request('/apps/demo/workflows', hx('counts'))).text();
    expect(counts.startsWith('<section id="counts"')).toBe(true);
    const table = await (await app.request('/apps/demo/workflows', hx('table'))).text();
    expect(table.startsWith('<section id="table"')).toBe(true);
    expect(table).toContain('hx-trigger="pulse:change throttle:1s"');
  });

  it('passes the pagination cursor through and pauses the live table out of band', async () => {
    const { app, spy } = setup();
    const first = await (await app.request('/apps/demo/workflows?range=all')).text();
    const cursor = /cursor=([A-Za-z0-9_-]+)/.exec(first)?.[1];
    expect(cursor).toBeTruthy();
    const res = await app.request(`/apps/demo/workflows?range=all&cursor=${cursor}`, hx('wf-rows'));
    const html = await res.text();
    expect(spy).toHaveBeenLastCalledWith({}, cursor, 50);
    expect(html.startsWith('<tr>')).toBe(true);
    expect(html).toMatch(/<template><div id="more" class="table-foot" hx-swap-oob="true">[\s\S]*<a id="live" class="live is-paused"/);
    expect(html).toContain('hx-swap-oob="true"');
  });

  it('serves a no-JS page for a cursor link, with a way back to latest', async () => {
    const { app } = setup();
    const cursor = encodeCursor({ createdAt: NOW - 3_600_000, id: 'zzzz' });
    const html = await (await app.request(`/apps/demo/workflows?range=all&cursor=${cursor}`)).text();
    expect(html).toContain('Back to latest');
    expect(html).not.toContain('hx-target="#table"');
  });

  it('shows an empty state', async () => {
    const { app } = setup(new FakeReader({ now: NOW, count: 0 }));
    const html = await (await app.request('/apps/demo/workflows')).text();
    expect(html).toContain('No workflows match');
  });

  it('shows a clear panel for UnsupportedSchemaError, not a stack trace', async () => {
    const { app } = setup(new FakeReader({ now: NOW, failWith: new UnsupportedSchemaError('Schema version 42 is older than 100.') }));
    const res = await app.request('/apps/demo/workflows');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('This system database is not supported');
    expect(html).toContain('Schema version 42 is older than 100.');
    expect(html).not.toMatch(/at .*\.ts:\d+/);
  });

  it('hides generic error details and retargets htmx errors to the results region', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { app } = setup(new FakeReader({ now: NOW, failWith: new Error('connect ECONNREFUSED 10.0.0.1:5432') }));
    const res = await app.request('/apps/demo/workflows', hx('table'));
    const html = await res.text();
    expect(res.headers.get('HX-Retarget')).toBe('#results');
    expect(html).toContain('Could not read the system database');
    expect(html).not.toContain('ECONNREFUSED');
    expect(err).toHaveBeenCalled();
    expect(String(err.mock.calls[0])).not.toContain('secret-pass');
  });

  it('escapes user-controlled strings', async () => {
    const { app } = setup();
    const html = await (await app.request('/apps/demo/workflows?range=all&name=' + encodeURIComponent(XSS))).text();
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<img src=x');
    expect(html).not.toContain('<svg onload');
    expect(html).not.toContain('<b>Cls</b>');
  });
});

describe('routes', () => {
  it('/healthz is ok without touching the reader', async () => {
    const reader = new FakeReader({ now: NOW });
    const caps = vi.spyOn(reader, 'capabilities');
    const { app } = setup(reader);
    const res = await app.request('/healthz');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    expect(caps).not.toHaveBeenCalled();
  });

  it('/readyz reports per app and fails on timeout', async () => {
    expect((await setup().app.request('/readyz')).status).toBe(200);
    const slow = new FakeReader({ now: NOW });
    vi.spyOn(slow, 'capabilities').mockImplementation(() => new Promise(() => {}));
    const res = await setup(slow, { readyTimeoutMs: 20 }).app.request('/readyz');
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('demo: timeout');
  });

  it('unknown app gives a 404 page', async () => {
    const { app } = setup();
    const res = await app.request('/apps/nope/workflows');
    expect(res.status).toBe(404);
    expect(await res.text()).toContain('Not found');
    expect((await app.request('/apps/nope/events')).status).toBe(404);
    expect((await app.request('/definitely/not/here')).status).toBe(404);
  });

  it('redirects / to the first app', async () => {
    const res = await setup().app.request('/');
    expect(res.status).toBe(302);
    expect(res.headers.get('Location')).toBe('/apps/demo/overview'); // landing page is Overview
  });

  it('serves static assets with the right types', async () => {
    const { app } = setup();
    const css = await app.request('/static/pulse.css');
    expect(css.headers.get('Content-Type')).toContain('text/css');
    expect((await app.request('/static/vendor/htmx.min.js')).status).toBe(200);
    expect((await app.request('/static/fonts/geist-latin.woff2')).headers.get('Content-Type')).toBe('font/woff2');
    expect((await app.request('/static/../server.ts')).status).toBe(404);
  });
});

describe('security', () => {
  const pages = [
    '/apps/demo/workflows',
    '/apps/demo/workflows?range=all&status=ERROR',
    '/apps/demo/workflows?range=custom&from=2026-11-01T00:00',
    '/apps/demo/workflows/abc',
    '/apps/demo/queues',
    '/apps/demo/overview',
    '/apps/nope/workflows',
    '/nowhere',
  ];

  it.each(pages)('%s has the CSP and no inline script or style', async (path) => {
    const { app } = setup();
    for (const init of [undefined, hx()]) {
      const res = await app.request(path, init);
      expect(res.headers.get('Content-Security-Policy')).toBe(CSP);
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.get('Referrer-Policy')).toBe('no-referrer');
      if (res.headers.get('Content-Type')?.includes('text/html')) expect(res.headers.get('Cache-Control')).toBe('no-store');
      const html = await res.text();
      expect(html).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/i);
      expect(html).not.toMatch(/\sstyle=/i);
      expect(html).not.toMatch(/<style/i);
      // Event-handler attributes: look at tags with attribute values blanked out (values are escaped text).
      expect(html.replace(/"[^"]*"/g, '""')).not.toMatch(/<[a-z][^>]*\son[a-z]+=/i);
      expect(html).not.toContain('secret-pass');
    }
  });

  it('configures htmx without eval or injected styles', async () => {
    const html = await (await setup().app.request('/apps/demo/workflows')).text();
    expect(html).toContain('&quot;includeIndicatorStyles&quot;:false');
    expect(html).toContain('&quot;allowEval&quot;:false');
  });
});

// ---------------------------------------------------------------- live updates

async function readUntil(body: ReadableStream<Uint8Array>, needle: string, timeoutMs = 2000): Promise<string> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let text = '';
  const deadline = Date.now() + timeoutMs;
  try {
    while (!text.includes(needle)) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timed out waiting for ${JSON.stringify(needle)}; got ${JSON.stringify(text)}`);
      const chunk = await Promise.race([reader.read(), new Promise<never>((_, rej) => setTimeout(() => rej(new Error('read timeout')), left))]);
      if (chunk.done) break;
      text += dec.decode(chunk.value);
    }
    return text;
  } finally {
    await reader.cancel();
  }
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('live updates (SSE)', () => {
  it('streams a change event when the token changes', async () => {
    const reader = new FakeReader({ now: NOW });
    const hubs = new LiveHubs(() => reader, { intervalMs: 10 });
    const { app } = setup(reader, { hubs });
    const res = await app.request('/apps/demo/events');
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/event-stream');
    expect(res.headers.get('Cache-Control')).toBe('no-cache');
    expect(res.headers.get('X-Accel-Buffering')).toBe('no');
    expect(res.headers.get('Content-Security-Policy')).toBe(CSP);
    setTimeout(() => reader.bump(), 50);
    const text = await readUntil(res.body!, 'event: change');
    expect(text).toContain('event: ready');
    expect(text).toContain('retry: 3000');
    expect(text).toContain('event: change');
    hubs.closeAll();
  });

  it('sends heartbeat comments', async () => {
    const reader = new FakeReader({ now: NOW });
    const hubs = new LiveHubs(() => reader, { intervalMs: 1000 });
    const { app } = setup(reader, { hubs, heartbeatMs: 20 });
    const res = await app.request('/apps/demo/events');
    expect(await readUntil(res.body!, ': keep-alive')).toContain(': keep-alive');
    hubs.closeAll();
  });

  it('runs one check per interval per app, however many clients', async () => {
    const reader = new FakeReader({ now: NOW });
    const hub = new LiveHub(() => reader, { intervalMs: 20 });
    const one = vi.fn();
    const unsubs = Array.from({ length: 50 }, () => hub.subscribe(one)!);
    await tick(110);
    // ~6 ticks in 110 ms at 20 ms: one query per tick, not 50.
    expect(reader.tokenCalls).toBeGreaterThanOrEqual(3);
    expect(reader.tokenCalls).toBeLessThanOrEqual(8);
    reader.bump();
    await tick(40);
    expect(one).toHaveBeenCalledTimes(50); // one broadcast reached every client once
    unsubs.forEach((u) => u());
  });

  it('stops checking when the last client disconnects', async () => {
    const reader = new FakeReader({ now: NOW });
    const hub = new LiveHub(() => reader, { intervalMs: 10 });
    const a = hub.subscribe(() => {})!;
    const b = hub.subscribe(() => {})!;
    await tick(40);
    a();
    expect(hub.running).toBe(true);
    b();
    expect(hub.running).toBe(false);
    const calls = reader.tokenCalls;
    await tick(50);
    expect(reader.tokenCalls).toBe(calls);
  });

  it('unsubscribes when the SSE client goes away', async () => {
    const reader = new FakeReader({ now: NOW });
    const hubs = new LiveHubs(() => reader, { intervalMs: 10 });
    const { app } = setup(reader, { hubs });
    const ac = new AbortController();
    const res = await app.request('/apps/demo/events', { signal: ac.signal });
    await readUntil(res.body!, 'event: ready'); // cancels the body reader afterwards
    await tick(30);
    expect(hubs.get('demo').size).toBe(0);
    expect(hubs.get('demo').running).toBe(false);
  });

  it('caps connections per app', async () => {
    const reader = new FakeReader({ now: NOW });
    const hubs = new LiveHubs(() => reader, { intervalMs: 1000, maxClients: 1 });
    const { app } = setup(reader, { hubs });
    const first = await app.request('/apps/demo/events');
    await tick(10);
    const second = await app.request('/apps/demo/events');
    expect(second.status).toBe(503);
    await first.body!.cancel();
    hubs.closeAll();
  });
});

describe('static assets', () => {
  const tmp = () => mkdtempSync(join(tmpdir(), 'pulse-static-'));

  it('dev mode reads from disk on every request, uncached', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'a.css'), 'body{color:red}');
    const app = new Hono();
    mountStatic(app, { dir, dev: true });
    const r1 = await app.request('/static/a.css');
    expect(await r1.text()).toBe('body{color:red}');
    expect(r1.headers.get('Cache-Control')).toBe('no-cache');
    writeFileSync(join(dir, 'a.css'), 'body{color:blue}');
    expect(await (await app.request('/static/a.css')).text()).toBe('body{color:blue}');
    expect((await app.request('/static/../a.css')).status).toBe(404);
  });

  it('production serves a startup snapshot, and versioned URLs are immutable', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'a.css'), 'body{color:red}');
    const app = new Hono();
    mountStatic(app, { dir, dev: false });
    const url = asset('a.css');
    expect(url).toMatch(/^\/static\/a\.css\?v=[0-9a-f]{10}$/);
    const res = await app.request(url);
    expect(res.headers.get('Cache-Control')).toBe('public, max-age=31536000, immutable');
    expect((await app.request('/static/a.css?v=stale')).headers.get('Cache-Control')).toBe('no-cache');
    writeFileSync(join(dir, 'a.css'), 'changed');
    expect(await (await app.request(url)).text()).toBe('body{color:red}');
  });

  it('pages reference hashed asset URLs', async () => {
    const html = await (await setup().app.request('/apps/demo/workflows')).text();
    expect(html).toMatch(/href="\/static\/pulse\.css\?v=[0-9a-f]{10}"/);
    expect(html).toMatch(/src="\/static\/vendor\/htmx\.min\.js\?v=[0-9a-f]{10}"/);
  });
});

describe('breadcrumbs', () => {
  it('detail page shows App / Workflows / <id> with the id current, mono and copyable', async () => {
    const reader = new FakeReader({ now: NOW });
    const id = (await reader.listWorkflows({}, undefined, 1)).rows[0]!.id;
    const html = await (await setup(reader).app.request(`/apps/demo/workflows/${id}`)).text();
    const crumbs = /<nav class="crumbs"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? '';
    expect(crumbs).toContain('>Demo</a>');
    expect(crumbs).toContain('href="/apps/demo/workflows"');
    expect(crumbs).toMatch(new RegExp(`aria-current="page"[\\s\\S]*${id}`));
    expect(crumbs).toContain(`data-copy="${id}"`);
    expect(html).toContain(`<title>${id}`);
  });
});

describe('time range control', () => {
  it('has no separate Dates filter; Custom carries the date popover', async () => {
    const html = await (await setup().app.request('/apps/demo/workflows')).text();
    expect(html).not.toContain('>Dates<');
    expect(html).toMatch(/<span class="seg-wrap"><label class="seg"[^>]*><input type="radio" name="range" value="custom" id="range-custom" aria-haspopup="dialog"/);
    expect(html).toMatch(/class="menu seg-popover" role="dialog"[\s\S]*name="from"[\s\S]*name="to"/);
  });

  it('shows the active custom range compactly in the Custom segment', async () => {
    const html = await (await setup().app.request('/apps/demo/workflows?range=custom&from=2026-12-01T10:00&to=2026-12-01T12:00')).text();
    expect(html).toContain('>1 Dec 10:00 – 12:00</span>');
    expect(html).toContain('title="Custom range: 1 Dec 10:00 – 12:00 UTC"');
  });

  it('presets drop from/to from the pushed URL', async () => {
    const res = await setup().app.request('/apps/demo/workflows?range=1h&from=2026-12-01T10:00&to=2026-12-01T12:00', hx('results'));
    expect(res.headers.get('HX-Push-Url')).toBe('/apps/demo/workflows?range=1h');
  });
});

describe('client assets contracts', () => {
  const read = (f: string) => readFileSync(join(PUBLIC_DIR, f), 'utf8');
  it('no-JS custom range renders in flow, never as a floating layer', () => {
    const css = read('pulse.css');
    expect(css).toMatch(/html:not\(\.js\) \.seg-wrap:has\(input:checked\) > \.menu\.seg-popover \{\s*position: static;/);
  });
  it('js-flag.js marks <html> (pulse.js no longer does), pulse.js isolates component init errors and keeps Custom from auto-submitting', () => {
    expect(read('js-flag.js')).toContain("document.documentElement.classList.add('js');");
    const js = read('pulse.js');
    expect(js).not.toContain("classList.add('js')");
    expect(js).toContain("console.error('[pulse]', el.getAttribute('data-component'), err)");
    expect(js).toMatch(/if \(e\.target === radio \|\| pop\.contains\(e\.target\)\) e\.stopPropagation\(\)/);
  });
});

describe('queues and overview pages', () => {
  it('queues: summary, table with list links, internal queue last and dimmed, live fragment', async () => {
    const { app } = setup();
    const html = await (await app.request('/apps/demo/queues')).text();
    expect(html).toContain('id="queues-live"');
    expect(html).toContain('hx-trigger="pulse:change throttle:2s"');
    expect(html).toContain('/apps/demo/workflows?range=all&amp;status=ENQUEUED&amp;status=PENDING&amp;queue=payments');
    const names = [...html.matchAll(/<td class="col-name"[^>]*>[\s\S]*?<\/td>/g)].map((m) => m[0]);
    expect(names.at(-1)).toContain('pill-internal');
    expect(html).not.toContain('>Soon<');
    expect(/<nav class="crumbs"[\s\S]*?<\/nav>/.exec(html)?.[0]).toMatch(/Demo<\/a>[\s\S]*aria-current="page"[^>]*>Queues/);
    const frag = await (await app.request('/apps/demo/queues', hx('queues-live'))).text();
    expect(frag.startsWith('<div id="queues-live"')).toBe(true);
  });

  it('overview: range switch, tiles, chart, per-name links, slower live refresh', async () => {
    const { app } = setup();
    const html = await (await app.request('/apps/demo/overview?range=7d')).text();
    expect(html).toMatch(/<input type="radio" name="range" value="7d" checked=""/);
    expect(html).toContain('class="c-tiles"');
    expect(html).toContain('hx-trigger="pulse:change throttle:10s"');
    expect(html).toMatch(/href="\/apps\/demo\/workflows\?range=7d&amp;name=/);
    const res = await app.request('/apps/demo/overview?range=24h', hx('overview-live'));
    expect(res.headers.get('HX-Push-Url')).toBe('/apps/demo/overview');
    expect((await res.text()).startsWith('<div id="overview-live"')).toBe(true);
  });

  it('reader errors render the error panel on both pages', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const err = Object.assign(new AggregateError([Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5433'), { code: 'ECONNREFUSED' })], ''), { code: 'ECONNREFUSED' });
    const { app } = setup(new FakeReader({ now: NOW, failWith: err }));
    for (const p of ['/apps/demo/queues', '/apps/demo/overview']) {
      const html = await (await app.request(p)).text();
      expect(html).toContain("Can&#39;t reach the system database (connection refused)");
    }
  });
});

describe('queues, overview and navigation (UX review fixes)', () => {
  it('queues: health is an icon plus plain text, the running cell carries a meter, grammar agrees', async () => {
    const html = await (await setup().app.request('/apps/demo/queues')).text();
    expect(html).toMatch(/<span class="health health-(ok|warn|bad)"><svg class="health-icon"/);
    expect(html).not.toMatch(/class="dot tone-enqueued"/); // amber is the Enqueued status only
    expect(html).not.toMatch(/\b1 need attention/);
    const summary = /id="queues-summary"[\s\S]*?<\/section>/.exec(html)?.[0] ?? html;
    expect(summary).toMatch(/class="card-meta">(All queues healthy|1 needs attention|\d+ need attention)</);
    if (html.includes('class="c-meter')) expect(html).toMatch(/class="running-cell"><span class="num">\d+ \/ \d+<\/span><svg class="c-meter/);
  });

  it('overview: chart buckets link to the list as a custom range; by-workflow has Failed and a failures link', async () => {
    const html = await (await setup().app.request('/apps/demo/overview?range=24h')).text();
    expect(html).toMatch(/<a class="c-stack-hot( is-end)?" href="\/apps\/demo\/workflows\?range=custom&amp;from=\d{4}-\d{2}-\d{2}T\d{2}%3A00&amp;to=\d{4}-\d{2}-\d{2}T\d{2}%3A00" aria-label="[^"]+UTC: Failed \d/);
    expect(html).toContain('<th scope="col" class="col-failed align-right">Failed</th>');
    expect(html).toMatch(/class="cell-link num[^"]*" href="\/apps\/demo\/workflows\?status=ERROR&amp;status=MAX_RECOVERY_ATTEMPTS_EXCEEDED&amp;name=[^"]+"/);
    // every tile has a toned icon and reserves the sparkline slot
    const tiles = html.match(/<div class="c-tile tone-[a-z]+">/g) ?? [];
    expect(tiles.length).toBeGreaterThanOrEqual(4);
    expect(html.match(/<svg class="c-tile-icon"/g)?.length).toBe(tiles.length);
    expect(html.match(/<svg class="c-spark /g)?.length).toBe(tiles.length);
    expect(html).toMatch(/<div class="c-tile tone-success"><span class="c-tile-label"><svg class="c-tile-icon"/);
    expect(html).toMatch(/<div class="c-tile tone-error"><span class="c-tile-label">[\s\S]*?Failed</);
    expect(html).not.toMatch(/c-tile-delta[^>]*>new</);
    // the tiles card header carries the comparison note (always present, so it never shifts)
    expect(html).toMatch(/id="overview-tiles"[\s\S]*?<h2 id="overview-tiles-title" class="card-title">Last 24 hours<\/h2><span class="card-meta">/);
  });

  it('the app switcher keeps the current section', async () => {
    const { app } = setup();
    for (const section of ['queues', 'overview', 'workflows']) {
      const html = await (await app.request(`/apps/demo/${section}`)).text();
      expect(html).toContain(`<a class="app-link" href="/apps/other/${section}"`);
    }
    const detail = await (await app.request('/apps/demo/workflows/does-not-exist-123')).text();
    expect(detail).toContain('<a class="app-link" href="/apps/other/workflows"');
  });

  it('workflow 404 keeps its place: crumbs, active nav, prefix search, way back', async () => {
    const res = await setup().app.request('/apps/demo/workflows/does-not-exist-123');
    expect(res.status).toBe(404);
    const html = await res.text();
    const crumbs = /<nav class="crumbs"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? '';
    expect(crumbs).toMatch(/>Demo<\/a>[\s\S]*href="\/apps\/demo\/workflows">Workflows<\/a>[\s\S]*aria-current="page"[\s\S]*crumb-id mono[^>]*>does-not-exist-123/);
    expect(html).toMatch(/class="nav-link" href="\/apps\/demo\/workflows" aria-current="page"/);
    expect(html).toContain('No workflow with this ID in Demo. DBOS may have removed it (retention), or it belongs to another app.');
    expect(html).toContain('href="/apps/demo/workflows?range=all&amp;id=does-not-exist-123"');
    expect(html).toContain('Search IDs starting with does-not-exist-123');
    expect(html).toContain('Back to workflows');
  });

  it('unknown-app 404 names the app its way out leads to', async () => {
    const html = await (await setup().app.request('/apps/nope/workflows')).text();
    expect(html).toContain('Back to Demo workflows');
    expect(html).toContain('<a class="app-link" href="/apps/demo/workflows"');
  });
});

describe('first paint', () => {
  it('loads js-flag.js synchronously before the first stylesheet', async () => {
    const html = await (await setup().app.request('/apps/demo/workflows')).text();
    const head = /<head>([\s\S]*?)<\/head>/.exec(html)![1]!;
    const flag = /<script src="\/static\/js-flag\.js[^"]*"([^>]*)><\/script>/.exec(head);
    expect(flag).toBeTruthy();
    expect(flag![1]).not.toMatch(/defer|async/);
    expect(head.indexOf('js-flag.js')).toBeLessThan(head.indexOf('rel="stylesheet"'));
  });
});

describe('responsive markup and CSS contracts', () => {
  it('shell has a drawer toggle wired to the sidebar, and viewport-fit=cover', async () => {
    const html = await (await setup().app.request('/apps/demo/workflows')).text();
    expect(html).toContain('content="width=device-width, initial-scale=1, viewport-fit=cover"');
    expect(html).toMatch(/<button type="button" class="nav-toggle" data-component="drawer" aria-controls="nav-drawer" aria-expanded="false" aria-label="Open navigation">/);
    expect(html).toContain('<aside class="sidebar" id="nav-drawer" aria-label="Navigation">');
    expect(html).toContain('class="drawer-backdrop" data-drawer-close="" hidden=""');
  });

  it('filters have a sheet toggle and removable chips for active filters', async () => {
    const html = await (await setup().app.request('/apps/demo/workflows?status=ERROR&queue=payments')).text();
    expect(html).toMatch(/class="btn btn-quiet filters-toggle" type="button" data-component="sheet" aria-controls="filter-bar" aria-expanded="false"><span class="btn-label">Filters \(2\)/);
    expect(html).toContain('<div class="filter-bar" id="filter-bar" role="group" aria-label="Filters">');
    expect(html).toContain('aria-label="Remove filter Error"');
    expect(html).toContain('aria-label="Remove filter payments"');
  });

  it('table cells carry data-label so tables can stack as cards on phones', async () => {
    const html = await (await setup().app.request('/apps/demo/workflows?range=all')).text();
    for (const label of ['Workflow ID', 'Status', 'Name', 'Created', 'Duration']) expect(html).toContain(`data-label="${label}"`);
  });

  it('the fixed filter value slot only applies inside the filter bar (never to .ms-block pickers)', () => {
    const css = readFileSync(join(PUBLIC_DIR, 'pulse.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rules = [...css.matchAll(/([^{}]+)\{[^}]*var\(--ms-value-w\)[^}]*\}/g)].map((m) => m[1]!.trim());
    expect(rules.length).toBeGreaterThan(0);
    for (const sel of rules) for (const part of sel.split(',')) expect(part).toContain('.filter-bar');
  });
});

describe('navigation order and landing', () => {
  it('sidebar lists Overview, Workflows, Queues; /apps/:id lands on Overview; crumb root links to Overview', async () => {
    const { app } = setup();
    const html = await (await app.request('/apps/demo/workflows')).text();
    const order = [...html.matchAll(/<a class="nav-link" href="\/apps\/demo\/([a-z]+)"/g)].map((m) => m[1]);
    expect(order).toEqual(['overview', 'workflows', 'queues']);
    expect((await app.request('/apps/demo')).headers.get('Location')).toBe('/apps/demo/overview');
    expect(/<nav class="crumbs"[\s\S]*?<\/nav>/.exec(html)?.[0]).toContain('<a href="/apps/demo/overview">Demo</a>');
    const missing = await (await app.request('/apps/demo/nowhere')).text();
    expect(missing).toContain('Back to Demo overview');
  });
});
