// Performance guards: bounded payload rendering, lazy
// step bodies, partial live swaps, shared reads, compression and conditional static requests, the
// Queues fingerprint and "Load more" vs the live table refresh.
import type { Child } from 'hono/jsx';
import { describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import type { Config } from '../config.js';
import { decodePayload } from '../decode/index.js';
import { AppRegistry } from '../registry.js';
import { semaphore } from '../sysdb/adapter.js';
import type { QueueStats, StepRow, WorkflowDetail, WorkflowRow } from '../sysdb/types.js';
import { JsonView, PayloadView } from './components/index.js';
import { CHILD_CAP, TEXT_BUDGET, countNodes, headEnd, parsePath, valueAt, withinBudget } from './components/payload-budget.js';
import { keptParts } from './detail-data.js';
import { FakeReader } from './fake-reader.js';
import { LiveHubs } from './live.js';
import { SharedReads, filterKey } from './shared-reads.js';
import { acceptsEncoding } from './static.js';

const NOW = Date.UTC(2026, 11, 1, 12);
const APP = { id: 'demo', name: 'Demo', databaseUrl: 'fake://demo', schema: 'dbos' };
const render = async (n: Child) => String(await (n as { toString(): string | Promise<string> }).toString());
const pj = (v: unknown) => decodePayload({ text: JSON.stringify(v), serialization: 'portable_json' });
const hx = (target?: string, extra: Record<string, string> = {}) => ({ headers: { 'HX-Request': 'true', ...(target ? { 'HX-Target': target } : {}), ...extra } });
const tags = (html: string) => (html.match(/<[a-z]/g) ?? []).length;

const BIG_ID = 'big-0000-0000-0000-000000000001';
const BIG_OUTPUT = Array.from({ length: 2000 }, (_, i) => ({ id: i, sku: `SKU-${i}`, title: `Item number ${i} with a moderately long title`, tags: ['a', 'b'], dims: { w: i % 50, h: i % 30 } }));
const WIDE = Array.from({ length: 250 }, (_, i) => i);
const big: WorkflowRow = { id: BIG_ID, status: 'SUCCESS', name: 'bigOne', createdAt: NOW - 60_000, completedAt: NOW - 1000, recoveryAttempts: 0 };

/** FakeReader with one workflow whose output is ~250 kB of JSON and whose steps carry a wide array. */
class BigReader extends FakeReader {
  override async getWorkflow(id: string): Promise<WorkflowDetail | null> {
    const w = await super.getWorkflow(id);
    if (w && id === BIG_ID) return { ...w, inputs: { text: JSON.stringify([WIDE]), serialization: 'portable_json' }, output: { text: JSON.stringify(BIG_OUTPUT), serialization: 'portable_json' } };
    return w;
  }
  override async listSteps(id: string, opts?: { payloads?: boolean | 'failed' }): Promise<StepRow[]> {
    const steps = await super.listSteps(id);
    // Like the adapter: with 'failed', outputs only for failed steps.
    return opts?.payloads === 'failed' ? steps.map((s) => (s.error.text === null ? { ...s, output: { text: null, serialization: null } } : s)) : steps;
  }
}

function setup(opts: { hubs?: LiveHubs } = {}) {
  const reader = new BigReader({ now: NOW, extra: [big] });
  const registry = new AppRegistry([APP], () => reader);
  const config = { auth: { mode: 'none' }, actionsEnabled: false, pollIntervalS: 5, apps: [APP] } as unknown as Config;
  return { app: createApp({ config, registry, now: () => NOW, hubs: opts.hubs }), reader };
}

describe('payload budget helpers', () => {
  it('counts nodes up to a limit, cuts text at a line break, walks paths', () => {
    expect(countNodes({ a: [1, 2, { b: 3 }] }, 100)).toBe(6);
    expect(countNodes(WIDE, 10)).toBe(11); // stops past the limit
    const text = 'x'.repeat(TEXT_BUDGET - 100) + '\n' + 'y'.repeat(500);
    expect(headEnd(text)).toBe(TEXT_BUDGET - 99);
    expect(headEnd('short')).toBe(5);
    expect(headEnd('z'.repeat(TEXT_BUDGET * 2))).toBe(TEXT_BUDGET); // no line break: hard cut
    expect(valueAt({ a: [{ b: 7 }] }, ['a', 0, 'b'])).toBe(7);
    expect(valueAt({ a: 1 }, ['__proto__'])).toBeUndefined();
    expect(valueAt([1], ['0'])).toBeUndefined(); // array index must be a number
    expect(parsePath('["a",0]')).toEqual(['a', 0]);
    expect(parsePath('{"a":1}')).toBeUndefined();
    expect(parsePath('[-1]')).toBeUndefined();
    expect(withinBudget(pj({ small: true }))).toBe(true);
    expect(withinBudget(pj(BIG_OUTPUT))).toBe(false);
  });
});

describe('JsonView child cap', () => {
  it('renders at most CHILD_CAP children per node and a lazy "Show N more" when the payload has a route', async () => {
    const html = await render(<JsonView value={WIDE} stateKey="k" src="/apps/demo/workflows/x/payload?of=output" />);
    expect(html.match(/<span class="j-num">/g)).toHaveLength(CHILD_CAP);
    expect(html).toContain('Show 100 more');
    expect(html).toContain('150 not shown');
    expect(html).toMatch(/<details class="j-more" data-component="lazy" data-keep-open="" data-key="k~more100" data-lazy-target="#jm-[0-9a-f]+">/);
    expect(html).toContain('view=more&amp;at=%5B%5D&amp;from=100&amp;sk=k');
    expect(html).toContain('class="lazy-fallback nojs-only j-more-btn"'); // no-JS: the whole value as text
    // The last shown child keeps its comma: more follow.
    expect(html).toMatch(/<span class="j-num">99<\/span><span class="j-punc">,<\/span>/);
  });

  it('renders everything without a route (gallery, dialogs)', async () => {
    const html = await render(<JsonView value={WIDE} stateKey="k" />);
    expect(html.match(/<span class="j-num">/g)).toHaveLength(250);
    expect(html).not.toContain('j-more');
  });
});

describe('PayloadView size budget', () => {
  const src = '/apps/demo/workflows/x/payload?of=output';
  it('renders a large value as plain text with the rest and the tree on request', async () => {
    const d = pj(BIG_OUTPUT);
    const html = await render(<PayloadView decoded={d} stateKey="wf-output" src={src} />);
    expect(html).toContain('<pre class="j-pre">[\n  {\n    &quot;id&quot;: 0,');
    expect(html).not.toContain('class="j-node"');
    expect(html).toMatch(/Show the remaining [\d.]+ kB/);
    expect(html).toContain('Open as tree');
    expect(html).toContain('view=tree');
    expect(html).toContain('data-copy-url="/apps/demo/workflows/x/payload?of=output&amp;view=text"'); // copy is fetched, not embedded
    expect(html).not.toContain('data-copy="');
    expect(html.length).toBeLessThan(TEXT_BUDGET * 1.6);
    expect(tags(html)).toBeLessThan(40);
  });

  it('keeps small values as trees, and large ones as trees when asked (Open as tree) or without a route', async () => {
    expect(await render(<PayloadView decoded={pj({ a: { b: 1 } })} stateKey="o" src={src} />)).toContain('class="j-node"');
    const tree = await render(<PayloadView decoded={pj(BIG_OUTPUT)} stateKey="o" src={src} tree />);
    expect(tree).toContain('class="j-node"');
    expect(tree).toContain('Show 100 more');
    expect(await render(<PayloadView decoded={pj(BIG_OUTPUT)} stateKey="o" />)).not.toContain('j-pre');
  });

  it('cuts long text values too', async () => {
    const html = await render(<PayloadView decoded={pj('line\n'.repeat(30_000))} stateKey="t" src={src} />);
    expect(html).toContain('class="j-pre"');
    expect(html).toContain('Show the remaining');
  });
});

describe('detail page: bounded HTML and lazy steps', () => {
  it('renders the large workflow small, with step bodies loading on open', async () => {
    const { app } = setup();
    const res = await app.request(`/apps/demo/workflows/${BIG_ID}`);
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html.length).toBeLessThan(150_000);
    expect(html).toContain('id="wf-output"');
    expect(html).toContain('Open as tree');
    // Steps: header rows only; the body loads from …/steps/N on first open (pulse.js lazy).
    expect(html).toMatch(/<details data-keep-open="" data-key="step-0" data-component="lazy" data-lazy-target="#step-pl-0">/);
    expect(html).toMatch(/<div class="step-payloads" id="step-pl-0" hx-preserve="" data-lazy-url="\/apps\/demo\/workflows\/[^"]+\/steps\/0">/);
    expect(html).toContain(`href="/apps/demo/workflows/${BIG_ID}?step=0#step-0"`); // no-JS fallback
  });

  it('renders failed steps open with their body inline', async () => {
    const { app, reader } = setup();
    const wf = (await reader.listWorkflows({}, undefined, 1000)).rows.find((w) => w.name === 'processOrder' && w.status === 'ERROR')!;
    const html = await (await app.request(`/apps/demo/workflows/${wf.id}`)).text();
    expect(html).toMatch(/<li class="step is-failed" id="step-2"><details data-keep-open="" data-key="step-2" open="">/);
    expect(html).toMatch(/id="step-pl-2" hx-preserve="" data-lazy-url="[^"]+" data-loaded="">/);
    expect(html).toContain('PaymentDeclinedError');
  });

  it('serves a step body to htmx and redirects a plain request to the page with that step open (no JS)', async () => {
    const { app } = setup();
    const body = await app.request(`/apps/demo/workflows/${BIG_ID}/steps/1`, hx());
    expect(body.status).toBe(200);
    expect(await body.text()).toContain('data-payload="step-1-out"');
    const plain = await app.request(`/apps/demo/workflows/${BIG_ID}/steps/1`);
    expect(plain.status).toBe(303);
    expect(plain.headers.get('Location')).toBe(`/apps/demo/workflows/${BIG_ID}?step=1#step-1`);
    const page = await (await app.request(`/apps/demo/workflows/${BIG_ID}?step=1`)).text();
    expect(page).toMatch(/data-key="step-1" open="">/);
    expect(page).toContain('data-payload="step-1-out"');
    expect((await app.request(`/apps/demo/workflows/${BIG_ID}/steps/99`, hx())).status).toBe(404);
  });

  it('payload route: slices, rest, tree, text, and refuses bad refs', async () => {
    const { app } = setup();
    const base = `/apps/demo/workflows/${BIG_ID}/payload`;
    const more = await (await app.request(`${base}?of=inputs&view=more&at=%5B0%5D&from=100&sk=wf-inputs.0&d=0&c=0`, hx())).text();
    expect(more.match(/<span class="j-num">/g)).toHaveLength(100);
    expect(more).toContain('<span class="j-num">100</span>');
    expect(more).not.toContain('<span class="j-num">99</span>');
    expect(more).toContain('Show 50 more');
    const text = await app.request(`${base}?of=output`);
    expect(text.headers.get('Content-Type')).toContain('text/plain');
    expect(JSON.parse(await text.text())).toHaveLength(2000);
    const rest = await (await app.request(`${base}?of=output&view=rest&from=10`, hx())).text();
    expect(rest.startsWith('<pre class="j-pre">')).toBe(true);
    const tree = await (await app.request(`${base}?of=output&view=tree&sk=wf-output&place=card&label=output`, hx())).text();
    expect(tree).toContain('class="j-node"');
    expect(tree).toMatch(/<span class="payload-tools" id="pt-[0-9a-f]+" data-component="json-tools" data-for="wf-output" hx-swap-oob="true">/);
    expect(tree).toContain('data-json="expand"');
    expect((await app.request(`${base}?of=nope`, hx())).status).toBe(404);
    expect((await app.request(`${base}?of=step&n=1&part=bogus`, hx())).status).toBe(404);
    expect((await app.request(`${base}?of=output&view=more&at=%5B%22x%22%5D&from=0`, hx())).status).toBe(404);
    expect((await app.request(`/apps/demo/workflows/nope/payload?of=output`)).status).toBe(404);
  });
});

