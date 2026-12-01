// Workflow detail page: summary, payloads, steps timeline, children, events, messages, actions, audit.
import type { ActionButtonState, ActionKind, AppActions, AuditEntry } from '../../actions/index.js';
import { decodeError, decodeOptionsFor, decodePayload, type DecodeOptions } from '../../decode/index.js';
import type { AppInfo } from '../../registry.js';
import { isActive, type EventRow, type MessageRow, type StepRow, type WorkflowDetail, type WorkflowRow } from '../../sysdb/types.js';
import { absoluteTime, duration, middleTruncate, plural, shortVersion } from '../format.js';
import { workflowVersionOf } from '../../sysdb/version.js';
import { detailFingerprint, type KeepablePart } from '../detail-data.js';
import { recoveries } from '../status.js';
import {
  Button,
  Callout,
  Chevron,
  Card,
  DataTable,
  Duration,
  DetailsButton,
  DetailsDialog,
  EmptyState,
  ErrorView,
  Icon,
  IdText,
  IdWithCopy,
  TimeStamp,
  KeyValueGroups,
  Mono,
  PageHeader,
  PayloadTools,
  PayloadView,
  QueueName,
  RelativeTime,
  Shell,
  StatusBadge,
  StatusDot,
  LIVE_TRIGGER,
  type Column,
  type KeyValue,
  type KeyValueGroup,
  type ShellContext,
  HiddenPayload,
  payloadsHidden,
} from '../components/index.js';
import { actionUrl, listUrl, payloadUrl, stepBodyUrl, workflowUrl } from '../query.js';

export type { ActionButtonState, AppActions };

/** The app's action support: `short` is the one plain line, `details` the technical list (Details only). */

export interface WorkflowData {
  wf: WorkflowDetail;
  steps: StepRow[];
  children: WorkflowRow[];
  events: EventRow[];
  messages: MessageRow[];
  audit: AuditEntry[];
  buttons: ActionButtonState[];
  appActions?: AppActions;
}

interface Ctx {
  app: AppInfo;
  now: number;
  /** Flash after a no-JS action redirect. */
  done?: string;
}

const LABEL: Record<ActionKind, string> = { cancel: 'Cancel', resume: 'Resume', fork: 'Fork' };

/** Step child link label (ARCHITECTURE §1.5): getResult steps *await* a workflow, others *start* one. */
export function childLinkLabel(stepName: string): 'awaited' | 'started' {
  return /getResult|get_result|awaitWorkflow|retrieve_workflow/i.test(stepName) ? 'awaited' : 'started';
}

export function ActionButtons(props: { app: AppInfo; wf: WorkflowDetail; buttons: ActionButtonState[]; oob?: boolean }) {
  return (
    <div class="action-bar" id="action-bar" hx-swap-oob={props.oob ? 'true' : undefined}>
      {props.buttons.map((b) => {
        const url = actionUrl(props.app, props.wf.id, b.kind);
        const risky = b.kind === 'resume' && isActive(String(props.wf.status));
        return b.allowed ? (
          <Button
            variant="quiet"
            href={url}
            title={risky ? 'Still running: resuming may run it twice' : undefined}
            class={risky ? 'has-warn-dot' : undefined}
            attrs={{ 'hx-get': url, 'hx-target': '#dialog-root', 'hx-swap': 'innerHTML', 'data-action': b.kind }}
          >
            {LABEL[b.kind]}
          </Button>
        ) : (
          <Button variant="quiet" disabled title={b.reason} attrs={{ 'data-action': b.kind, 'aria-describedby': 'actions-note' }}>
            {LABEL[b.kind]}
          </Button>
        );
      })}
    </div>
  );
}

/**
 * At most one short muted line under the header. Per-button reasons live in the buttons' tooltips;
 * a technical detail (missing columns) sits behind a collapsed "Technical details".
 */
