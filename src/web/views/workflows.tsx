// Workflow list page. Composes components only; no styling decisions live here.
import { KNOWN_STATUSES, isActive, type WorkflowRow } from '../../sysdb/types.js';
import type { AppInfo } from '../../registry.js';
import type { ViewError } from '../errors.js';
import { fingerprint } from '../fingerprint.js';
import { TIME_ZONE_LABEL, count, shortVersion } from '../format.js';
import { RANGES, RANGE_LABEL, hasFilters, listSearch, listUrl, toDatetimeLocal, toFilter, type ListQuery, type Range } from '../query.js';
import { STATUS_ORDER, statusMeta } from '../status.js';
import {
  Button,
  Card,
  DataRows,
  DataTable,
  DateRangePicker,
  customRangeLabel,
  Duration,
  EmptyState,
  ErrorPanel,
  INTERNAL_QUEUE,
  Icon,
  IdText,
  IdWithCopy,
  QueueName,
  LoadMore,
  MultiSelect,
  PageHeader,
  RelativeTime,
  SegmentedControl,
  Shell,
  Stat,
  StatStrip,
  StatusBadge,
  StatusDot,
  LIVE_TRIGGER,
  TextField,
  type Column,
  type ShellContext,
} from '../components/index.js';

export const PAGE_SIZE = 50;

export interface ListData {
  counts: Record<string, number>;
  rows: WorkflowRow[];
  next?: string;
}

export interface FilterOptions {
  name: string[];
  queue: string[];
  appVersion: string[];
  executor: string[];
}

interface Ctx {
  app: AppInfo;
  q: ListQuery;
  now: number;
  pollS: number;
}

const base = (app: AppInfo) => listUrl(app);
const firstPage = (ctx: Ctx) => `${base(ctx.app)}${listSearch({ ...ctx.q, cursor: undefined })}`;
/** P3-7: Custom opens on the active range (UTC, minute precision), so it's "adjust this". */
function prefill(q: ListQuery, now: number): { from: string; to: string } {
  if (q.range === 'custom') return { from: q.from ?? '', to: q.to ?? '' };
  const f = toFilter(q, now);
  return { from: f.createdFrom !== undefined ? toDatetimeLocal(f.createdFrom) : '', to: toDatetimeLocal(now) };
}

export const RANGE_SHORT: Record<Range, string> = {
  '1m': '1m',
  '5m': '5m',
  '15m': '15m',
  '1h': '1h',
  '24h': '24h',
  '7d': '7d',
  all: 'All',
  custom: 'Custom',
};

export { LIVE_TRIGGER };

// ---------------------------------------------------------------- counts strip

export function CountsCard(props: Ctx & { counts: Record<string, number>; fp?: string }) {
  const { app, q, counts } = props;
  const unknown = Object.keys(counts).filter((s) => !(KNOWN_STATUSES as readonly string[]).includes(s));
  const statuses: string[] = [...STATUS_ORDER, ...unknown.sort()];
  const total = Object.values(counts).reduce((a, b) => a + b, 0);
  const shown = q.status.length ? q.status.reduce((a, s) => a + (counts[s] ?? 0), 0) : total;
  return (
    <Card
      id="counts"
      title="Status"
      class="counts"
      attrs={{ 'hx-get': firstPage(props), 'hx-trigger': LIVE_TRIGGER, 'hx-swap': 'outerHTML', 'data-live': '', 'data-fp': props.fp ?? countsFingerprint(props) }}
      actions={
        <span class="card-meta num">
          {q.status.length ? `${count(shown)} of ${count(total)} workflows` : `${count(total)} workflows`} · {rangeText(q)}
        </span>
      }
    >
      <StatStrip bar={statuses.map((s) => ({ status: s, count: counts[s] ?? 0 }))} barLabel="Share of workflows by status">
        {statuses.map((s) => {
          const on = q.status.includes(s);
          const next = on ? q.status.filter((x) => x !== s) : [...q.status, s];
          const label = statusMeta(s).label;
          return (
            <Stat
              label={
                <>
                  <StatusDot status={s} />
                  {label}
                </>
              }
              value={counts[s] ?? 0}
              tone={statusMeta(s).tone}
              href={`${base(app)}${listSearch({ ...q, status: next, cursor: undefined })}`}
              pressed={on}
              dim={q.status.length > 0 && !on}
            />
          );
        })}
      </StatStrip>
    </Card>
  );
}