describe('detail live refresh: only changed payload cards are re-sent', () => {
  it('splits the fingerprint into parts and keeps the cards whose part matches', () => {
    expect([...keptParts('m.i.o.e.s', 'M.i.o.E.s')]).toEqual(['inputs', 'output', 'messages']);
    expect(keptParts(undefined, 'a.b.c.d.e').size).toBe(0);
    expect(keptParts('old-single-part-fp', 'a.b.c.d.e').size).toBe(0);
  });

  it('sends kept cards as hx-preserve placeholders', async () => {
    const { app, reader } = setup();
    const wf = (await reader.listWorkflows({}, undefined, 1000)).rows.find((w) => w.status === 'PENDING' && w.name === 'processOrder')!;
    const url = `/apps/demo/workflows/${wf.id}`;
    const first = await (await app.request(url, hx('wf-live'))).text();
    const fp = /data-fp="([^"]+)"/.exec(first)![1]!;
    expect(fp.split('.')).toHaveLength(5);
    // The page shows an older main part (status etc.) but the same payloads.
    const [, ...rest] = fp.split('.');
    const res = await app.request(url, hx('wf-live', { 'HX-Pulse-FP': ['stale', ...rest].join('.') }));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('<section id="wf-inputs" class="card" hx-preserve=""></section>');
    expect(html).toContain('<section id="wf-output" class="card" hx-preserve=""></section>');
    expect(html).toContain('id="wf-summary"');
    expect(html.length).toBeLessThan(first.length);
    expect((await app.request(url, hx('wf-live', { 'HX-Pulse-FP': fp }))).status).toBe(204);
  });
});

