// Plain-language view of an action plan, for the confirmation dialog. DBOS internals (queue/column names,
// serialization tags, full version hashes, client calls) only appear in `technical`.

import { plural, shortVersion } from '../shared/format.js';
import { statusMeta } from '../shared/status.js';
import { isActive, INTERNAL_QUEUE_NAME, type StepRow } from '../sysdb/types.js';
import type { ActionKind, ActionPresentation, PresentedStep } from './types.js';
import type { PlanInput } from './plan.js';


/** "1 step" / "3 steps". */
export { plural };
const verb = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** Status words for facts: the UI's one vocabulary (the StatusBadge labels). */
const statusWord = (s: string) => statusMeta(s).label;

const queueLabel = (queue: string | undefined) => (!queue || queue === INTERNAL_QUEUE_NAME ? 'The internal queue' : queue);

/** "Step 3" / "Steps 0–2" for a contiguous run of ids, otherwise "3 steps". */
function stepRange(ids: number[]): string {
  if (ids.length === 1) return `Step ${ids[0]}`;
  const first = ids[0]!;
  const last = ids[ids.length - 1]!;
  return last - first + 1 === ids.length ? `Steps ${first}–${last}` : plural(ids.length, 'step');
}
const lower = (s: string) => s.charAt(0).toLowerCase() + s.slice(1);

/** "Steps 0–2 reused · steps 3–7 run again" / "All 1 step runs again" / "All 4 steps reused". */
export function stepsSummary(items: PresentedStep[]): string {
  const reused = items.filter((i) => i.fate === 'reused').map((i) => i.functionId);
  const rerun = items.filter((i) => i.fate === 'rerun').map((i) => i.functionId);
  if (rerun.length === 0) return `All ${plural(reused.length, 'step')} reused`;
  if (reused.length === 0) return `All ${plural(rerun.length, 'step')} ${verb(rerun.length, 'runs', 'run')} again`;
  return `${stepRange(reused)} reused · ${lower(stepRange(rerun))} ${verb(rerun.length, 'runs', 'run')} again`;
}

function requirementFor(version: string | undefined, name: string): string {
  return version
    ? `Needs a running executor on version ${shortVersion(version)} with ${name} registered.`
    : `Needs a running executor with ${name} registered.`;
}

export interface ResolvedParams {
  cancelChildren: boolean;
  startStep: number;
  applicationVersion?: string;
  clientCall: string;
}

export function buildPresentation(kind: ActionKind, input: PlanInput, p: ResolvedParams): ActionPresentation {
  if (kind === 'cancel') return presentCancel(input, p);
  if (kind === 'resume') return presentResume(input, p);
  return presentFork(input, p);
}

function presentCancel(input: PlanInput, p: ResolvedParams): ActionPresentation {
  const wf = input.workflow;
  const status = String(wf.status);
  const queued = status === 'ENQUEUED' || status === 'DELAYED';
  const callouts: ActionPresentation['callouts'] = [];
  if (status === 'PENDING' || status === 'SUSPENDED') {
    callouts.push({ tone: 'info', title: 'The current step finishes first', text: 'It stops before its next step. Code that is already running is not interrupted.' });
  }
  const running = input.activeChildren ?? 0;
  if (!p.cancelChildren && running > 0) {
    callouts.push({
      tone: 'warning',
      title: `${plural(running, 'running child workflow')} ${verb(running, 'keeps', 'keep')} running`,
      text: 'Choose to cancel children too if they should stop as well.',
    });
  }
  callouts.push({ tone: 'info', title: 'You can resume it later', text: 'Its progress so far is kept.' });

  const facts: ActionPresentation['facts'] = [{ label: 'Status', value: `${statusWord(status)} → Cancelled` }];
  if (p.cancelChildren) {
    facts.push({
      label: 'Children',
      value: running === 0 ? 'None running' : `${plural(running, 'running child', 'running children')} ${verb(running, 'is', 'are')} cancelled too`,
      note: 'and their children, all the way down',
    });
  } else if (input.children > 0) {
    facts.push({ label: 'Children', value: running === 0 ? 'None running' : `${plural(running, 'running child', 'running children')} ${verb(running, 'is', 'are')} left alone` });
  }

  return {
    headline: queued ? `Take ${wf.name} off the queue and mark it cancelled.` : `Stop ${wf.name} and mark it cancelled.`,
    callouts,
    facts,
    technical: [
      { label: 'Client call', value: p.clientCall },
      { label: 'Status change', value: `${status} → CANCELLED (completed_at = now)` },
      { label: 'Cleared', value: 'deduplication_id, owner_xid, started_at_epoch_ms, suspend_key' },
      ...(wf.queue ? [{ label: 'Queue', value: wf.queue }] : []),
      { label: 'Cascade', value: p.cancelChildren ? `parent_workflow_id, level by level (${plural(input.children, 'direct child', 'direct children')})` : 'off' },
    ],
  };
}