function rangeText(q: ListQuery): string {
  if (q.range !== 'custom') return RANGE_LABEL[q.range];
  if (q.from && q.to) return `${q.from.replace('T', ' ')} – ${q.to.replace('T', ' ')} ${TIME_ZONE_LABEL}`;
  if (q.from) return `Since ${q.from.replace('T', ' ')} ${TIME_ZONE_LABEL}`;
  if (q.to) return `Before ${q.to.replace('T', ' ')} ${TIME_ZONE_LABEL}`;
  return RANGE_LABEL.all;
}

// ---------------------------------------------------------------- table

const ACTIVE_VERB: Record<string, string> = { PENDING: 'running', ENQUEUED: 'queued', DELAYED: 'delayed', SUSPENDED: 'waiting' };

/**
 * Column order (user-approved): ID, status, name (+ class), created, duration, queue, executor,
 * version. The name cell holds the row's link, stretched over the whole row by CSS (.row-link).
 */
function columns(app: AppInfo, now: number): Column<WorkflowRow>[] {
  const opt = (v: string | undefined) => (v ? <IdText value={v} /> : <span class="muted">–</span>);
  return [
    {
      key: 'id',
      header: 'Workflow ID',
      cell: (r) => <IdWithCopy value={r.id} maxChars={24} narrowChars={14} copyLabel="Copy workflow ID (or press c on the row)" copyTabIndex={-1} />,
    },
    { key: 'status', header: 'Status', cell: (r) => <StatusBadge status={r.status} recoveryAttempts={r.recoveryAttempts} /> },
    {
      key: 'name',
      header: 'Name',
      title: (r) => (r.className ? `${r.className}.${r.name}` : r.name),
      cell: (r) => (
        // One line: name, then the class (muted) only when there is one. The class truncates first.
        <span class="name-line">
          <a class="row-link wf-name" href={`${base(app)}/${encodeURIComponent(r.id)}`}>
            {r.name}
          </a>
          {r.className ? <span class="wf-class">{r.className}</span> : null}
        </span>
      ),
    },
    { key: 'created', header: 'Created', align: 'right', cell: (r) => <RelativeTime ms={r.createdAt} now={now} /> },
    {
      key: 'duration',
      header: 'Duration',
      align: 'right',
      cell: (r) => {
        // DELAYED: count down to when it becomes runnable ("starts in 12s"), not time already waited.
        if (r.status === 'DELAYED' && r.delayUntil !== undefined) return <Duration until={r.delayUntil} now={now} />;
        if (isActive(r.status)) {
          const since = r.status === 'PENDING' ? (r.startedAt ?? r.createdAt) : r.createdAt;
          return <Duration since={since} verb={ACTIVE_VERB[r.status] ?? 'running'} now={now} />;
        }
        return <Duration ms={r.completedAt === undefined ? undefined : r.completedAt - (r.startedAt ?? r.createdAt)} />;
      },
    },
    { key: 'queue', header: 'Queue', cell: (r) => (r.queue ? <QueueName name={r.queue} /> : <span class="muted">–</span>) },
    { key: 'executor', header: 'Executor', cell: (r) => opt(r.executor) },
    { key: 'version', header: 'Version', cell: (r) => (r.appVersion ? <IdText value={r.appVersion} display={shortVersion(r.appVersion)} /> : <span class="muted">–</span>) },
  ];
}

/**
 * "Load more" and the table's live refresh share one request queue on #table (P3-1): a click aborts
 * an in-flight refresh, whose swap would otherwise replace the button and drop the loaded rows.
 */