describe('shared reads', () => {
  it('single-flights and reuses within the TTL under the same token; reloads on a new token; bypasses without one', async () => {
    let t = 0;
    const cache = new SharedReads({ ttlMs: 1000, now: () => t });
    let n = 0;
    const load = () => Promise.resolve(++n);
    const [a, b] = await Promise.all([cache.get('k', 'T1', load), cache.get('k', 'T1', load)]);
    expect([a, b]).toEqual([1, 1]);
    t = 999;
    expect(await cache.get('k', 'T1', load)).toBe(1);
    expect(await cache.get('k', 'T2', load)).toBe(2); // the token moved
    t = 2100;
    expect(await cache.get('k', 'T2', load)).toBe(3); // too old
    expect(await cache.get('k', undefined, load)).toBe(4); // nobody watching: no sharing
    expect(await cache.get('k', undefined, load)).toBe(5);
  });

  it('drops failures and stays bounded', async () => {
    const cache = new SharedReads({ maxEntries: 3 });
    await expect(cache.get('bad', 'T', () => Promise.reject(new Error('x')))).rejects.toThrow('x');
    expect(await cache.get('bad', 'T', () => Promise.resolve('ok'))).toBe('ok');
    for (let i = 0; i < 10; i++) await cache.get(`k${i}`, 'T', () => Promise.resolve(i));
    expect(cache.size).toBe(3);
  });

  it('keys filters at one-second resolution, order-insensitively', () => {
    expect(filterKey({ status: ['ERROR', 'SUCCESS'], createdFrom: 1_000_400 })).toBe(filterKey({ status: ['SUCCESS', 'ERROR'], createdFrom: 1_000_900 }));
    expect(filterKey({ createdFrom: 1_000_000 })).not.toBe(filterKey({ createdFrom: 1_001_000 }));
  });

  it('N viewers refreshing after one change cost one read per view', async () => {
    const hubs = new LiveHubs(() => reader, { intervalMs: 60_000 });
    const { app, reader } = setup({ hubs });
    // A connected viewer makes the hub check, which gives reads a change token to share under.
    const stop = hubs.get('demo').subscribe(() => {});
    await new Promise((r) => setTimeout(r, 20));
    expect(hubs.get('demo').token).toBeDefined();
    let calls = 0;
    const orig = reader.statusCounts.bind(reader);
    reader.statusCounts = (f) => (calls++, orig(f));
    await Promise.all(Array.from({ length: 20 }, () => app.request('/apps/demo/workflows', hx('counts'))));
    expect(calls).toBe(1);
    stop?.();
    hubs.closeAll();
  });
});

