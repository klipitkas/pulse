// Action confirmation (cancel / resume / fork), rendered from the ActionPlan. Shown as a modal
// <dialog> with htmx, or as a normal page without JS.
import type { ActionKind, ActionPlan } from '../../actions/index.js';
import type { AppInfo } from '../../registry.js';
import { shortVersion } from '../format.js';
import {
  Button,
  Callout,
  Card,
  CopyButton,
  Dialog,
  Icon,
  IdText,
  IdWithCopy,
  KeyValueGroups,
  MultiSelect,
  PageHeader,
  Shell,
  StatusBadge,
  StepStrip,
  Toast,
  type MultiSelectOption,
  type ShellContext,
  payloadsHidden,
} from '../components/index.js';
import { listUrl, workflowUrl } from '../query.js';

/** The structured dialog body: headline, step strip, callouts, facts, requirement, technical details. */
function PresentedPlan(props: { plan: ActionPlan }) {
  const p = props.plan.presentation;
  const call = p.technical.find((t) => /client call/i.test(t.label));
  const rest = p.technical.filter((t) => t !== call);
  return (
    <>
      <p class="action-headline">{p.headline}</p>
      {p.steps && <StepStrip steps={p.steps.items} summary={p.steps.summary} />}
      {p.callouts.map((c) => (
        <Callout tone={c.tone === 'warning' ? 'warn' : 'info'} title={c.title}>
          {c.text}
        </Callout>
      ))}
      {p.facts.length > 0 && (
        <KeyValueGroups
          groups={[
            {
              title: 'Details',
              items: p.facts.map((f) => ({
                label: f.label,
                value: (
                  <span class="fact">
                    {f.mono ? <IdText value={f.value} /> : <span>{f.value}</span>}
                    {f.copy && <CopyButton value={f.copy} label={`Copy ${f.label.toLowerCase()}`} />}
                    {f.note && <span class="muted fact-note">{f.note}</span>}
                  </span>
                ),
              })),
            },
          ]}
        />
      )}
      {p.requirement && (
        <p class="requirement">
          <Icon name="info" class="icon" />
          <span>{p.requirement}</span>
        </p>
      )}
      <details class="tech" data-keep-open="" data-key="action-tech">
        <summary>Technical details</summary>
        <div class="tech-body">
          {call && (
            <div class="tech-call">
              <pre class="code-block client-call">{call.value}</pre>
              <CopyButton value={call.value} label="Copy the call" />
            </div>
          )}
          <dl class="tech-rows">
            {rest.map((t) => (
              <div class="tech-row">
                <dt class="mono">{t.label}</dt>
                <dd class="mono">{t.value}</dd>
              </div>
            ))}
          </dl>
        </div>
      </details>
    </>
  );
}

/** Dialog title and confirm button share one label per action. */
const TITLE: Record<ActionKind, string> = { cancel: 'Cancel workflow', resume: 'Resume workflow', fork: 'Fork workflow' };

export interface ActionFormProps {
  app: AppInfo;
  plan: ActionPlan;
  csrf: string;
  url: string;
  /** Error from a failed execute(), shown above the buttons. */
  error?: string;
  /** Rendered in a dialog (htmx) or a page (no JS). */
  modal: boolean;
}

function Options(props: { plan: ActionPlan; url: string }) {
  const { plan } = props;
  const o = plan.options ?? {};
  // Changing an option re-plans (effects and the exact call update); the server re-checks on submit.
  const replan = { 'hx-get': props.url, 'hx-trigger': 'change', 'hx-target': '#action-form', 'hx-swap': 'outerHTML', 'hx-include': 'closest form' };
  if (plan.kind === 'cancel' && (o.children ?? 0) > 0) {
    return (
      <label class="check-row">
        <input type="checkbox" name="cancelChildren" value="true" checked={o.cancelChildren === true} {...replan} />
        <span>
          Also cancel child workflows <span class="muted num">({o.children} direct)</span>
        </span>
      </label>
    );
  }
  if (plan.kind === 'fork') {
    const steps = o.steps ?? [];
    const last = steps.at(-1);
    const versions = [...new Set([o.applicationVersion, ...(o.applicationVersions ?? [])].filter((v): v is string => Boolean(v)))];
    const stepOptions: MultiSelectOption[] = steps.length
      ? [
          ...steps.map((s) => ({ value: String(s.functionId), prefix: String(s.functionId), label: s.name, tag: s.failed ? '(failed)' : undefined, tagTone: s.failed ? ('error' as const) : undefined })),
          ...(last ? [{ value: String(last.functionId + 1), prefix: String(last.functionId + 1), label: 'continue after the last step' }] : []),
        ]
      : [{ value: '0', prefix: '0', label: 'from the start' }];
    return (
      <div class="form-grid form-grid-2">
        <div class="form-field">
          <span class="form-label">Start from step</span>
          <MultiSelect mode="single" block name="startStep" label="Step" noun="steps" options={stepOptions} selected={o.startStep !== undefined ? [String(o.startStep)] : []} attrs={replan} />
          <span class="form-hint">Steps before it are copied with their recorded outputs; it and later steps run again.</span>
        </div>
        <div class="form-field">
          <span class="form-label">App version</span>
          <MultiSelect
            mode="single"
            block
            mono
            name="applicationVersion"
            label="Version"
            noun="versions"
            options={versions.map((v) => ({ value: v, label: shortVersion(v), tag: v === o.applicationVersion ? '(same as source)' : undefined }))}
            selected={o.applicationVersion ? [o.applicationVersion] : []}
            attrs={replan}
          />
          <span class="form-hint">An executor running this version must be up to run the fork.</span>
        </div>
      </div>
    );
  }
  return null;
}

