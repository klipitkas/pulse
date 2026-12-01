// Overview page: tiles with sparklines, workflows over time by status, per-name table.
import type { AppInfo } from '../../registry.js';
import { FAILED_STATUSES, type OverviewRange } from '../../sysdb/types.js';
import { listUrl, toDatetimeLocal } from '../query.js';
import type { ViewError } from '../errors.js';
import { fingerprint } from '../fingerprint.js';
import { Legend, StackedBars, type StackBucket } from '../charts/index.js';
import { failureRateTone, type OverviewViewModel, type WorkflowNameRow } from '../viewmodels/index.js';
import { Card, DataTable, EmptyState, ErrorPanel, LiveRegion, liveTrigger, PageHeader, SegmentedControl, Shell, StatTile, type Column, type ShellContext } from '../components/index.js';

/** The adapter caches overview for 30 s, so refreshing more often than every 10 s buys nothing. */
const THROTTLE = '10s';


/** The workflow list for one chart bucket: its hour (or 6 hours) as a custom range. */
export function bucketHref(app: AppInfo, b: StackBucket): string {
  return listUrl(app, { range: 'custom', from: toDatetimeLocal(b.start), to: toDatetimeLocal(b.end) });
}

/** The tile's thresholds (failureRateTone) for each row: red above 10%, amber from 2%. */
const FAILURE_CLASS: Record<string, string> = { 'tone-error': ' is-bad', 'tone-warn': ' is-warn' };

function columns(app: AppInfo, range: OverviewRange): Column<WorkflowNameRow>[] {
  const href = (name: string) => listUrl(app, { range, name: [name] });
  return [
    {
      key: 'name',
      header: 'Workflow',
      title: (r) => r.name,
      cell: (r) => (
        <a class="row-link wf-name" href={href(r.name)}>
          {r.name}
        </a>
      ),
    },
    { key: 'count', header: 'Finished', align: 'right', cell: (r) => <span class="num">{r.countText}</span> },
    { key: 'failed', header: 'Failed', align: 'right', cell: (r) => <span class={`num${r.failed ? '' : ' muted'}`}>{r.failedText}</span> },
    {
      key: 'failure',
      header: 'Failure rate',
      align: 'right',
      // The rate leads to the failures themselves; it sits above the row link's overlay.
      cell: (r) => {
        const cls = `num${FAILURE_CLASS[failureRateTone(r.failureRate)] ?? ''}`;
        return r.failed ? (
          <a class={`cell-link ${cls}`} href={listUrl(app, { range, name: [r.name], status: [...FAILED_STATUSES] })} title={`Open the ${r.failedText} failed ${r.name} workflows`}>
            {r.failureRateText}
          </a>
        ) : (
          <span class={cls}>{r.failureRateText}</span>
        );
      },
    },
    { key: 'p50', header: 'p50', align: 'right', cell: (r) => <span class="num">{r.p50Text}</span> },
    { key: 'p95', header: 'p95', align: 'right', cell: (r) => <span class="num">{r.p95Text}</span> },
  ];
}

export function OverviewLive(props: { app: AppInfo; vm: OverviewViewModel; url: string; fp?: string }) {
  const { vm } = props;
  return (
    <LiveRegion id="overview-live" url={props.url} throttle={THROTTLE} fp={props.fp ?? fingerprint(vm)}>
      {/* The header always renders (range + comparison note), so a note appearing or going away never shifts the page. */}
      <Card id="overview-tiles" title={vm.rangeLabel} actions={<span class="card-meta">{vm.compareNote ?? (vm.tiles.some((t) => t.delta) ? `Compared with the previous ${vm.range}` : '')}</span>}>
        <div class="c-tiles">
          {vm.tiles.map((t) => (
            <StatTile tile={t} />
          ))}
        </div>
      </Card>
      <Card id="overview-chart" title={`Workflows ${vm.bucketLabel}`} actions={<Legend items={vm.legend} label="Status groups" />}>
        <div class="card-body">
          <StackedBars
            series={vm.chart.series}
            buckets={vm.chart.buckets}
            ticks={vm.chart.ticks}
            label={vm.chart.label}
            emptyText="No workflows were created in this range"
            hrefFor={(b) => bucketHref(props.app, b)}
            linkHint="Open the workflows created in this period"
          />
        </div>
      </Card>
      <Card id="overview-names" title="By workflow" class="table-card" actions={<span class="card-meta">finished, {vm.rangeLabel.toLowerCase()}, most failures first</span>}>
        <DataTable
          columns={columns(props.app, vm.range)}
          rows={vm.workflows}
          label="Finished workflows by name"
          class="names-table"
          empty={<EmptyState inset title="Nothing finished in this range" text="Durations and failure rates appear once workflows complete." />}
        />
      </Card>
    </LiveRegion>
  );
}

export function OverviewPage(props: { shell: ShellContext; app: AppInfo; range: OverviewRange; url: string; fp?: string } & ({ vm: OverviewViewModel; error?: undefined } | { vm?: undefined; error: ViewError })) {
  const { app } = props;
  return (
    <Shell title={`Overview · ${app.name}`} ctx={props.shell} app={app} nav="overview" crumbs={[{ label: 'Overview' }]} live>
      <form method="get" action={`/apps/${app.id}/overview`} hx-get={`/apps/${app.id}/overview`} hx-target="#overview-live" hx-swap="outerHTML" hx-push-url="true" hx-trigger="change">
        <PageHeader
          title="Overview"
          sub="Volume, failures and durations across every workflow."
          actions={<SegmentedControl name="range" legend="Range" value={props.range} options={[{ value: '24h', label: '24h' }, { value: '7d', label: '7d' }]} />}
        />
      </form>
      {props.vm ? (
        <OverviewLive app={app} vm={props.vm} url={props.url} fp={props.fp} />
      ) : (
        <ErrorPanel id="overview-live" class="results" error={props.error} retryUrl={props.url} attrs={{ 'hx-get': props.url, 'hx-trigger': `every 30s, ${liveTrigger(THROTTLE)}`, 'hx-swap': 'outerHTML', 'data-poll': '', 'data-live': '' }} />
      )}
    </Shell>
  );
}
