import { describe, expect, it, vi } from 'vitest';
import type { Child } from 'hono/jsx';
import type { WorkflowRow } from '../../sysdb/types.js';
import { RANGES } from '../query.js';
import { recoveries } from '../status.js';
import { RANGE_SHORT } from '../views/workflows.js';
import {
  Button,
  Card,
  CopyButton,
  DataRows,
  DataTable,
  DateRange,
  Duration,
  EmptyState,
  ErrorPanel,
  IdText,
  LiveIndicator,
  LoadMore,
  Mono,
  MultiSelect,
  PageHeader,
  RelativeTime,
  SegmentedControl,
  Shell,
  Stat,
  StatStrip,
  StatusBadge,
  StatusDot,
  TextField,
  type Column,
} from './index.js';

const XSS = '<script>alert("x")</script>';
const render = async (node: Child) => String(await (node as { toString(): string | Promise<string> }).toString());

/** Shared contract: no inline styles, no inline scripts, no raw user markup. */
function clean(html: string) {
  expect(html).not.toMatch(/\sstyle=/i);
  expect(html).not.toMatch(/<script(?![^>]*\ssrc=)[^>]*>/i);
  expect(html).not.toContain('<script>alert');
}

describe('StatusDot / StatusBadge', () => {
  it('maps statuses to tones and hides the dot from AT', async () => {
    const dot = await render(<StatusDot status="ERROR" />);
    expect(dot).toBe('<span class="dot tone-error" aria-hidden="true"></span>');
    expect(await render(<StatusDot status="BRAND_NEW" />)).toContain('tone-unknown');
  });
  it('labels, recovery chip, escaping', async () => {
    const html = await render(<StatusBadge status="MAX_RECOVERY_ATTEMPTS_EXCEEDED" recoveryAttempts={3} />);
    expect(html).toContain('Max recovery');
    expect(html).toContain('title="Recovered 2 times after a crash or restart (recovery_attempts = 3)"');
    expect(html).toContain('class="recov num is-severe"');
    expect(html).toContain('↻2');
    expect(await render(<StatusBadge status={XSS} />)).toContain('&lt;script&gt;');
    // A normal first run has recovery_attempts = 1: no chip, but the slot is still reserved.
    const plain = await render(<StatusBadge status="SUCCESS" recoveryAttempts={1} />);
    expect(plain).not.toContain('recov');
    expect(plain).toContain('<span class="status-chip"></span>');
    expect(await render(<StatusBadge status="PENDING" recoveryAttempts={2} />)).toContain('title="Recovered 1 time after a crash or restart (recovery_attempts = 2)"');
    clean(html);
  });
});

describe('recoveries()', () => {
  it('counts recoveries, not executions', () => {
    expect([0, 1, 2, 5].map(recoveries)).toEqual([0, 0, 1, 4]);
  });
});

describe('Button', () => {
  it('renders variants as buttons or links', async () => {
    expect(await render(<Button variant="primary" type="submit">Apply</Button>)).toContain('<button class="btn btn-primary" type="submit"');
    const link = await render(<Button href="/x?a=1&b=2">Go</Button>);
    expect(link).toContain('<a class="btn btn-quiet" href="/x?a=1&amp;b=2"');
    expect(await render(<Button variant="link">Clear</Button>)).toContain('class="link-btn"');
    expect(await render(<Button disabled>X</Button>)).toContain('disabled=""');
    expect(await render(<Button loading>X</Button>)).toContain('class="spinner"');
    expect(await render(<Button attrs={{ 'hx-get': '/a' }}>X</Button>)).toContain('hx-get="/a"');
    clean(await render(<Button>{XSS}</Button>));
  });
});

describe('Card / PageHeader', () => {
  it('labels the section by its title and passes attrs', async () => {
    const html = await render(
      <Card id="c1" title="Status" actions={<span>meta</span>} attrs={{ 'hx-trigger': 'pulse:change' }}>
        body
      </Card>,
    );
    expect(html).toContain('<section id="c1" class="card" aria-labelledby="c1-title" hx-trigger="pulse:change">');
    expect(html).toContain('<h2 id="c1-title" class="card-title">Status</h2>');
    expect(await render(<PageHeader title={XSS} sub="s" />)).toContain('<h1>&lt;script&gt;');
  });
});