describe('semaphore', () => {
  it('runs at most N at once, in order', async () => {
    const limit = semaphore(2);
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        limit(async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise((r) => setTimeout(r, 5));
          order.push(i);
          active--;
        }),
      ),
    );
    expect(peak).toBe(2);
    expect(order).toEqual([0, 1, 2, 3, 4, 5]);
  });
});

describe('compression and static caching', () => {
  it('gzips pages and fragments, never the event stream', async () => {
    const { app } = setup();
    const page = await app.request('/apps/demo/workflows', { headers: { 'Accept-Encoding': 'gzip, br' } });
    expect(page.headers.get('Content-Encoding')).toBe('gzip');
    expect(page.headers.get('Vary')).toContain('Accept-Encoding');
    const frag = await app.request('/apps/demo/workflows', { headers: { 'Accept-Encoding': 'gzip', 'HX-Request': 'true', 'HX-Target': 'table' } });
    expect(frag.headers.get('Content-Encoding')).toBe('gzip');
    expect((await app.request('/apps/demo/workflows')).headers.get('Content-Encoding')).toBeNull(); // no Accept-Encoding
    const ac = new AbortController();
    const sse = await app.request('/apps/demo/events', { headers: { 'Accept-Encoding': 'gzip' }, signal: ac.signal });
    expect(sse.headers.get('Content-Type')).toContain('text/event-stream');
    expect(sse.headers.get('Content-Encoding')).toBeNull();
    ac.abort();
    await sse.body?.cancel().catch(() => {});
  });

  it('serves precompressed assets, answers If-None-Match with 304, versions font URLs', async () => {
    const { app } = setup();
    const br = await app.request('/static/pulse.css', { headers: { 'Accept-Encoding': 'gzip, deflate, br' } });
    expect(br.headers.get('Content-Encoding')).toBe('br');
    const etag = br.headers.get('ETag')!;
    expect(etag).toMatch(/^"[0-9a-f]{10}-br"$/);
    const again = await app.request('/static/pulse.css', { headers: { 'Accept-Encoding': 'br', 'If-None-Match': etag } });
    expect(again.status).toBe(304);
    expect(await again.text()).toBe('');
    const gz = await app.request('/static/pulse.css', { headers: { 'Accept-Encoding': 'gzip' } });
    expect(gz.headers.get('Content-Encoding')).toBe('gzip');
    const plain = await app.request('/static/pulse.css');
    expect(plain.headers.get('Content-Encoding')).toBeNull();
    const css = await plain.text();
    expect(css).toMatch(/url\('fonts\/geist-latin\.woff2\?v=[0-9a-f]{10}'\)/);
    const font = await app.request(`/static/${/url\('(fonts\/geist-latin\.woff2\?v=[0-9a-f]{10})'\)/.exec(css)![1]}`);
    expect(font.headers.get('Cache-Control')).toContain('immutable');
    const fontEtag = font.headers.get('ETag')!;
    expect((await app.request('/static/fonts/geist-latin.woff2', { headers: { 'If-None-Match': `W/${fontEtag}` } })).status).toBe(304);
    // The preload in the page uses the same versioned URL as the stylesheet.
    const page = await (await app.request('/apps/demo/workflows')).text();
    expect(page).toMatch(/<link rel="preload" href="\/static\/fonts\/geist-latin\.woff2\?v=[0-9a-f]{10}"/);
  });

  it('parses Accept-Encoding with q-values', () => {
    expect(acceptsEncoding('gzip, br;q=0', 'br')).toBe(false);
    expect(acceptsEncoding('gzip;q=0.5', 'gzip')).toBe(true);
    expect(acceptsEncoding('*', 'br')).toBe(true);
    expect(acceptsEncoding(undefined, 'gzip')).toBe(false);
  });
});