const LOAD_MORE_SYNC = { 'hx-sync': '#table:replace' };

const nextUrl = (ctx: Ctx, next?: string) => (next ? `${base(ctx.app)}${listSearch({ ...ctx.q, cursor: next })}` : undefined);

/**
 * Live-update design: only the table's first page follows changes, through the badge in the card
 * header (it carries the hx-get + pulse:change trigger). Loading more rows swaps the badge
 * out-of-band for a "Paused" link, and an element that has left the DOM no longer reacts, so a
 * live update can never reset rows the user has paged in; returning to live is one click. We
 * chose this over a "N new workflows" pill because it needs no extra count query and no client
 * state, and the counts strip above keeps updating either way, so new arrivals stay visible.
 */
function FollowBadge(props: Ctx & { paused: boolean; oob?: boolean }) {
  if (props.paused) {
    return (
      <a id="live" class="live is-paused" href={firstPage(props)} hx-swap-oob={props.oob ? 'true' : undefined} title="Live updates are paused while older pages are loaded">
        <span class="live-dot" aria-hidden="true"></span>
        Paused · back to latest
      </a>
    );
  }
  return (
    // hx-sync: a live refresh yields to "Load more" (abort) and never starts while one is in flight.
    <span id="live" class="live" hx-get={firstPage(props)} hx-trigger={LIVE_TRIGGER} hx-target="#table" hx-swap="outerHTML" hx-sync="#table:abort" data-live="" title="New workflows appear at the top as they are recorded">
      {/* Both labels share one grid cell, so the badge keeps the width of the longer one. */}
      <span class="live-label">Following latest</span>
      <span class="live-label live-held" aria-hidden="true">
        <span class="live-dot" aria-hidden="true"></span>
        <span class="held-text">Held</span>
      </span>
    </span>
  );
}

/** The counts strip's data (the filter is part of it: the strip ignores status but shows the range). */
export const countsFingerprint = (props: { q: ListQuery; counts: Record<string, number> }): string => fingerprint([props.counts, props.q]);

/** What the table shows (row identity and state), not time-derived text. */
export function tableFingerprint(props: Ctx & { data: ListData }): string {
  return fingerprint([props.q, props.data.next, props.data.rows.map((r) => [r.id, r.status, r.completedAt, r.recoveryAttempts, r.queue])]);
}

/** P3-6: the two cheapest ways out first (widen the range, drop the most selective filter), then everything. */
function EmptyActions(props: { app: AppInfo; q: ListQuery }) {
  const { app, q } = props;
  const narrow = ['1m', '5m', '15m', '1h'].includes(q.range);
  const dropStatus = q.status.length === 1 ? q.status[0] : undefined;
  return (
    <span class="empty-actions">
      {narrow && (
        <Button variant="quiet" href={`${base(app)}${listSearch({ ...q, range: '24h', cursor: undefined })}`}>
          Widen to 24h
        </Button>
      )}
      {dropStatus && (
        <Button variant="quiet" href={`${base(app)}${listSearch({ ...q, status: [], cursor: undefined })}`}>
          Remove Status: {statusMeta(dropStatus).label}
        </Button>
      )}
      <Button variant="ghost" href={`${base(app)}?range=all`}>
        Show all time, no filters
      </Button>
    </span>
  );
}