function ActionsNote(props: { buttons: ActionButtonState[]; app?: AppActions }) {
  const app = props.app;
  if (app && (app.level === 'none' || app.level === 'partial')) {
    const [first, ...rest] = app.short.split(/(?<=\.) /);
    return (
      <div class="actions-note" id="actions-note">
        <p>
          <Icon name="info" class="icon" />
          <span>
            <strong>{first}</strong> {rest.join(' ')}{' '}
            {app.details.length > 0 && <DetailsButton id="actions-why" />}
          </span>
        </p>
        {app.details.length > 0 && (
          <DetailsDialog id="actions-why" title="Why actions are unavailable">
            <p class="details-intro">The pinned DBOS client writes columns this app's system database doesn't have yet. Upgrading the app's DBOS SDK and restarting it migrates the schema.</p>
            <ul class="actions-detail-list">
              {app.details.map((d) => (
                <li class="mono">{d}</li>
              ))}
            </ul>
          </DetailsDialog>
        )}
      </div>
    );
  }
  const blocked = props.buttons.filter((b) => !b.allowed);
  const disabled = blocked.find((b) => b.why === 'disabled');
  if (disabled)
    return (
      <p class="actions-note" id="actions-note">
        <Icon name="info" class="icon" />
        <span>{disabled.reason}</span>
      </p>
    );
  if (blocked.length >= 2 && blocked.every((b) => b.why === 'status'))
    return (
      <p class="actions-note" id="actions-note">
        This workflow has finished. Fork it to run it again.
      </p>
    );
  return null;
}

/**
 * Summary in three groups. Fields without a value (or with a default value) are left out; Queue
 * always shows ("—" = not queued). Active workflows reserve Completed/Duration rows so the card
 * keeps its shape when the workflow finishes. Status is in the page header, not here.
 */
export function summaryGroups(app: AppInfo, wf: WorkflowDetail, now: number): KeyValueGroup[] {
  const has = (v: unknown) => v !== undefined && v !== null && v !== '';
  const active = isActive(String(wf.status));
  const idWithCopy = (id: string, href?: string, display?: string) => <IdWithCopy value={id} href={href} display={display} wide copyLabel="Copy" />;

  const identity: KeyValue[] = [{ label: 'Workflow ID', value: idWithCopy(wf.id) }];
  if (wf.parentId) identity.push({ label: 'Parent', value: idWithCopy(wf.parentId, workflowUrl(app, wf.parentId)) });
  if (wf.forkedFrom) identity.push({ label: 'Forked from', value: idWithCopy(wf.forkedFrom, workflowUrl(app, wf.forkedFrom)) });
  if (has(wf.applicationName)) identity.push({ label: 'Application', value: <Mono>{wf.applicationName}</Mono> });
  if (wf.appVersion) identity.push({ label: 'App version', value: idWithCopy(wf.appVersion, undefined, shortVersion(wf.appVersion)) });
  if (has(wf.configName)) identity.push({ label: 'Config', value: <Mono>{wf.configName}</Mono> });

  const timing: KeyValue[] = [{ label: 'Created', value: <TimeStamp ms={wf.createdAt} now={now} /> }];
  // started_at is the dequeue time (NULL for direct starts): only worth a row when it differs.
  if (wf.startedAt !== undefined && wf.startedAt - wf.createdAt >= 1000) timing.push({ label: 'Started', value: <TimeStamp ms={wf.startedAt} now={now} sameDayAs={wf.createdAt} /> });
  const since = wf.startedAt ?? wf.createdAt;
  if (wf.completedAt !== undefined) {
    timing.push({ label: 'Completed', value: <TimeStamp ms={wf.completedAt} now={now} sameDayAs={wf.createdAt} /> });
    timing.push({ label: 'Duration', value: <Duration ms={wf.completedAt - since} /> });
  } else if (active) {
    timing.push({ label: 'Completed', value: <span class="muted">—</span> });
    timing.push({ label: 'Duration', value: <Duration since={since} now={now} verb={wf.status === 'PENDING' ? 'running' : 'waiting'} /> });
  }
  if (wf.timeoutMs !== undefined && wf.timeoutMs > 0) timing.push({ label: 'Timeout', value: <span class="num">{duration(wf.timeoutMs)}</span> });
  if (wf.deadlineAt !== undefined && wf.deadlineAt > 0) timing.push({ label: 'Deadline', value: <TimeStamp ms={wf.deadlineAt} now={now} sameDayAs={wf.createdAt} /> });

  const execution: KeyValue[] = [{ label: 'Queue', value: wf.queue ? <QueueName name={wf.queue} /> : <span class="muted">—</span> }];
  if (has(wf.executor)) execution.push({ label: 'Executor', value: <Mono>{wf.executor}</Mono> });
  const n = recoveries(wf.recoveryAttempts);
  if (n > 0) execution.push({ label: 'Recoveries', value: <span class="num" title={`recovery_attempts = ${wf.recoveryAttempts}`}>{n}</span> });
  if (wf.queue && wf.priority !== undefined) execution.push({ label: 'Priority', value: <span class="num">{wf.priority}</span> });
  if (has(wf.dedupId)) execution.push({ label: 'Dedup ID', value: <Mono>{wf.dedupId}</Mono> });
  if (has(wf.authenticatedUser)) execution.push({ label: 'User', value: <Mono>{wf.authenticatedUser}</Mono> });
  if (wf.delayUntil !== undefined && wf.delayUntil > 0) execution.push({ label: 'Delay until', value: <TimeStamp ms={wf.delayUntil} now={now} sameDayAs={wf.createdAt} /> });
  if (has(wf.suspendKey)) execution.push({ label: 'Waiting on', value: <Mono>{wf.suspendKey}</Mono> });

  return [
    { title: 'Identity', items: identity },
    { title: 'Timing', items: timing },
    { title: 'Execution', items: execution },
  ];
}