/** The form: everything from the plan, the options, and the confirm button. Swapped as a whole on re-plan. */
/** Resuming a workflow that is still active can run it twice: it needs an explicit confirmation. */
export const isRiskyResume = (kind: ActionKind, status: string) => kind === 'resume' && (status === 'PENDING' || status === 'ENQUEUED');

export function ActionForm(props: ActionFormProps) {
  const { plan } = props;
  const risky = isRiskyResume(plan.kind, plan.currentStatus);
  const o = plan.options ?? {};
  return (
    <form id="action-form" class="action-form" data-component="confirm-gate" method="post" action={props.url} hx-post={props.url} hx-target="#action-form" hx-swap="outerHTML">
      <input type="hidden" name="csrf" value={props.csrf} />
      {plan.kind === 'cancel' && (o.children ?? 0) === 0 && <input type="hidden" name="cancelChildren" value="false" />}
      <div class="action-subject">
        <IdWithCopy value={plan.workflowId} wide />
        <StatusBadge status={plan.currentStatus} layout="inline" />
      </div>
      {props.plan.errorSummary && !payloadsHidden() && <p class="action-err">{props.plan.errorSummary}</p>}

      <Options plan={plan} url={props.url} />

      {props.modal ? (
        <PresentedPlan plan={plan} />
      ) : (
        <>
      <section class="action-section">
        <h3 class="section-title">What will happen</h3>
        <ul class="effects">
          {plan.effects.map((e) => (
            <li>{e}</li>
          ))}
        </ul>
      </section>

      {plan.requires && plan.requires.length > 0 && (
        <Callout tone="info" title="Requires">
          <ul class="callout-list">
            {plan.requires.map((r) => (
              <li>{r}</li>
            ))}
          </ul>
        </Callout>
      )}
      {plan.warnings && plan.warnings.length > 0 && (
        <Callout tone="warn" title="Before you confirm">
          <ul class="callout-list">
            {plan.warnings.map((w) => (
              <li>{w}</li>
            ))}
          </ul>
        </Callout>
      )}

      <section class="action-section">
        <div class="section-head">
          <h3 class="section-title">Exact call</h3>
          <CopyButton value={plan.clientCall} label="Copy the call" />
        </div>
        <pre class="code-block client-call">{plan.clientCall}</pre>
      </section>

        </>
      )}

      {risky && plan.allowed && (
        <label class="check-row confirm-row">
          <input type="checkbox" name="confirmActive" value="yes" />
          <span>I've confirmed the executor running it has stopped (it may run twice otherwise)</span>
        </label>
      )}
      {!plan.allowed && plan.reason && (
        <Callout tone="danger" title="Not available">
          {plan.reason}
        </Callout>
      )}
      {props.error && (
        <Callout tone="danger" title="The action failed">
          {props.error}
        </Callout>
      )}

      <div class="action-foot">
        {props.modal ? (
          <Button variant="ghost" attrs={{ 'data-close': '' }}>
            Close
          </Button>
        ) : (
          <Button variant="ghost" href={props.url.replace(/\/actions\/[a-z]+$/, '')}>
            Back to workflow
          </Button>
        )}
        <Button
          variant="primary"
          type="submit"
          class={plan.kind === 'cancel' ? 'btn-danger' : risky ? 'btn-warn' : undefined}
          disabled={!plan.allowed || (risky && props.modal)}
          loading
          attrs={risky ? { 'data-needs': 'confirmActive' } : undefined}
        >
          {risky ? 'Resume anyway' : TITLE[plan.kind]}
        </Button>
      </div>
    </form>
  );
}

export function ActionDialog(props: Omit<ActionFormProps, 'modal'>) {
  return (
    <Dialog id="action-dialog" title={TITLE[props.plan.kind]} wide={props.plan.kind === 'fork'}>
      <ActionForm {...props} modal={true} />
    </Dialog>
  );
}

export function ActionPage(props: Omit<ActionFormProps, 'modal'> & { shell: ShellContext }) {
  const { app, plan } = props;
  return (
    <Shell
      title={`${TITLE[plan.kind]} · ${plan.workflowId}`}
      ctx={props.shell}
      app={app}
      nav="workflows"
      crumbs={[
        { label: 'Workflows', href: listUrl(app) },
        { label: plan.workflowId, href: workflowUrl(app, plan.workflowId) },
        { label: TITLE[plan.kind] },
      ]}
    >
      <PageHeader title={TITLE[plan.kind]} />
      <Card title="Confirm" class="action-card">
        <div class="card-body">
          <ActionForm {...props} modal={false} />
        </div>
      </Card>
    </Shell>
  );
}

/** Success response for htmx: closes the dialog and announces the result (and refreshes the page data). */
export function ActionDone(props: { app: AppInfo; kind: ActionKind; workflowId: string; newWorkflowId?: string }) {
  const href = (id: string) => workflowUrl(props.app, id);
  return (
    <div id="toasts" hx-swap-oob="beforeend">
      <Toast tone="ok">
        {props.kind === 'fork' && props.newWorkflowId ? (
          <>
            Forked. New workflow <a href={href(props.newWorkflowId)} class="mono">{props.newWorkflowId.slice(0, 13)}</a>
          </>
        ) : (
          `${props.kind === 'cancel' ? 'Cancel' : 'Resume'} requested for ${props.workflowId.slice(0, 13)}.`
        )}
      </Toast>
    </div>
  );
}