describe('queues live fragment', () => {
  it('answers 204 when only the clock moved, and ticks the waits in the page', async () => {
    const stats: QueueStats[] = [{ name: 'emails', enqueued: 3, delayed: 0, pending: 1, suspended: 0, oldestEnqueuedAt: NOW - 30_000 }];
    let clock = NOW;
    const reader = new FakeReader({ now: NOW });
    reader.queues = async () => stats;
    const config = { auth: { mode: 'none' }, actionsEnabled: false, pollIntervalS: 5, apps: [APP] } as unknown as Config;
    const app = createApp({ config, registry: new AppRegistry([APP], () => reader), now: () => clock });
    const first = await (await app.request('/apps/demo/queues', hx('queues-live'))).text();
    const fp = /data-fp="([^"]+)"/.exec(first)![1]!;
    expect(first).toContain(`data-component="live-duration" data-since="${NOW - 30_000}" data-verb="">30s</span>`);
    clock += 5_000;
    expect((await app.request('/apps/demo/queues', hx('queues-live', { 'HX-Pulse-FP': fp }))).status).toBe(204);
    // Crossing a health threshold (slow after 1m) is a change.
    clock += 40_000;
    expect((await app.request('/apps/demo/queues', hx('queues-live', { 'HX-Pulse-FP': fp }))).status).toBe(200);
  });
});

describe('Load more vs the live table refresh (P3-1)', () => {
  it('shares one request queue on #table: a click aborts the refresh, a refresh never starts during a click', async () => {
    const { app } = setup();
    const html = await (await app.request('/apps/demo/workflows?range=all')).text();
    expect(html).toMatch(/<span id="live" class="live" hx-get="[^"]+" hx-trigger="[^"]+" hx-target="#table" hx-swap="outerHTML" hx-sync="#table:abort"/);
    expect(html).toMatch(/<div id="more" class="table-foot">\s*<a [^>]*hx-sync="#table:replace"/);
    const cursor = /hx-get="([^"]*cursor=[^"]+)"/.exec(html)![1]!.replace(/&amp;/g, '&');
    const more = await (await app.request(cursor, hx('wf-rows'))).text();
    expect(more).toMatch(/<div id="more" class="table-foot" hx-swap-oob="true">\s*<a [^>]*hx-sync="#table:replace"/);
  });
});
