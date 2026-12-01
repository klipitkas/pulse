// Queues page: summary strip and one row per queue. Data: queuesViewModel(reader.queues()).
import type { AppInfo } from '../../registry.js';
import type { ViewError } from '../errors.js';
import { fingerprint } from '../fingerprint.js';
import type { QueueRow, QueuesViewModel } from '../viewmodels/index.js';
import { BarList, Meter } from '../charts/index.js';
import { Card, DataTable, EmptyState, ErrorPanel, Icon, LiveRegion, liveTrigger, PageHeader, QueueName, Shell, Stat, StatStrip, type Column, type ShellContext } from '../components/index.js';
import { listUrl } from '../query.js';

const THROTTLE = '2s';

/** A wait that keeps counting in the browser (pulse.js live-duration, no verb); `text` is now's value. */
function Wait(props: { since: number | null; text: string }) {
  if (props.since === null) return <>{props.text}</>;
  return (
    <span data-component="live-duration" data-since={String(props.since)} data-verb="">
      {props.text}
    </span>
  );
}
const HEALTH_LABEL = { ok: 'Healthy', warn: 'Slow', bad: 'Stuck' } as const;

function columns(app: AppInfo): Column<QueueRow>[] {
  const queueListUrl = (q: string) => listUrl(app, { range: 'all', queue: [q], status: ['ENQUEUED', 'PENDING'] });
  return [
    {
      key: 'name',
      header: 'Queue',
      cell: (r) => (
        <span class="queue-name">
          <a class="row-link" href={queueListUrl(r.name)} title={r.healthReason ?? `${HEALTH_LABEL[r.health]}: open its enqueued and running workflows`}>
            <QueueName name={r.name} />
          </a>
        </span>
      ),
    },
    { key: 'health', header: 'Health', title: (r) => r.healthReason ?? undefined, cell: (r) => (
        // Health is a shape plus plain text: amber stays the Enqueued status colour in this table.
        <span class={`health health-${r.health}`}>
          <Icon name={r.health === 'ok' ? 'check' : 'warning'} class="health-icon" />
          <span class="health-text">
            {r.healthWait ? (
              <>
                {r.healthWait.before}
                <Wait since={r.healthWait.since} text={(r.healthReason ?? '').slice(r.healthWait.before.length, (r.healthReason ?? '').length - r.healthWait.after.length)} />
                {r.healthWait.after}
              </>
            ) : (
              (r.healthReason ?? HEALTH_LABEL[r.health])
            )}
          </span>
        </span>
      ),
    },
    { key: 'enqueued', header: 'Enqueued', align: 'right', cell: (r) => <span class="num">{r.counts.enqueued}</span> },
    { key: 'delayed', header: 'Delayed', align: 'right', cell: (r) => <span class="num">{r.counts.delayed}</span> },
    {
      key: 'running',
      header: 'Running',
      align: 'right',
      title: (r) => r.utilisationText ?? undefined,
      cell: (r) =>
        r.concurrency && r.utilisation !== null ? (
          <span class="running-cell">
            <span class="num">{`${r.counts.pending} / ${r.concurrency}`}</span>
            <Meter value={r.utilisation} />
          </span>
        ) : (
          <span class="num">{r.counts.pending}</span>
        ),
    },
    { key: 'wait', header: 'Oldest wait', align: 'right', cell: (r) => <span class="num">{r.oldestWaitText ? <Wait since={r.waitSince} text={r.oldestWaitText} /> : '–'}</span> },
    { key: 'limits', header: 'Limits', title: (r) => r.limitsText, cell: (r) => <span class="muted">{r.limitsText}</span> },
  ];
}

export function QueuesLive(props: { app: AppInfo; vm: QueuesViewModel; url: string; fp?: string }) {
  const { vm } = props;
  const t = vm.totals;
  return (
    <LiveRegion id="queues-live" url={props.url} throttle={THROTTLE} fp={props.fp ?? fingerprint(vm)}>
      <Card id="queues-summary" title="Summary" actions={<span class="card-meta">{t.attentionText}</span>}>
        <StatStrip>
          <Stat label="Queues" value={t.queues} />
          <Stat label="Backlog" value={t.backlog} title="Enqueued + delayed" />
          <Stat label="Running" value={t.pending} />
          <Stat
            label="Oldest wait"
            valueText={t.oldest?.waitText ?? '–'}
            valueNode={t.oldest ? <Wait since={t.oldest.since} text={t.oldest.waitText} /> : undefined}
            title={t.oldest ? `on ${t.oldest.name}` : undefined}
          />
        </StatStrip>
      </Card>
      <Card id="queues-table" title="Queues" class="table-card">
        <DataTable
          columns={columns(props.app)}
          rows={vm.rows}
          label="Queues"
          class="queue-table"
          empty={<EmptyState inset title="No queues yet" text="Queues appear once a workflow has been enqueued on one." />}
        />
      </Card>
      {vm.showBacklog && (
        <Card id="queues-backlog" title="Backlog by queue">
          <div class="card-body">
            <BarList items={vm.backlogBars} label="Backlog by queue" emptyText="Nothing waiting" />
          </div>
        </Card>
      )}
    </LiveRegion>
  );
}

export function QueuesPage(props: { shell: ShellContext; app: AppInfo; url: string; fp?: string } & ({ vm: QueuesViewModel; error?: undefined } | { vm?: undefined; error: ViewError })) {
  const { app } = props;
  return (
    <Shell title={`Queues · ${app.name}`} ctx={props.shell} app={app} nav="queues" crumbs={[{ label: 'Queues' }]} live>
      <PageHeader title="Queues" sub="What is waiting, what is running, and whether anything is stuck." />
      {props.vm ? (
        <QueuesLive app={app} vm={props.vm} url={props.url} fp={props.fp} />
      ) : (
        <ErrorPanel id="queues-live" class="results" error={props.error} retryUrl={props.url} attrs={{ 'hx-get': props.url, 'hx-trigger': `every 15s, ${liveTrigger(THROTTLE)}`, 'hx-swap': 'outerHTML', 'data-poll': '', 'data-live': '' }} />
      )}
    </Shell>
  );
}