export function TableCard(props: Ctx & { data: ListData; fp?: string }) {
  const { app, q, data, now } = props;
  const paused = Boolean(q.cursor);
  const filtered = hasFilters(q) || q.range !== 'all';
  return (
    <Card id="table" title="Workflows" class="table-card" attrs={{ 'data-hold': '', 'data-fp': props.fp ?? tableFingerprint(props) }} actions={<FollowBadge {...props} paused={paused} />}>
      <DataTable
        columns={columns(app, now)}
        rows={data.rows}
        label="Workflows"
        class="wf-table"
        bodyId="wf-rows"
        banner={
          paused && (
            <span class="end-note">
              Showing older workflows.{' '}
              <Button variant="quiet" class="btn-sm" href={firstPage(props)}>
                <Icon name="rerun" class="icon" /> Back to latest
              </Button>
            </span>
          )
        }
        footer={<LoadMore bodyId="wf-rows" nextUrl={nextUrl(props, data.next)} attrs={LOAD_MORE_SYNC} />}
        empty={
          <EmptyState
            inset
            title="No workflows match"
            text={
              filtered
                ? 'Nothing was created in this range with these filters. Widen the time range or clear a filter.'
                : 'This app has not run any workflows yet. They appear here as soon as DBOS records them.'
            }
            action={filtered && <EmptyActions app={app} q={q} />}
          />
        }
      />
    </Card>
  );
}

/** Response to "Load more": the next rows (appended to #wf-rows), a new footer and the paused badge (out of band). */
export function MoreRows(props: Ctx & { data: ListData }) {
  return (
    <>
      <DataRows columns={columns(props.app, props.now)} rows={props.data.rows} />
      {/* <template> keeps the out-of-band parts out of table-row parsing; htmx 2 processes OOB elements inside it. */}
      <template>
        <LoadMore bodyId="wf-rows" nextUrl={nextUrl(props, props.data.next)} oob={true} attrs={LOAD_MORE_SYNC} />
        <FollowBadge {...props} paused={true} oob={true} />
      </template>
    </>
  );
}

// ---------------------------------------------------------------- results region

export function Results(props: Ctx & { data: ListData }) {
  return (
    <div id="results" class="results">
      <CountsCard {...props} counts={props.data.counts} />
      <TableCard {...props} />
    </div>
  );
}

/** Error state for the results region; retries on its own (timer + live changes). */
export function ResultsError(props: Ctx & { error: ViewError }) {
  const self = firstPage(props);
  return (
    <ErrorPanel
      id="results"
      class="results"
      error={props.error}
      retryUrl={self}
      attrs={{
        'hx-get': self,
        'hx-trigger': `every ${Math.max(props.pollS * 3, 15)}s, ${LIVE_TRIGGER}`,
        'hx-target': '#results',
        'hx-swap': 'outerHTML',
        'data-poll': '',
        'data-live': '',
      }}
    />
  );
}

// ---------------------------------------------------------------- filters + page

const activeCount = (q: ListQuery) => q.status.length + q.name.length + q.queue.length + q.version.length + q.executor.length + (q.id ? 1 : 0);

/** Removable chips for the active filters (phones show them under the Filters button). */
function ActiveChips(props: { app: AppInfo; q: ListQuery }) {
  const { app, q } = props;
  const chips: { label: string; href: string }[] = [];
  const without = (patch: Partial<ListQuery>) => `${base(app)}${listSearch({ ...q, ...patch, cursor: undefined })}`;
  for (const s of q.status) chips.push({ label: statusMeta(s).label, href: without({ status: q.status.filter((x) => x !== s) }) });
  for (const [k, vals] of [['name', q.name], ['queue', q.queue], ['version', q.version], ['executor', q.executor]] as const)
    for (const v of vals) chips.push({ label: k === 'version' ? shortVersion(v) : v, href: without({ [k]: vals.filter((x) => x !== v) } as Partial<ListQuery>) });
  if (q.id) chips.push({ label: `ID ${q.id}…`, href: without({ id: undefined }) });
  if (chips.length === 0) return null;
  return (
    <ul class="filter-chips" aria-label="Active filters">
      {chips.map((c) => (
        <li>
          <a class="filter-chip" href={c.href} aria-label={`Remove filter ${c.label}`}>
            <span class="trunc-chip">{c.label}</span> <span aria-hidden="true">×</span>
          </a>
        </li>
      ))}
    </ul>
  );
}