describe('StatStrip / Stat', () => {
  it('toggle stats carry aria-pressed and state classes; bar is SVG', async () => {
    const html = await render(
      <StatStrip bar={[{ status: 'SUCCESS', count: 3 }, { status: 'ERROR', count: 1 }]} barLabel="Share">
        <Stat label="Error" value={1234} tone="error" href="?s=1" pressed />
        <Stat label="Zero" value={0} dim />
      </StatStrip>,
    );
    expect(html).toContain('aria-pressed="true"');
    expect(html).toContain('class="stat is-on tone-error"');
    expect(html).toContain('1,234');
    expect(html).toContain('class="stat is-zero is-dim"');
    expect(html).toMatch(/<svg class="dist"[^>]*role="img" aria-label="Share"/);
    expect(html).toContain('width="750.00"');
    clean(html);
  });
});

describe('SegmentedControl', () => {
  it('is a radio group with a legend and the data-component hook', async () => {
    const html = await render(<SegmentedControl name="range" legend="Time range" value="24h" options={[{ value: '1h', label: '1hr' }, { value: '24h', label: '24h' }]} />);
    expect(html).toContain('<fieldset class="segmented" data-component="segmented"><legend class="sr-only">Time range</legend>');
    expect(html).toContain('<input type="radio" name="range" value="24h" checked=""/>');
    clean(html);
  });
  it('time range: eight options in order', async () => {
    const html = await render(<SegmentedControl name="range" legend="Time range" value="24h" options={RANGES.map((r) => ({ value: r, label: RANGE_SHORT[r] }))} />);
    const labels = [...html.matchAll(/<span>([^<]+)<\/span>/g)].map((m) => m[1]);
    expect(labels).toEqual(['1m', '5m', '15m', '1h', '24h', '7d', 'All', 'Custom']);
  });
});

describe('MultiSelect', () => {
  const opts = ['b', 'a', XSS].map((v) => ({ value: v, label: v }));
  it('is a details popover with listbox semantics and named checkboxes', async () => {
    const html = await render(<MultiSelect name="queue" label="Queue" noun="queues" options={opts} selected={['a']} mono allowCustom />);
    expect(html).toContain('data-component="multiselect"');
    expect(html).toContain('aria-haspopup="listbox"');
    expect(html).toContain('role="listbox" aria-multiselectable="true"');
    expect(html).toContain('role="option"');
    expect(html).toContain('<input type="checkbox" name="queue" value="a" checked=""');
    expect(html).toContain('class="ms-add"');
    clean(html);
    expect(html).toContain('&lt;script&gt;');
  });
  it('pins selected values first, including ones missing from the list', async () => {
    const html = await render(<MultiSelect name="name" label="Name" noun="names" options={opts} selected={['zzz', 'a']} />);
    const values = [...html.matchAll(/name="name" value="([^"]+)"/g)].map((m) => m[1]);
    expect(values.slice(0, 2)).toEqual(['zzz', 'a']);
    expect(html).toContain('<span class="ms-value-text">zzz</span>'); // first value…
    expect(html).toContain('<span class="ms-more num">+1</span>'); // …plus a fixed "+N" chip
  });
  it('shows the empty state and the capped hint', async () => {
    expect(await render(<MultiSelect name="v" label="Version" noun="versions" options={[]} selected={[]} />)).toContain('No versions recorded yet');
    const many = Array.from({ length: 200 }, (_, i) => ({ value: `v${i}`, label: `v${i}` }));
    expect(await render(<MultiSelect name="v" label="Version" noun="versions" options={many} selected={[]} allowCustom />)).toContain('Showing the 200 most recent');
  });
});