// ---------------------------------------------------------------- steps timeline

/**
 * A step's payloads (its error, then its output). Rendered inline for failed steps and for the step
 * a no-JS link asked for (`?step=N`); every other step loads this on first open (stepBodyUrl).
 */
export function StepPayloads(props: { app: AppInfo; wfId: string; step: StepRow; dec: DecodeOptions }) {
  const s = props.step;
  const err = decodeError(s.error, props.dec);
  const out = decodePayload(s.output, props.dec);
  const failed = err.kind !== 'null';
  const src = (part: 'output' | 'error') => payloadUrl(props.app, props.wfId, { of: 'step', n: s.functionId, part });
  return (
    <>
      {failed && <ErrorView decoded={err} compact stateKey={`step-${s.functionId}-err`} src={src('error')} />}
      {payloadsHidden() ? (
        !failed && <HiddenPayload what="Output" />
      ) : out.kind === 'null' ? (
        !failed && <p class="payload-empty muted">No output.</p>
      ) : (
        <PayloadView decoded={out} label="output" stateKey={`step-${s.functionId}-out`} src={src('output')} />
      )}
    </>
  );
}

function Steps(props: { app: AppInfo; wf: WorkflowDetail; steps: StepRow[]; dec: DecodeOptions; now: number; openStep?: number }) {
  const { wf, steps } = props;
  const t0 = Math.min(wf.startedAt ?? wf.createdAt, ...steps.map((s) => s.startedAt ?? Infinity));
  const t1 = Math.max(wf.completedAt ?? props.now, ...steps.map((s) => s.completedAt ?? 0));
  const span = Math.max(t1 - t0, 1);
  const running = isActive(wf.status);
  if (steps.length === 0) {
    return (
      <EmptyState
        inset
        mark={false}
        title={running ? 'No steps recorded yet' : 'No steps recorded'}
        text={running ? 'DBOS records a step when it completes, so a step that is still running shows up once it finishes.' : 'This workflow completed without recording any steps.'}
      />
    );
  }
  // Active workflows: a jump in function_id means those steps are still running (DBOS writes a step
  // when it finishes), so say so instead of leaving a silent gap.
  const gapsBefore = (i: number): number[] => {
    if (!running || i === 0) return [];
    const prev = steps[i - 1]!.functionId;
    const cur = steps[i]!.functionId;
    return cur - prev > 1 ? Array.from({ length: Math.min(cur - prev - 1, 5) }, (_, k) => prev + 1 + k) : [];
  };
  const last = steps.at(-1);
  const nextId = last ? last.functionId + 1 : 0;
  const sinceLast = last?.completedAt ?? wf.startedAt ?? wf.createdAt;
  return (
    <ol class="steps">
      {steps.map((s, i) => {
        const gaps = gapsBefore(i);
        const err = decodeError(s.error, props.dec);
        const out = decodePayload(s.output, props.dec);
        const failed = err.kind !== 'null';
        const inline = failed || s.functionId === props.openStep;
        const x = s.startedAt !== undefined ? ((s.startedAt - t0) / span) * 1000 : 0;
        const w = s.startedAt !== undefined && s.completedAt !== undefined ? Math.max(((s.completedAt - s.startedAt) / span) * 1000, 4) : 0;
        // DBOS.sleep records its wake-up time as output: show "until 12:41:07 UTC" instead of "0ms".
        const wake = /sleep/i.test(s.name) && out.kind === 'json' && typeof out.value === 'number' && out.value > 1e12 ? out.value : undefined;
        return (
          <>
          {gaps.map((g) => (
            <li class="step step-gap">
              <div class="step-row">
                <span class="step-chev" aria-hidden="true"></span>
                <span class="step-id num">{g}</span>
                <StatusDot status="PENDING" />
                <span class="step-name muted">in progress (steps are recorded when they finish)</span>
              </div>
            </li>
          ))}
          <li class={`step${failed ? ' is-failed' : ''}`} id={`step-${s.functionId}`}>
            <details
              data-keep-open=""
              data-key={`step-${s.functionId}`}
              open={failed || inline}
              data-component={inline ? undefined : 'lazy'}
              data-lazy-target={inline ? undefined : `#step-pl-${s.functionId}`}
            >
              <summary class="step-row">
                <span class="step-chev" aria-hidden="true">
                  <Chevron />
                </span>
                <span class="step-id num">{s.functionId}</span>
                <StatusDot status={failed ? 'ERROR' : 'SUCCESS'} />
                <span class="step-name mono" title={s.name}>
                  {s.name}
                </span>
                <svg class="step-bar" viewBox="0 0 1000 8" preserveAspectRatio="none" aria-hidden="true" focusable="false">
                  <rect class="step-track" x="0" y="0" width="1000" height="8" />
                  {w > 0 && <rect class={`step-span ${failed ? 'tone-error' : 'tone-success'}`} x={x.toFixed(1)} y="0" width={w.toFixed(1)} height="8" />}
                </svg>
                <span class="step-dur num">
                  {wake !== undefined ? (
                    <span title={`Sleeps until ${absoluteTime(wake)}`}>until <TimeStamp ms={wake} now={props.now} sameDayAs={s.startedAt ?? wake} relative={false} /></span>
                  ) : s.startedAt !== undefined && s.completedAt !== undefined ? (
                    duration(s.completedAt - s.startedAt)
                  ) : (
                    '–'
                  )}
                </span>
                <span class="step-child">
                  {s.childWorkflowId && (
                    <a class="child-link" href={workflowUrl(props.app, s.childWorkflowId)} title={`${childLinkLabel(s.name)} ${s.childWorkflowId}`}>
                      <span class="child-verb">{childLinkLabel(s.name)}</span> <Mono>{middleTruncate(s.childWorkflowId, 16)}</Mono>
                    </a>
                  )}
                </span>
              </summary>
              <div class="step-body">
                <p class="step-meta">
                  {s.startedAt !== undefined && (
                    <span>
                      Started <TimeStamp ms={s.startedAt} now={props.now} relative={false} />
                    </span>
                  )}
                  {s.completedAt !== undefined && (
                    <span>
                      Completed <TimeStamp ms={s.completedAt} now={props.now} sameDayAs={s.startedAt} relative={false} />
                    </span>
                  )}
                  {s.childWorkflowId && (
                    <a class="child-link" href={workflowUrl(props.app, s.childWorkflowId)} title={s.childWorkflowId}>
                      {childLinkLabel(s.name)} workflow <Mono>{s.childWorkflowId}</Mono>
                    </a>
                  )}
                </p>
                {/* Kept across live swaps (a recorded step never changes), loaded or not. */}
                <div class="step-payloads" id={`step-pl-${s.functionId}`} hx-preserve="" data-lazy-url={stepBodyUrl(props.app, props.wf.id, s.functionId)} data-loaded={inline ? '' : undefined}>
                  {inline ? (
                    <StepPayloads app={props.app} wfId={props.wf.id} step={s} dec={props.dec} />
                  ) : (
                    <a class="lazy-fallback nojs-only payload-note" href={`${workflowUrl(props.app, props.wf.id)}?step=${s.functionId}#step-${s.functionId}`}>
                      Show this step's output
                    </a>
                  )}
                </div>
              </div>
            </details>
          </li>
          </>
        );
      })}
      {running && (
        <li class="step step-running">
          <div class="step-row">
            <span class="step-chev" aria-hidden="true"></span>
            <span class="step-id num">{nextId}</span>
            <StatusDot status="PENDING" />
            <span class="step-name">{wf.status === 'PENDING' ? 'in progress (recorded when it finishes)' : 'waiting'}</span>
            <span></span>
            <span class="step-dur num">
              <Duration since={sinceLast} now={props.now} verb={wf.status === 'PENDING' ? 'running' : 'waiting'} />
            </span>
          </div>
        </li>
      )}
    </ol>
  );
}