function Filters(props: Ctx & { options: FilterOptions }) {
  const { app, q, options } = props;
  const url = base(app);
  const statuses = [...new Set<string>([...STATUS_ORDER, ...q.status])];
  const opts = (xs: string[]) => xs.map((v) => ({ value: v, label: v }));
  return (
    <form
      id="filters"
      class="filters"
      method="get"
      action={url}
      hx-get={url}
      hx-target="#results"
      hx-swap="outerHTML"
      hx-push-url="true"
      hx-trigger="submit, change"
      hx-sync="this:replace"
      data-hold-focus=""
      role="search"
    >
      <PageHeader
        title="Workflows"
        sub={`Every workflow DBOS has recorded for ${app.name}, newest first.`}
        actions={
          <SegmentedControl
            name="range"
            legend="Time range"
            value={q.range}
            options={RANGES.map((r) => {
              if (r !== 'custom') return { value: r, label: RANGE_SHORT[r] };
              const label = q.range === 'custom' ? customRangeLabel(q.from, q.to) : undefined;
              return {
                value: r,
                id: 'range-custom',
                label: label ?? RANGE_SHORT[r],
                defaultLabel: RANGE_SHORT[r],
                title: label ? `Custom range: ${label} ${TIME_ZONE_LABEL}` : 'Custom range',
                popover: <DateRangePicker from={q.from ?? prefill(q, props.now).from} to={q.to ?? prefill(q, props.now).to} />,
              };
            })}
          />
        }
      />
      {/* Phones: the filter bar becomes a bottom sheet behind this button; active filters show as chips. */}
      <div class="filters-mobile">
        <Button class="filters-toggle" attrs={{ 'data-component': 'sheet', 'aria-controls': 'filter-bar', 'aria-expanded': 'false' }}>
          Filters{activeCount(q) ? ` (${activeCount(q)})` : ''}
        </Button>
        <ActiveChips app={app} q={q} />
      </div>
      <div class="filter-bar" id="filter-bar" role="group" aria-label="Filters">
        <div class="sheet-head">
          <span class="sheet-title">Filters</span>
          <Button class="btn-sm" attrs={{ 'data-sheet-close': '' }}>
            Done
          </Button>
        </div>
        <MultiSelect name="status" label="Status" noun="statuses" statusDots options={statuses.map((v) => ({ value: v, label: statusMeta(v).label }))} selected={q.status} />
        <MultiSelect name="name" label="Name" noun="names" wide allowCustom options={opts(options.name)} selected={q.name} />
        <MultiSelect
          name="queue"
          label="Queue"
          noun="queues"
          mono
          allowCustom
          options={options.queue.map((v) => ({ value: v, label: v === INTERNAL_QUEUE ? 'internal' : v }))}
          selected={q.queue}
        />
        <MultiSelect name="version" label="Version" noun="versions" mono allowCustom options={options.appVersion.map((v) => ({ value: v, label: shortVersion(v) }))} selected={q.version} />
        <MultiSelect name="executor" label="Executor" noun="executors" mono allowCustom options={opts(options.executor)} selected={q.executor} />
        <TextField name="id" label="ID" type="search" value={q.id ?? ''} placeholder="Prefix" mono />
        {/* Both buttons always render (Reset is a link to the bare URL), so the bar never reflows. */}
        {/* Reset first: with JS, Apply (after it) is visually hidden and shows only on keyboard focus, as an overlay. */}
        <span class="filter-actions">
          <Button variant="ghost" href={url} class="btn-fixed">
            Reset
          </Button>
          <Button variant="primary" type="submit" class="btn-fixed btn-apply">
            Apply
          </Button>
        </span>
      </div>
    </form>
  );
}

export function WorkflowsPage(
  props: Ctx & { shell: ShellContext; options: FilterOptions } & ({ data: ListData; error?: undefined } | { data?: undefined; error: ViewError }),
) {
  const { app } = props;
  return (
    <Shell title={`Workflows · ${app.name}`} ctx={props.shell} app={app} nav="workflows" section="Workflows" live>
      <Filters {...props} />
      {props.data ? <Results {...props} data={props.data} /> : <ResultsError {...props} error={props.error} />}
    </Shell>
  );
}