describe('TextField / DateRange', () => {
  it('search fields are clearable; the × is hidden when empty', async () => {
    const empty = await render(<TextField name="id" label="ID" type="search" value="" />);
    expect(empty).toContain('data-component="text-field"');
    expect(empty).toContain('aria-label="Clear ID" hidden=""');
    const full = await render(<TextField name="id" label="ID" type="search" value={XSS} />);
    expect(full).not.toContain('hidden=""');
    clean(full);
  });
  it('date range renders two datetime-local fields', async () => {
    const html = await render(<DateRange from={{ name: 'from', value: '2026-01-01T00:00' }} to={{ name: 'to', value: '' }} />);
    expect(html.match(/type="datetime-local"/g)).toHaveLength(2);
    expect(html).not.toContain('data-component="text-field"');
  });
});

describe('DataTable', () => {
  const rows = [{ id: XSS, n: 1 }];
  const cols: Column<(typeof rows)[number]>[] = [
    { key: 'id', header: 'ID', cell: (r) => r.id, title: (r) => r.id },
    { key: 'n', header: 'N', align: 'right', cell: (r) => r.n },
  ];
  it('renders headers, column classes, escaped cells and the footer slot', async () => {
    const html = await render(<DataTable columns={cols} rows={rows} label="T" empty="none" bodyId="t-rows" footer={<LoadMore bodyId="t-rows" nextUrl="/next?c=1" />} />);
    expect(html).toContain('<th scope="col" class="col-id">ID</th>');
    expect(html).toContain('class="col-n align-right"');
    expect(html).toContain('aria-label="T"');
    expect(html).toContain('hx-get="/next?c=1"');
    expect(html).toContain('<tbody id="t-rows">');
    expect(html).toContain('hx-target="#t-rows" hx-swap="beforeend"');
    expect(html).not.toContain('colspan'); // notes live outside the table
    clean(html);
  });
  it('renders the empty slot with zero rows, and bare rows for fragments', async () => {
    expect(await render(<DataTable columns={cols} rows={[]} label="T" empty={<EmptyState inset title="Nothing" />} />)).toContain('Nothing');
    expect((await render(<DataRows columns={cols} rows={rows} />)).startsWith('<tr>')).toBe(true);
    expect(await render(<LoadMore bodyId="t-rows" />)).toBe('');
    expect(await render(<LoadMore bodyId="t-rows" oob />)).toContain('hx-swap-oob="delete"');
    expect(await render(<LoadMore bodyId="t-rows" nextUrl="/n" oob />)).toContain('id="more" class="table-foot" hx-swap-oob="true"');
  });
});

describe('EmptyState / ErrorPanel', () => {
  it('empty state is a status region', async () => {
    const html = await render(<EmptyState title={XSS} text="t" />);
    expect(html).toContain('role="status"');
    clean(html);
  });
  it('error panel: alert role, retry for transient errors only', async () => {
    const failed = await render(<ErrorPanel error={{ kind: 'unreachable', title: "Can't reach", detail: 'd' }} retryUrl="/r" attrs={{ 'hx-get': '/r' }} />);
    expect(failed).toContain('role="alert"');
    expect(failed).toContain('Retry now');
    expect(failed).toContain('hx-get="/r"');
    const unsupported = await render(<ErrorPanel error={{ kind: 'unsupported', title: 'Old', detail: XSS }} retryUrl="/r" attrs={{ 'hx-get': '/r' }} />);
    expect(unsupported).not.toContain('Retry now');
    expect(unsupported).not.toContain('hx-get');
    clean(unsupported);
  });
});