/** "Failed in step 3 · processShard" (links to the step and opens it), "after N recoveries" for MAX_RECOVERY. */
function FailedWhere(props: { app: AppInfo; wf: WorkflowDetail; steps: StepRow[]; dec: DecodeOptions }) {
  const step = [...props.steps].reverse().find((s) => s.error.text !== null);
  const n = recoveries(props.wf.recoveryAttempts);
  const maxrec = props.wf.status === 'MAX_RECOVERY_ATTEMPTS_EXCEEDED';
  if (!step && !maxrec) return null;
  return (
    <p class="err-where">
      {step ? (
        <>
          Failed in{' '}
          <a href={`#step-${step.functionId}`} data-component="step-jump" data-step={String(step.functionId)}>
            step {step.functionId} · <Mono>{step.name}</Mono>
          </a>
          <a class="err-jump" href={`#step-${step.functionId}`} data-component="step-jump" data-step={String(step.functionId)}>
            View details ↓
          </a>
        </>
      ) : (
        'Gave up'
      )}
      {maxrec && ` after ${plural(n, 'recovery', 'recoveries')}`}
    </p>
  );
}

// ---------------------------------------------------------------- children, events, messages, audit

function childColumns(app: AppInfo, now: number): Column<WorkflowRow>[] {
  return [
    {
      key: 'id',
      header: 'Workflow ID',
      cell: (r) => <IdWithCopy value={r.id} maxChars={22} narrowChars={14} />,
    },
    { key: 'status', header: 'Status', cell: (r) => <StatusBadge status={r.status} recoveryAttempts={r.recoveryAttempts} layout="inline" /> },
    {
      key: 'name',
      header: 'Name',
      title: (r) => r.name,
      cell: (r) => (
        <a class="row-link wf-name" href={workflowUrl(app, r.id)}>
          {r.name}
        </a>
      ),
    },
    { key: 'created', header: 'Created', align: 'right', cell: (r) => <RelativeTime ms={r.createdAt} now={now} /> },
    {
      key: 'duration',
      header: 'Duration',
      align: 'right',
      cell: (r) => (isActive(r.status) ? <Duration since={r.startedAt ?? r.createdAt} now={now} /> : <Duration ms={r.completedAt === undefined ? undefined : r.completedAt - (r.startedAt ?? r.createdAt)} />),
    },
  ];
}

