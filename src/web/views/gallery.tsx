// Component gallery (/_components, PULSE_DEV=1 with the fake reader only): every component in
// every state, as the visual regression reference. Hover/focus can't be forced server-side; their
// captions say what to try.
import type { Child } from 'hono/jsx';
import type { WorkflowRow } from '../../sysdb/types.js';
import { KNOWN_STATUSES } from '../../sysdb/types.js';
import { statusMeta } from '../status.js';
import { decodeError, decodePayload } from '../../decode/index.js';
import { ChartsPreview } from '../charts/preview.js';
import { RANGES } from '../query.js';
import { RANGE_SHORT } from './workflows.js';
import {
  Button,
  Callout,
  DetailsButton,
  DetailsDialog,
  ErrorView,
  PayloadView,
  Card,
  CopyButton,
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
  StepStrip,
  TextField,
  type Column,
  type ShellContext,
  Badge,
  HiddenPayload,
} from '../components/index.js';

function Section(props: { title: string; note?: string; children: Child }) {
  return (
    <section class="gallery-section">
      <h2 class="gallery-title">{props.title}</h2>
      {props.note && <p class="gallery-note">{props.note}</p>}
      <div class="gallery-row">{props.children}</div>
    </section>
  );
}

function Item(props: { label: string; children: Child; wide?: boolean }) {
  return (
    <figure class={`gallery-item${props.wide ? ' gallery-wide' : ''}`}>
      <div class="gallery-demo">{props.children}</div>
      <figcaption>{props.label}</figcaption>
    </figure>
  );
}

const pj = (v: unknown) => decodePayload({ text: JSON.stringify(v), serialization: 'portable_json' });
const errOf = (v: unknown) => decodeError({ text: JSON.stringify(v), serialization: 'portable_json' });
const STACK = [
  'PaymentError: Card was declined (insufficient_funds)',
  '    at chargeCard (/app/src/payments.ts:88:15)',
  '    at async DBOS.runStep (/app/node_modules/@dbos-inc/dbos-sdk/dist/src/dbos.js:1201:20)',
  '    at async DBOSExecutor.runStepTempl (/app/node_modules/@dbos-inc/dbos-sdk/dist/src/dbos-executor.js:900:5)',
  '    at async node:internal/process/task_queues:95:5',
  '    at async processOrder (/app/src/workflows/order.ts:42:3)',
].join('\n');
const LLM = 'The three vendors differ mainly in how they price overage.\n\nVendor A bills per 1,000 requests with a monthly floor; Vendor B uses committed-use tiers; Vendor C is flat-rate but throttles.\n\nFor our traffic profile Vendor B is cheapest on average but worst in a launch month. Recommendation: Vendor A with a negotiated floor.\n\n- Pricing pages captured 2026-11-30\n- Internal traffic export\n- Launch calendar 2027\n- Finance sign-off pending\n- Legal review of terms\n- Revisit in six months';
const LONG = 'com.example.billing.InvoiceReconciliationWorkflow.reconcileOutstandingInvoicesForEnterpriseCustomers';