describe('time, ids, copy', () => {
  const now = Date.UTC(2026, 11, 1, 12);
  it('RelativeTime has the hook, ISO datetime and UTC title', async () => {
    const html = await render(<RelativeTime ms={now - 180_000} now={now} />);
    expect(html).toContain('data-component="relative-time"');
    expect(html).toContain('datetime="2026-12-01T11:57:00.000Z"');
    expect(html).toContain('title="2026-12-01 11:57:00 UTC"');
    expect(html).toContain('3m ago');
  });
  it('Duration: finished, live and unknown', async () => {
    expect(await render(<Duration ms={4200} />)).toContain('4.2s');
    const live = await render(<Duration since={now - 65_000} now={now} verb="queued" />);
    expect(live).toContain('data-component="live-duration"');
    expect(live).toContain('queued 1m 5s');
    expect(await render(<Duration />)).toContain('—');
    const soon = await render(<Duration until={now + 58_000} now={now} />);
    expect(soon).toContain('starts in 58s');
    expect(soon).toContain(`data-until="${now + 58_000}"`);
    expect(soon).toContain('title="Becomes runnable at 2026-12-01 12:00:58 UTC"');
    expect(await render(<Duration until={now - 1000} now={now} />)).toContain('>due<');
  });
  it('IdText puts the full value in title; Mono escapes', async () => {
    expect(await render(<IdText value={XSS} href="/w/1" />)).toMatch(/<a class="id-text mono id-link" href="\/w\/1" title="&lt;script&gt;/);
    clean(await render(<Mono>{XSS}</Mono>));
  });
  it('CopyButton carries the value and an accessible label', async () => {
    const html = await render(<CopyButton value={XSS} label="Copy ID" />);
    expect(html).toContain('data-component="copy"');
    expect(html).toContain('aria-label="Copy ID"');
    expect(html).toContain('data-copy="&lt;script&gt;');
    expect(html).toContain('aria-live="polite"');
  });
});

describe('LiveIndicator / Shell', () => {
  it('live indicator: behaviour hook vs static gallery state', async () => {
    const live = await render(<LiveIndicator eventsUrl="/apps/a/events" pollS={5} />);
    expect(live).toContain('data-component="live"');
    expect(live).toContain('data-events="/apps/a/events"');
    expect(live).toContain('role="status"');
    expect(await render(<LiveIndicator state="paused" />)).not.toContain('data-component');
  });
  it('shell: app switcher, current app, nav, read-only footer, no inline code', async () => {
    const html = await render(
      <Shell title="T" ctx={{ apps: [{ id: 'a', name: XSS }], actionsEnabled: false, pollIntervalS: 5 }} app={{ id: 'a', name: XSS }} nav="workflows" section="Workflows" live>
        x
      </Shell>,
    );
    expect(html).toContain('aria-current="true"');
    expect(html).toContain('aria-current="page"');
    expect(html).toContain('Read-only');
    expect(html).toContain('data-component="live"');
    clean(html);
  });
});

describe('workflow table columns', () => {
  it('render through the DataTable with escaped values', async () => {
    const { TableCard } = await import('../views/workflows.js');
    const row: WorkflowRow = { id: 'w1', status: 'PENDING', name: XSS, createdAt: 1, recoveryAttempts: 0 };
    const q = { status: [], name: [], queue: [], version: [], executor: [], range: '24h' as const };
    const html = await render(<TableCard app={{ id: 'a', name: 'A' }} q={q} now={61_000} pollS={5} data={{ counts: {}, rows: [row] }} />);
    expect(html).toContain('running 1m 0s');
    const headers = [...html.matchAll(/<th scope="col" class="col-([a-z]+)/g)].map((m) => m[1]);
    expect(headers).toEqual(['id', 'status', 'name', 'created', 'duration', 'queue', 'executor', 'version']);
    // One link per row (the stretched name link) and an always-present copy button for the ID.
    expect(html.match(/class="row-link wf-name"/g)).toHaveLength(1);
    expect(html).toContain('data-copy="w1"');
    clean(html);
  });
});

describe('follow badge', () => {
  it('carries both labels in one cell so holding never changes its width', async () => {
    const { TableCard } = await import('../views/workflows.js');
    const q = { status: [], name: [], queue: [], version: [], executor: [], range: '24h' as const };
    const html = await render(<TableCard app={{ id: 'a', name: 'A' }} q={q} now={0} pollS={5} data={{ counts: {}, rows: [] }} />);
    expect(html).toMatch(/<span id="live" class="live"[^>]*data-live=""[^>]*><span class="live-label">Following latest<\/span><span class="live-label live-held" aria-hidden="true"><span class="live-dot" aria-hidden="true"><\/span><span class="held-text">Held<\/span><\/span>/);
  });
});

describe('error summaries', () => {
  it('describes AggregateError ECONNREFUSED without secrets and rate-limits repeats', async () => {
    const { summarizeError, logRateLimited } = await import('../errors.js');
    const inner = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5433'), { code: 'ECONNREFUSED' });
    const agg = Object.assign(new AggregateError([inner], ''), { code: 'ECONNREFUSED' });
    expect(summarizeError(agg)).toBe('AggregateError ECONNREFUSED: connect ECONNREFUSED 127.0.0.1:5433');
    expect(summarizeError(new Error('bad postgres://u:secret@h/db'))).not.toContain('secret');
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    logRateLimited('t', 'same', 0);
    logRateLimited('t', 'same', 1000);
    logRateLimited('t', 'same', 2000);
    logRateLimited('t', 'same', 31_000);
    expect(spy).toHaveBeenCalledTimes(2);
    expect(String(spy.mock.calls[1]?.[0])).toContain('repeated 2×');
    spy.mockRestore();
  });
});

describe('single-select, step strip, callout, groups', () => {
  it('MultiSelect single mode: radios, check marks, no multiselectable, noscript select, root attrs', async () => {
    const { MultiSelect } = await import('./index.js');
    const html = await render(
      <MultiSelect mode="single" name="step" label="Step" noun="steps" selected={['1']} attrs={{ 'hx-get': '/p', 'hx-trigger': 'change' }} options={[{ value: '0', prefix: '0', label: 'load' }, { value: '1', prefix: '1', label: 'charge', tone: 'error', tag: '(failed)' }]} />,
    );
    expect(html).toContain('data-single=""');
    expect(html).toContain('hx-trigger="change"');
    expect(html).toContain('<input type="radio" name="step" value="1" checked=""');
    expect(html).toContain('class="icon ms-check"');
    expect(html).not.toContain('aria-multiselectable');
    expect(html).not.toContain('ms-clear');
    expect(html).toContain('<span class="ms-value-text">1 · charge</span>');
    expect(html).toContain('<span class="ms-more num" hidden="">+0</span>'); // single mode never shows +N
    expect(html).toContain('data-search="1 charge (failed)"');
    expect(html).toMatch(/<noscript>[\s\S]*<select name="step"/);
  });

  it('StatusBadge inline has no reserved chip slot', async () => {
    expect(await render(<StatusBadge status="SUCCESS" layout="inline" />)).not.toContain('status-chip');
    expect(await render(<StatusBadge status="SUCCESS" />)).toContain('status-chip');
  });

  it('collapses long same-fate runs in the step strip', async () => {
    const { collapseSteps, StepStrip } = await import('./index.js');
    const steps = Array.from({ length: 40 }, (_, i) => ({ functionId: i, name: `s${i}`, fate: (i < 30 ? 'reused' : 'rerun') as 'reused' | 'rerun' }));
    const items = collapseSteps(steps);
    expect(items.length).toBeLessThan(15);
    expect(items.some((i) => i.kind === 'gap')).toBe(true);
    const html = await render(<StepStrip steps={steps.slice(0, 3)} summary="2 reused" />);
    expect(html).toContain('step-chip fate-reused');
  });

  it('Callout: tone icon, no left rule markup', async () => {
    const { Callout } = await import('./index.js');
    const html = await render(<Callout tone="warn" title="Careful">text</Callout>);
    expect(html).toContain('class="callout callout-warn"');
    expect(html).toContain('callout-icon');
  });

  it('summary groups hide empty/default fields and reserve Completed for active workflows', async () => {
    const { summaryGroups } = await import('../views/workflow.js');
    const base = { id: 'w', name: 'n', createdAt: 1000, recoveryAttempts: 1, inputs: { text: null, serialization: null }, output: { text: null, serialization: null }, error: { text: null, serialization: null } };
    const labels = (wf: object) => summaryGroups({ id: 'a', name: 'A' }, wf as never, 5000).map((g) => `${g.title}:${g.items.map((i) => i.label).join(',')}`);
    expect(labels({ ...base, status: 'PENDING', priority: 0 })).toEqual(['Identity:Workflow ID', 'Timing:Created,Completed,Duration', 'Execution:Queue']);
    expect(labels({ ...base, status: 'SUCCESS', completedAt: 3000, queue: 'q', priority: 0, recoveryAttempts: 3, parentId: 'p' })).toEqual([
      'Identity:Workflow ID,Parent',
      'Timing:Created,Completed,Duration',
      'Execution:Queue,Recoveries,Priority',
    ]);
  });
});

describe('single-select option grid', () => {
  it('step rows: no status dot, fixed slots, failed note in the error tone', async () => {
    const { MultiSelect } = await import('./index.js');
    const html = await render(
      <MultiSelect mode="single" name="startStep" label="Step" noun="steps" selected={['0']} options={[{ value: '0', prefix: '0', label: 'load' }, { value: '1', prefix: '1', label: 'charge', tag: '(failed)', tagTone: 'error' }]} />,
    );
    expect(html).not.toMatch(/class="dot /);
    expect(html.match(/class="ms-prefix mono"/g)).toHaveLength(2);
    expect(html.match(/class="ms-tag/g)).toHaveLength(2); // note column reserved on every row
    expect(html).toContain('<span class="ms-tag tone-text-error">(failed)</span>');
    expect(html).toContain('<span class="ms-value-text">0 · load</span>');
  });
});

describe('HiddenPayload and Badge (permissions)', () => {
  it('HiddenPayload: lock + text, a labelled note, no data, copy or links', async () => {
    const { HiddenPayload } = await import('./index.js');
    const html = await render(<HiddenPayload what="Inputs" />);
    expect(html).toContain('class="payload payload-hidden"');
    expect(html).toContain('role="note"');
    expect(html).toContain('aria-label="Inputs: Hidden by your permissions"');
    expect(html).toContain('<span>Hidden by your permissions</span>');
    expect(html).not.toMatch(/data-copy|href=|hx-|\sstyle=/);
    expect(await render(<HiddenPayload error />)).toContain('payload-hidden is-error');
  });

  it('PayloadView, PayloadTools and ErrorView render the placeholder while payloads are hidden', async () => {
    const { withPayloadAccess } = await import('../../authz/hide.js');
    const { decodeError, decodePayload } = await import('../../decode/index.js');
    const { ErrorView, PayloadTools, PayloadView } = await import('./index.js');
    const d = decodePayload({ text: '{"secret":"s3cr3t-value"}', serialization: 'portable_json' });
    const err = decodeError({ text: '{"name":"Boom","message":"s3cr3t-error"}', serialization: 'portable_json' });
    const shown = await render(<PayloadView decoded={d} stateKey="k" />);
    expect(shown).toContain('s3cr3t-value');
    const hidden = await withPayloadAccess(true, () =>
      render(
        <>
          <PayloadView decoded={d} stateKey="k" />
          <PayloadTools decoded={d} stateKey="k" />
          <ErrorView decoded={err} stateKey="e" summary />
        </>,
      ),
    );
    expect(hidden).not.toContain('s3cr3t');
    expect(hidden).not.toContain('Boom');
    expect(hidden.match(/Hidden by your permissions<\/span>/g)).toHaveLength(2);
  });

  it('Badge: tone class, dot or icon, escaped label', async () => {
    const { Badge } = await import('./index.js');
    expect(await render(<Badge tone="accent" icon="shield">Admin</Badge>)).toMatch(/^<span class="badge tone-accent"><svg class="icon badge-icon"[^]*<span class="badge-label">Admin<\/span><\/span>$/);
    expect(await render(<Badge tone="error" dot>Disabled</Badge>)).toContain('<span class="dot" aria-hidden="true"></span>');
    expect(await render(<Badge>{'<b>'}</Badge>)).toContain('tone-neutral');
    expect(await render(<Badge>{'<b>'}</Badge>)).toContain('&lt;b&gt;');
  });
});