function auditColumns(app: AppInfo, now: number): Column<AuditEntry>[] {
  return [
    { key: 'at', header: 'When', cell: (a) => <TimeStamp ms={a.at} now={now} /> },
    { key: 'action', header: 'Action', cell: (a) => LABEL[a.action] ?? a.action },
    {
      key: 'outcome',
      header: 'Outcome',
      title: (a) => a.error,
      cell: (a) => {
        const stale = a.status === 'pending' && now - a.at > 60_000;
        const label = stale ? 'unknown outcome' : a.status;
        return <span class={`audit-status audit-${stale ? 'unknown' : a.status}`}>{label}</span>;
      },
    },
    { key: 'detail', header: 'Detail', title: (a) => a.error, cell: (a) => (a.newWorkflowId ? <IdText value={a.newWorkflowId} href={workflowUrl(app, a.newWorkflowId)} /> : a.error ? <span class="muted">{a.error}</span> : '') },
    { key: 'actor', header: 'By', cell: (a) => <Mono>{a.actor}</Mono> },
  ];
}

// ---------------------------------------------------------------- page

const REFRESH = 'pulse-refresh from:body';
const DONE: Record<string, string> = { cancel: 'Cancel requested.', resume: 'Resume requested.', fork: 'Forked: this is the new workflow.' };

/**
 * The live region's fingerprint computed from full data (fallback when the caller has none; the
 * routes use the lighter WorkflowVersion read, see detail-data.ts).
 */