function presentResume(input: PlanInput, p: ResolvedParams): ActionPresentation {
  const wf = input.workflow;
  const status = String(wf.status);
  const queue = wf.queue ?? INTERNAL_QUEUE_NAME;
  const callouts: ActionPresentation['callouts'] = [];
  if (isActive(status)) {
    callouts.push({
      tone: 'warning',
      title: 'This workflow may run twice',
      text: `It is still marked as ${statusWord(status)}. Resume it only if the process running it has stopped.`,
    });
  }
  let steps: ActionPresentation['steps'];
  if (input.steps.length > 0) {
    const items = input.steps.map((s): PresentedStep => ({ functionId: s.functionId, name: s.name, fate: 'reused', failed: s.error.text !== null || undefined }));
    const last = items[items.length - 1]!.functionId;
    steps = { items, summary: `${stepsSummary(items)} · continues after step ${last}` };
    callouts.push({ tone: 'info', title: 'Finished steps are not repeated', text: 'It picks up after the last step it finished.' });
  }
  const facts: ActionPresentation['facts'] = [
    { label: 'Status', value: `${statusWord(status)} → Enqueued` },
    { label: 'Queue', value: queueLabel(queue), mono: queue !== INTERNAL_QUEUE_NAME },
    { label: 'Recovery attempts', value: 'Reset to 0' },
  ];
  if (wf.appVersion) facts.push({ label: 'Version', value: shortVersion(wf.appVersion), mono: true, copy: wf.appVersion, note: 'unchanged' });
  return {
    headline: `Queue ${wf.name} again so it continues where it stopped.`,
    steps,
    callouts,
    facts,
    requirement: requirementFor(wf.appVersion, wf.name),
    technical: [
      { label: 'Client call', value: p.clientCall },
      { label: 'Status change', value: `${status} → ENQUEUED` },
      { label: 'Queue', value: queue },
      { label: 'Reset', value: 'recovery_attempts = 0' },
      { label: 'Cleared', value: 'workflow_deadline_epoch_ms, deduplication_id, owner_xid, started_at_epoch_ms, suspend_key, completed_at, archive_pending' },
      { label: 'Application version', value: wf.appVersion ?? '(none)' },
    ],
  };
}

function presentFork(input: PlanInput, p: ResolvedParams): ActionPresentation {
  const wf = input.workflow;
  const steps: StepRow[] = input.steps;
  const start = p.startStep;
  const items = steps.map(
    (s): PresentedStep => ({ functionId: s.functionId, name: s.name, fate: s.functionId < start ? 'reused' : 'rerun', failed: s.error.text !== null || undefined }),
  );
  const reused = items.filter((i) => i.fate === 'reused').length;
  const rerun = items.length - reused;
  const target = p.applicationVersion ?? wf.appVersion;
  const queue = wf.queue ?? INTERNAL_QUEUE_NAME;

  let headline: string;
  if (items.length === 0 || reused === 0) headline = `Run ${wf.name} again from the beginning as a new workflow.`;
  else if (rerun === 0) headline = `Run ${wf.name} again as a new workflow, reusing all ${plural(reused, 'finished step')}.`;
  else headline = `Run ${wf.name} again as a new workflow, starting at step ${start}.`;

  const callouts: ActionPresentation['callouts'] = [];
  if (items.length === 0) {
    callouts.push({ tone: 'warning', title: 'The whole workflow runs again', text: 'Anything it does (emails, payments, API calls) happens again.' });
  } else if (rerun > 0) {
    callouts.push({
      tone: 'warning',
      title: `${plural(rerun, 'step')} will run again`,
      text: 'Anything ' + verb(rerun, 'it does', 'they do') + ' (emails, payments, API calls) happens again.',
    });
  } else {
    callouts.push({ tone: 'info', title: 'No finished step runs again', text: 'The new workflow reuses every finished step and continues after the last one.' });
  }
  if (steps.some((s) => s.functionId < start && s.childWorkflowId)) {
    callouts.push({ tone: 'info', title: 'Child workflows are not re-run', text: 'Reused steps that started or waited on child workflows keep their recorded results.' });
  }
  if (isActive(String(wf.status))) {
    callouts.push({ tone: 'info', title: 'The original is still running', text: 'The new workflow runs independently of it.' });
  }

  const sameVersion = !p.applicationVersion || p.applicationVersion === wf.appVersion;
  const facts: ActionPresentation['facts'] = [
    { label: 'New workflow', value: 'New ID, queued' },
    { label: 'Inputs', value: 'Same as the original' },
  ];
  if (target) {
    facts.push({
      label: 'Version',
      value: shortVersion(target),
      mono: true,
      copy: target,
      note: sameVersion ? 'same as source' : `source is ${wf.appVersion ? shortVersion(wf.appVersion) : 'unversioned'}`,
    });
  }
  facts.push({ label: 'Queue', value: queueLabel(queue), mono: queue !== INTERNAL_QUEUE_NAME }, { label: 'Original workflow', value: 'Unchanged' });

  return {
    headline,
    steps: items.length ? { items, summary: stepsSummary(items) } : undefined,
    callouts,
    facts,
    requirement: requirementFor(target, wf.name),
    technical: [
      { label: 'Client call', value: p.clientCall },
      { label: 'Start step', value: `${start} (function_id < ${start} copied from operation_outputs, streams, workflow_events_history)` },
      { label: 'forked_from', value: wf.id },
      { label: 'Queue', value: queue },
      { label: 'Input serialization', value: wf.inputs.serialization ?? 'NULL (app default)' },
      { label: 'Application version', value: target ?? '(none)' },
      ...(sameVersion ? [] : [{ label: 'Source application version', value: wf.appVersion ?? '(none)' }]),
    ],
  };
}