export function GalleryPage(props: { shell: ShellContext; now: number }) {
  const now = props.now;
  const statuses = [...KNOWN_STATUSES, 'SOMETHING_NEW'];
  const rows: WorkflowRow[] = [
    { id: '7c1e2b9a-4d3f-4a8e-9b0c-1f2e3d4c5b6a', status: 'SUCCESS', name: 'processOrder', className: 'OrderWorkflows', queue: 'payments', appVersion: '5f2c9a1e4b7d0c38', executor: 'worker-7f2a', createdAt: now - 95_000, startedAt: now - 95_000, completedAt: now - 93_200, recoveryAttempts: 0 },
    { id: 'a91d3e07-c6b2-45f8-8e1a-0c7be42d91a6', status: 'PENDING', name: LONG, queue: '_dbos_internal_queue', createdAt: now - 250_000, startedAt: now - 240_000, recoveryAttempts: 3 },
    { id: '0c7be42d-91a6-4f3e-95aa-c6b25f84a91d', status: 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', name: '<script>alert(1)</script>', createdAt: now - 3 * 86_400_000, recoveryAttempts: 101 },
  ];
  const cols: Column<WorkflowRow>[] = [
    { key: 'status', header: 'Status', cell: (r) => <StatusBadge status={r.status} recoveryAttempts={r.recoveryAttempts} /> },
    { key: 'id', header: 'Workflow ID', cell: (r) => <IdText value={r.id} href="#" /> },
    { key: 'name', header: 'Name', title: (r) => r.name, cell: (r) => r.name },
    { key: 'queue', header: 'Queue', cell: (r) => (r.queue ? <IdText value={r.queue} /> : <span class="muted">—</span>) },
    { key: 'created', header: 'Created', cell: (r) => <RelativeTime ms={r.createdAt} now={now} /> },
    { key: 'duration', header: 'Duration', align: 'right', cell: (r) => (r.completedAt ? <Duration ms={r.completedAt - (r.startedAt ?? r.createdAt)} /> : <Duration since={r.startedAt ?? r.createdAt} now={now} />) },
  ];
  const many = Array.from({ length: 200 }, (_, i) => ({ value: `worker-${(i * 2654435761 % 0xffff).toString(16).padStart(4, '0')}`, label: `worker-${(i * 2654435761 % 0xffff).toString(16).padStart(4, '0')}` }));

  return (
    <Shell title="Components" ctx={props.shell} section="Components">
      <PageHeader title="Components" sub="Every UI component in every state. Dev only (PULSE_DEV=1 with fake data)." />

      <Section title="Button" note="Hover each to check its hover state; Tab to see the offset focus ring; press for the 0.96 scale.">
        <Item label="primary">
          <Button variant="primary">Apply</Button>
        </Item>
        <Item label="quiet">
          <Button variant="quiet">Load more</Button>
        </Item>
        <Item label="ghost">
          <Button variant="ghost">Reset</Button>
        </Item>
        <Item label="link">
          <Button variant="link">Clear</Button>
        </Item>
        <Item label="disabled">
          <Button variant="primary" disabled>
            Apply
          </Button>
        </Item>
        <Item label="loading (.htmx-request)">
          <span class="htmx-request">
            <Button variant="quiet" loading>
              Load more
            </Button>
          </span>
        </Item>
        <Item label="as link">
          <Button variant="quiet" href="#">
            Go to workflows
          </Button>
        </Item>
      </Section>

      <Section title="SegmentedControl" note="Click options: the thumb slides (instant with reduced motion).">
        <Item label="time range">
          <SegmentedControl name="g-range" legend="Range" value="24h" options={RANGES.map((r) => ({ value: r, label: RANGE_SHORT[r] }))} />
        </Item>
        <Item label="two options">
          <SegmentedControl name="g-ov" legend="Overview range" value="7d" options={[{ value: '24h', label: '24h' }, { value: '7d', label: '7d' }]} />
        </Item>
      </Section>

      <Section title="TextField and DateRange" note="Focus a field: one accent edge plus glow, no offset ring.">
        <Item label="empty">
          <TextField name="g-a" label="ID" type="search" value="" placeholder="Prefix" mono />
        </Item>
        <Item label="with value (label tinted, × shown)">
          <TextField name="g-b" label="ID" type="search" value="7c1e2b9a" mono />
        </Item>
        <Item label="disabled">
          <TextField name="g-c" label="ID" type="search" value="" placeholder="Prefix" disabled />
        </Item>
        <Item label="DateRange" wide>
          <DateRange from={{ name: 'g-from', value: '2026-11-30T09:00' }} to={{ name: 'g-to', value: '' }} />
        </Item>
      </Section>

      <Section title="MultiSelect" note="Open with Enter/Space/↓, type to filter (matches highlighted), ↑/↓ to move, Enter/Space to toggle, Esc clears then closes.">
        <Item label="no selection">
          <MultiSelect name="g-s1" label="Status" noun="statuses" statusDots options={KNOWN_STATUSES.map((s) => ({ value: s, label: statusMeta(s).label }))} selected={[]} />
        </Item>
        <Item label="one selected">
          <MultiSelect name="g-s2" label="Queue" noun="queues" mono options={['payments', 'emails', 'reports'].map((v) => ({ value: v, label: v }))} selected={['payments']} />
        </Item>
        <Item label="several, long value">
          <MultiSelect name="g-s3" label="Name" noun="names" wide allowCustom options={[LONG, 'processOrder', 'chargeCard'].map((v) => ({ value: v, label: v }))} selected={[LONG, 'chargeCard']} />
        </Item>
        <Item label="no options">
          <MultiSelect name="g-s4" label="Version" noun="versions" mono allowCustom options={[]} selected={[]} />
        </Item>
        <Item label="open, capped at 200 (hint + custom value)" wide>
          <div class="gallery-tall">
            <MultiSelect name="g-s5" label="Executor" noun="executors" mono allowCustom open options={many} selected={['worker-0000']} />
          </div>
        </Item>
      </Section>

      <Section title="MultiSelect, single choice" note="Same search and keyboard; choosing closes and returns focus to the trigger.">
        <Item label="step picker (failed step marked)" wide>
          <div class="gallery-tall">
            <MultiSelect
              mode="single"
              name="g-step"
              label="Step"
              noun="steps"
              open
              selected={['2']}
              options={[
                { value: '0', prefix: '0', label: 'validateOrder' },
                { value: '1', prefix: '1', label: 'reserveInventory' },
                { value: '2', prefix: '2', label: 'chargeCard', tone: 'error', tag: '(failed)' },
                { value: '3', prefix: '3', label: 'continue after the last step' },
              ]}
            />
          </div>
        </Item>
      </Section>

      <Section title="Callout and StepStrip">
        <Item label="Callout: info" wide>
          <Callout tone="info" title="Heads up">The executor must run the same application version.</Callout>
        </Item>
        <Item label="Callout: warning" wide>
          <Callout tone="warn" title="May run twice">Resuming a PENDING workflow can run a step a second time if its executor is still alive.</Callout>
        </Item>
        <Item label="Callout: danger" wide>
          <Callout tone="danger" title="Not available">Actions are disabled. Start Pulse with ACTIONS_ENABLED=true.</Callout>
        </Item>
        <Item label="StepStrip (fork preview)" wide>
          <StepStrip
            steps={[
              { functionId: 0, name: 'validateOrder', fate: 'reused' },
              { functionId: 1, name: 'reserveInventory', fate: 'reused' },
              { functionId: 2, name: 'chargeCard', fate: 'rerun', failed: true },
              { functionId: 3, name: 'markPaid', fate: 'rerun' },
            ]}
            summary="2 steps reused · 2 steps run again"
          />
        </Item>
        <Item label="StepStrip, 45 steps (middle of runs collapsed)" wide>
          <StepStrip steps={Array.from({ length: 45 }, (_, i) => ({ functionId: i, name: `shard${i}`, fate: i < 38 ? 'reused' : 'rerun' }))} summary="38 steps reused · 7 steps run again" />
        </Item>
        <Item label="StatusBadge inline (headers, dialogs)">
          <StatusBadge status="SUCCESS" layout="inline" />
        </Item>
      </Section>

      <Section title="StatusDot and StatusBadge">
        {statuses.map((s) => (
          <Item label={s}>
            <StatusBadge status={s} />
          </Item>
        ))}
        <Item label="with recovery attempts">
          <StatusBadge status="PENDING" recoveryAttempts={3} />
        </Item>
        <Item label="dots only">
          <span class="gallery-dots">
            {statuses.map((s) => (
              <StatusDot status={s} />
            ))}
          </span>
        </Item>
      </Section>

      <Section title="LiveIndicator">
        {(['live', 'paused', 'reconnecting', 'polling', 'off'] as const).map((s) => (
          <Item label={s}>
            <LiveIndicator state={s} />
          </Item>
        ))}
      </Section>

      <Section title="Card, StatStrip, Stat">
        <Item label="stat strip: pressed, dimmed, zero; distribution bar" wide>
          <Card title="Status" actions={<span class="card-meta">1,234 workflows · Last 24 hours</span>}>
            <StatStrip bar={[{ status: 'SUCCESS', count: 900 }, { status: 'ERROR', count: 60 }, { status: 'PENDING', count: 30 }, { status: 'CANCELLED', count: 10 }]} barLabel="Share by status">
              <Stat label={<><StatusDot status="PENDING" />Pending</>} value={30} tone="pending" href="#" dim />
              <Stat label={<><StatusDot status="SUCCESS" />Success</>} value={900} tone="success" href="#" dim />
              <Stat label={<><StatusDot status="ERROR" />Error</>} value={60} tone="error" href="#" pressed />
              <Stat label={<><StatusDot status="SUSPENDED" />Suspended</>} value={0} tone="suspended" href="#" dim />
            </StatStrip>
          </Card>
        </Item>
      </Section>

      <Section title="DataTable">
        <Item label="rows (escaping, long values, live duration, recovery) + load more" wide>
          <Card title="Workflows">
            <DataTable columns={cols} rows={rows} label="Example" bodyId="g-rows" footer={<LoadMore bodyId="g-rows" nextUrl="#" />} empty={null} />
          </Card>
        </Item>
        <Item label="banner + end of results" wide>
          <Card title="Workflows">
            <DataTable columns={cols} rows={rows.slice(0, 1)} label="Example" banner={<span class="end-note">Showing older workflows.</span>} footer={<LoadMore bodyId="g-rows2" />} empty={null} />
          </Card>
        </Item>
        <Item label="empty" wide>
          <Card title="Workflows">
            <DataTable columns={cols} rows={[]} label="Example" empty={<EmptyState inset title="No workflows match" text="Widen the time range or clear a filter." action={<Button variant="quiet">Show all time</Button>} />} />
          </Card>
        </Item>
      </Section>

      <Section title="EmptyState and ErrorPanel">
        <Item label="EmptyState (standalone)" wide>
          <EmptyState title="Queues is coming soon" text="Per-queue depth, limits and the oldest waiting workflow." action={<Button variant="quiet">Go to workflows</Button>} />
        </Item>
        <Item label="ErrorPanel: failed" wide>
          <ErrorPanel error={{ kind: 'failed', title: 'Could not read the system database', detail: 'The query failed. The server log has the details.' }} retryUrl="#" />
        </Item>
        <Item label="ErrorPanel: unreachable" wide>
          <ErrorPanel error={{ kind: 'unreachable', title: "Can't reach the system database (connection refused)", detail: 'Check that Postgres is running and reachable from Pulse.' }} retryUrl="#" />
        </Item>
        <Item label="ErrorPanel: unsupported schema (no retry)" wide>
          <ErrorPanel error={{ kind: 'unsupported', title: 'This system database is not supported', detail: 'Schema version 42 is older than 100.' }} retryUrl="#" />
        </Item>
      </Section>

      <Section title="PayloadView and ErrorView" note="Highlighted JSON, inputs as arguments, collapsible tree, long text as prose, not-decoded and truncated states, errors with frames.">
        <Item label="inputs as arguments (TS positional)" wide>
          <PayloadView decoded={pj([{ orderId: 'ord_1', items: [{ sku: 'MUG', qty: 1 }] }, 'EUR'])} stateKey="g-args" args />
        </Item>
        <Item label="Python named + positional args" wide>
          <PayloadView decoded={pj({ positionalArgs: [42], namedArgs: { dryRun: true, region: 'eu-west-1' } })} stateKey="g-pyargs" args />
        </Item>
        <Item label="large value: deep nodes collapsed" wide>
          <PayloadView decoded={pj({ shards: Array.from({ length: 12 }, (_, i) => ({ id: i, range: [i * 100, i * 100 + 99], stats: { rows: 1000 + i, ms: 20 * i } })) })} stateKey="g-tree" />
        </Item>
        <Item label="long text as prose (LLM output)" wide>
          <PayloadView decoded={pj({ model: 'claude', answer: LLM, tokens: 812 })} stateKey="g-prose" />
        </Item>
        <Item label="Python pickle (not decoded)" wide>
          <PayloadView decoded={decodePayload({ text: Buffer.from([0x80, 0x04, 0x95, 0x1a, ...Buffer.from('builtins dict cleanup ok')]).toString('base64'), serialization: 'py_pickle' })} stateKey="g-pickle" />
        </Item>
        <Item label="truncated" wide>
          <PayloadView decoded={decodePayload({ text: JSON.stringify({ blob: 'x'.repeat(3000) }), serialization: 'portable_json' }, { maxChars: 400 })} stateKey="g-trunc" />
        </Item>
        <Item label="ErrorView: TS error, app frame, framework frames, cause" wide>
          <ErrorView decoded={errOf({ name: 'PaymentError', message: 'Card was declined (insufficient_funds)', code: 'card_declined', data: { attempt: 2 }, stack: STACK, cause: { name: 'HttpError', message: '402 Payment Required from api.stripe.com', stack: 'HttpError: 402\n    at request (/app/node_modules/undici/lib/fetch.js:1:1)' } })} stateKey="g-err" />
        </Item>
        <Item label="ErrorView: AggregateError (compact, as in a step)" wide>
          <ErrorView compact decoded={errOf({ name: 'AggregateError', message: 'All shards failed', errors: [{ name: 'TimeoutError', message: 'shard 1 timed out' }, { name: 'TimeoutError', message: 'shard 2 timed out' }] })} stateKey="g-agg" />
        </Item>
        <Item label="ErrorView: pickled Python exception" wide>
          <ErrorView decoded={decodeError({ text: Buffer.from([0x80, 0x04, 0x95, 9, 9]).toString('base64'), serialization: 'py_pickle' })} stateKey="g-pyerr" />
        </Item>
      </Section>

      <Section title="ErrorView: retries, workflow-body errors" note="Top card = headline only; details live in the failed step, or in a Details modal when no step holds them.">
        <Item label="retries exhausted, identical attempts (step view)" wide>
          <ErrorView
            compact
            stateKey="g-retry-same"
            decoded={errOf({ name: 'DBOSMaxStepRetriesError', message: 'Step syncVendor has exceeded its maximum of 4 retries. Previous errors: Error 1: Upstream 503. Error 2: Upstream 503.', dbosErrorCode: 23, errors: [1, 2, 3, 4].map(() => ({ name: 'Error', message: 'Upstream 503: vendor API temporarily unavailable', stack: 'Error: Upstream 503\n    at syncVendor (/app/src/app.ts:55:51)' })) })}
          />
        </Item>
        <Item label="retries exhausted, mixed attempts" wide>
          <ErrorView
            compact
            stateKey="g-retry-mixed"
            decoded={errOf({ name: 'DBOSMaxStepRetriesError', message: 'Step syncVendor has exceeded its maximum of 3 retries.', dbosErrorCode: 23, errors: [{ name: 'TimeoutError', message: 'timed out after 5s' }, { name: 'TimeoutError', message: 'timed out after 5s' }, { name: 'Error', message: 'Upstream 503' }] })}
          />
        </Item>
        <Item label="top card, thrown in the workflow body (Details opens a modal)" wide>
          <ErrorView summary details stateKey="g-body" decoded={errOf({ name: 'ValidationError', message: 'amount must be positive', stack: STACK })} />
        </Item>
      </Section>

      <Section title="Dialog" note="Open/close animate; the page doesn't scroll behind; focus returns to the opener.">
        <Item label="DetailsModal" wide>
          <p>
            Something technical happened.{' '}
            <DetailsButton id="g-dlg" />
          </p>
          <DetailsDialog id="g-dlg" title="Why this happened">
            <p>Long technical explanation, column names in <span class="mono">workflow_status.suspend_key</span>, and so on.</p>
          </DetailsDialog>
        </Item>
      </Section>

      <Section title="Permissions: HiddenPayload and Badge" note="What a payload looks like when the viewer's access hides it (no copy, no size, no links); role and state badges of the admin UI.">
        <Item label="HiddenPayload (inputs, output, event value, …)" wide>
          <HiddenPayload what="Inputs" />
        </Item>
        <Item label="HiddenPayload inside an ErrorView" wide>
          <section class="error-view" role="alert">
            <div class="err-head">
              <span class="err-pill mono">Error</span>
            </div>
            <HiddenPayload what="Error" error />
          </section>
        </Item>
        <Item label="Badge">
          <span class="chip-list">
            <Badge tone="accent" icon="shield">Admin</Badge>
            <Badge tone="success">Write</Badge>
            <Badge>Read</Badge>
            <Badge tone="amber" icon="lock">Hidden</Badge>
            <Badge tone="success" dot>Active</Badge>
            <Badge tone="error" dot>Disabled</Badge>
          </span>
        </Item>
      </Section>

      <Section title="Charts (Sparkline, StackedBars, Legend, BarList, StatTile)">
        <Item label="sample data (src/web/charts/preview.tsx)" wide>
          <ChartsPreview now={now} />
        </Item>
      </Section>

      <Section title="Text and time">
        <Item label="RelativeTime (hover for UTC)">
          <RelativeTime ms={now - 3 * 60_000} now={now} />
        </Item>
        <Item label="Duration: finished">
          <Duration ms={4_212} />
        </Item>
        <Item label="Duration: live">
          <Duration since={now - 192_000} now={now} />
        </Item>
        <Item label="Duration: queued">
          <Duration since={now - 42_000} verb="queued" now={now} />
        </Item>
        <Item label="Duration: unknown">
          <Duration />
        </Item>
        <Item label="Mono">
          <Mono>5f2c9a1e4b7d0c38</Mono>
        </Item>
        <Item label="IdText: truncated (hover for full)">
          <span class="gallery-narrow">
            <IdText value={LONG} />
          </span>
        </Item>
        <Item label="IdText: link">
          <IdText value="7c1e2b9a-4d3f-4a8e-9b0c-1f2e3d4c5b6a" href="#" />
        </Item>
        <Item label="CopyButton (click: icon cross-fades)">
          <span class="gallery-inline">
            <Mono>7c1e2b9a</Mono>
            <CopyButton value="7c1e2b9a-4d3f-4a8e-9b0c-1f2e3d4c5b6a" label="Copy workflow ID" />
          </span>
        </Item>
      </Section>
    </Shell>
  );
}