export function workflowFingerprint(d: WorkflowData): string {
  return detailFingerprint(workflowVersionOf(d.wf, d.steps, d.children, d.events, d.messages), d.audit, d.buttons);
}

/** Stands in for a card the page already shows unchanged: htmx keeps the page's own copy (hx-preserve). */
function Kept(props: { id: string }) {
  return <section id={props.id} class="card" hx-preserve=""></section>;
}

/**
 * Everything that changes while the workflow runs. Follows live changes until the workflow is
 * terminal; after an action it refreshes once more (pulse-refresh) whatever the status.
 */
export function WorkflowLive(props: Ctx & { data: WorkflowData; url: string; fp?: string; keep?: Set<KeepablePart>; openStep?: number }) {
  const { app, now, data } = props;
  const { wf } = data;
  const keep = props.keep ?? new Set<KeepablePart>();
  const dec = decodeOptionsFor(props.app);
  const src = (of: 'inputs' | 'output' | 'error') => payloadUrl(app, wf.id, { of });
  const err = decodeError(wf.error, dec);
  const inputs = decodePayload(wf.inputs, dec);
  const output = decodePayload(wf.output, dec);
  const live = isActive(wf.status);
  return (
    <div
      id="wf-live"
      class="wf-live"
      hx-get={props.url}
      hx-trigger={live ? `${LIVE_TRIGGER}, ${REFRESH}` : REFRESH}
      hx-swap="outerHTML"
      data-live={live ? '' : undefined}
      data-fp={props.fp ?? workflowFingerprint(data)}
    >
      <ActionsNote buttons={data.buttons} app={data.appActions} />
      {err.kind !== 'null' && (
        <ErrorView
          decoded={err}
          stateKey="wf-error"
          src={src('error')}
          summary
          details={!data.steps.some((st) => st.error.text !== null)}
          where={<FailedWhere app={app} wf={wf} steps={data.steps} dec={dec} />}
        />
      )}
      <Card id="wf-summary" title="Summary" class="wf-summary">
        <div class="card-body">
          <KeyValueGroups groups={summaryGroups(app, wf, now)} />
        </div>
      </Card>
      <div class="wf-io">
        {keep.has('inputs') ? (
          <Kept id="wf-inputs" />
        ) : (
          <Card id="wf-inputs" title="Inputs" actions={<PayloadTools decoded={inputs} stateKey="wf-inputs" label="inputs" args src={src('inputs')} />}>
            <div class="card-body">
              <PayloadView decoded={inputs} label="inputs" empty="No inputs." stateKey="wf-inputs" args placement="card" src={src('inputs')} />
            </div>
          </Card>
        )}
        {keep.has('output') ? (
          <Kept id="wf-output" />
        ) : (
          <Card id="wf-output" title="Output" actions={<PayloadTools decoded={output} stateKey="wf-output" label="output" src={src('output')} />}>
            <div class="card-body">
              <PayloadView decoded={output} label="output" empty={live ? 'Not finished yet.' : 'No output.'} stateKey="wf-output" placement="card" src={src('output')} />
            </div>
          </Card>
        )}
      </div>
      <Card id="wf-steps" title="Steps" attrs={{ 'data-hold': '' }} actions={<span class="card-meta num">{data.steps.length} recorded</span>}>
        <Steps app={app} wf={wf} steps={data.steps} dec={dec} now={now} openStep={props.openStep} />
      </Card>
      {data.children.length > 0 && (
        <Card id="wf-children" title="Child workflows" class="table-card" actions={<span class="card-meta num">{data.children.length}</span>}>
          <DataTable columns={childColumns(app, now)} rows={data.children} label="Child workflows" class="child-table" empty={null} />
        </Card>
      )}
      {(live || data.events.length > 0 || data.messages.length > 0) && (
        <div class="wf-io">
          {keep.has('events') ? (
            <Kept id="wf-events" />
          ) : (
          <Card id="wf-events" title="Events">
            <div class="card-body">
              {data.events.length === 0 ? (
                <EmptyState inset compact mark={false} title="No events." />
              ) : (
                <dl class="kv-stack">
                  {data.events.map((e) => (
                    <div class="kv-stack-item">
                      <dt>
                        <Mono>{e.key}</Mono>
                      </dt>
                      <dd>
                        <PayloadView decoded={decodePayload(e.value, dec)} label="event value" stateKey={`ev-${e.key}`} src={payloadUrl(app, wf.id, { of: 'event', key: e.key })} />
                        {e.history && e.history.length > 0 && (
                          <details class="ev-history" data-keep-open="" data-key={`ev-${e.key}~hist`}>
                            <summary>
                              {plural(e.history.length, 'earlier value')}
                            </summary>
                            <ol class="ev-history-list">
                              {[...e.history].reverse().map((h, i) => (
                                <li>
                                  <span class="arg-label mono">step {h.functionId}</span>
                                  <PayloadView decoded={decodePayload(h.value, dec)} label="value" stateKey={`ev-${e.key}~h${i}`} src={payloadUrl(app, wf.id, { of: 'event', key: e.key, h: e.history!.length - 1 - i })} />
                                </li>
                              ))}
                            </ol>
                          </details>
                        )}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          </Card>
          )}
          {keep.has('messages') ? (
            <Kept id="wf-messages" />
          ) : (
          <Card id="wf-messages" title="Messages">
            <div class="card-body">
              {data.messages.length === 0 ? (
                <EmptyState inset compact mark={false} title="No messages." />
              ) : (
                <dl class="kv-stack">
                  {data.messages.map((m, i) => (
                    <div class="kv-stack-item">
                      <dt>
                        <Mono>{m.topic}</Mono> <span class="card-meta">· <RelativeTime ms={m.createdAt} now={now} /> · {m.consumed ? 'consumed' : 'not consumed yet'}</span>
                      </dt>
                      <dd>
                        <PayloadView decoded={decodePayload(m.message, dec)} label="message" stateKey={`msg-${i}`} src={payloadUrl(app, wf.id, { of: 'message', n: i })} />
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          </Card>
          )}
        </div>
      )}
      <Card id="wf-audit" title="Actions log" class="table-card">
        <DataTable
          columns={auditColumns(app, now)}
          rows={data.audit}
          label="Actions taken on this workflow"
          class="audit-table"
          empty={<EmptyState inset compact mark={false} title="No actions yet." text="Cancel, resume and fork attempts are recorded here." />}
        />
      </Card>
    </div>
  );
}

/** Header pieces outside the live region, refreshed out of band with it (status, action buttons). */
export function WorkflowHeaderOob(props: { app: AppInfo; data: WorkflowData }) {
  const { wf } = props.data;
  return (
    <>
      <span class="wf-sub" id="wf-sub" hx-swap-oob="true">
        <StatusBadge status={wf.status} recoveryAttempts={wf.recoveryAttempts} layout="inline" />
        {wf.className && <span class="muted">{wf.className}</span>}
      </span>
      <ActionButtons app={props.app} wf={wf} buttons={props.data.buttons} oob />
    </>
  );
}

/**
 * The sidebar's "Actions unavailable" when nothing that changes this workflow works (none, or fork
 * only); an app that can still cancel or resume doesn't read as unavailable.
 */
const actionsModeOf = (a?: AppActions): 'unavailable' | undefined =>
  a && (a.level === 'none' || (a.level === 'partial' && a.available.every((k) => k === 'fork'))) ? 'unavailable' : undefined;

export function WorkflowPage(props: Ctx & { shell: ShellContext; data: WorkflowData; url: string; fp?: string; openStep?: number }) {
  const { app, data } = props;
  const { wf } = data;
  return (
    <Shell
      title={`${wf.id} · ${wf.name} · ${app.name}`}
      ctx={props.shell}
      app={app}
      nav="workflows"
      crumbs={[{ label: 'Workflows', href: listUrl(app) }, { label: wf.id, id: true }]}
      live
      actionsMode={actionsModeOf(data.appActions)}
    >
      <PageHeader
        title={wf.name}
        sub={
          <span class="wf-sub" id="wf-sub">
            <StatusBadge status={wf.status} recoveryAttempts={wf.recoveryAttempts} layout="inline" />
            {wf.className && <span class="muted">{wf.className}</span>}
          </span>
        }
        actions={<ActionButtons app={app} wf={wf} buttons={data.buttons} />} />
      {props.done && DONE[props.done] && <Callout tone="info">{DONE[props.done]}</Callout>}
      <WorkflowLive {...props} />
      <div id="dialog-root"></div>
    </Shell>
  );
}
