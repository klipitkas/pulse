// Pure planning: what an action would do to one workflow, and whether it may run now.
// Every rule mirrors @dbos-inc/dbos-sdk 5.7.0; citations are ts:<path>:<line> at tag v5.7 of dbos-transact-ts.

import type { Capabilities, StepRow, WorkflowDetail } from '../sysdb/types.js';
import { isActive, INTERNAL_QUEUE_NAME } from '../sysdb/types.js';
import { checkActionCapability } from './columns.js';
import { buildPresentation, plural } from './presentation.js';
import type { ActionKind, ActionParams, ActionPlan, ForkStepOption } from './types.js';

export const DISABLED_REASON = 'Actions are disabled. Start Pulse with ACTIONS_ENABLED=true to allow cancel, resume and fork.';

/** cancel leaves these unchanged: `AND status NOT IN (CANCELLED, SUCCESS, ERROR)` (ts:src/system_database.ts:2711-2725). */
export const CANCEL_NOOP_STATUSES: readonly string[] = ['CANCELLED', 'SUCCESS', 'ERROR'];
/** resume leaves these unchanged: `AND status NOT IN (SUCCESS, ERROR)` (ts:src/system_database.ts:2733-2766). */
export const RESUME_NOOP_STATUSES: readonly string[] = ['SUCCESS', 'ERROR'];

export interface PlanInput {
  kind: ActionKind;
  appId: string;
  actionsEnabled: boolean;
  caps: Capabilities;
  workflow: WorkflowDetail;
  /** Recorded steps ordered by function_id (only needed for fork). */
  steps: StepRow[];
  /** Direct children (only needed for cancel). */
  children: number;
  /** Direct children that are still active (ENQUEUED, PENDING, DELAYED, SUSPENDED). */
  activeChildren?: number;
  /** Distinct application versions in this app (fork version picker). */
  appVersions?: string[];
}

const q = (s: string) => JSON.stringify(s);

/** fork: start steps the SDK accepts meaningfully: every recorded function_id, plus one past the last (copy all). */
export function forkStartSteps(steps: StepRow[]): number[] {
  if (steps.length === 0) return [0];
  const ids = [...new Set(steps.map((s) => s.functionId))].sort((a, b) => a - b);
  return [...ids, ids[ids.length - 1]! + 1];
}

/**
 * Default start step: the first step that recorded an error (re-run from the failure), otherwise the first
 * recorded step (a full re-run). Never assumes function_id starts at 0: Python starts at 1.
 */
export function defaultForkStartStep(steps: StepRow[]): number {
  const failed = steps.find((s) => s.error.text !== null);
  if (failed) return failed.functionId;
  return steps[0]?.functionId ?? 0;
}

export function clientCallFor(kind: ActionKind, workflowId: string, params: ActionParams): string {
  switch (kind) {
    case 'cancel':
      return `client.cancelWorkflow(${q(workflowId)}, { cancelChildren: ${params.cancelChildren === true} })`;
    case 'resume':
      return `client.resumeWorkflow(${q(workflowId)})`;
    case 'fork': {
      const opts = params.applicationVersion !== undefined ? `, { applicationVersion: ${q(params.applicationVersion)} }` : '';
      return `client.forkWorkflow(${q(workflowId)}, ${params.startStep ?? 0}${opts})`;
    }
  }
}

function versionRequirement(version: string | undefined, name: string): string {
  return version
    ? `An executor running application version ${q(version)} with workflow ${q(name)} registered must be up to pick this up: executors only dequeue workflows of their own application_version.`
    : `An executor with workflow ${q(name)} registered must be up to pick this up (this workflow has no application_version, so any executor version may take it).`;
}

/** Builds the plan. `params` are the operator's choices (dialog defaults when absent). */
export function buildPlan(input: PlanInput, params: ActionParams = {}): ActionPlan {
  const { kind, appId, workflow: wf } = input;
  const status = String(wf.status);
  const base = { kind, workflowId: wf.id, appId, currentStatus: status };
  const block: string[] = [];
  if (!input.actionsEnabled) block.push(DISABLED_REASON);
  const cap = checkActionCapability(kind, input.caps);
  if (!cap.ok) block.push(cap.reason);

  let plan: Omit<ActionPlan, 'presentation'>;
  if (kind === 'cancel') plan = planCancel(input, params, base);
  else if (kind === 'resume') plan = planResume(input, base);
  else plan = planFork(input, params, base);
  const presentation = buildPresentation(kind, input, {
    cancelChildren: params.cancelChildren === true,
    startStep: params.startStep ?? defaultForkStartStep(input.steps),
    applicationVersion: params.applicationVersion,
    clientCall: plan.clientCall,
  });

  // Order: disabled > capability > status/params (the first reason is the one to fix first).
  if (plan.reason) block.push(plan.reason);
  const reason = block[0];
  return reason ? { ...plan, presentation, allowed: false, reason } : { ...plan, presentation, allowed: true, reason: undefined };
}

type Base = Pick<ActionPlan, 'kind' | 'workflowId' | 'appId' | 'currentStatus'>;
type PlanBody = Omit<ActionPlan, 'presentation'>;

function planCancel(input: PlanInput, params: ActionParams, base: Base): PlanBody {
  const wf = input.workflow;
  const status = base.currentStatus;
  const cancelChildren = params.cancelChildren === true;
  const effects: string[] = [];
  const warnings: string[] = [];
  let reason: string | undefined;

  if (CANCEL_NOOP_STATUSES.includes(status)) {
    reason = `The workflow is already ${status}. DBOSClient.cancelWorkflow leaves SUCCESS, ERROR and CANCELLED workflows unchanged, so cancelling it would do nothing.`;
  }
  effects.push(
    `Sets the status from ${status} to CANCELLED and stamps completed_at with the current time.`,
    'Clears its deduplication ID, its executor claim and any suspend key; anything waiting on its result (getResult) is woken and sees the cancellation.',
  );
  if (status === 'ENQUEUED' || status === 'DELAYED') {
    effects.push(`It leaves queue ${q(wf.queue ?? INTERNAL_QUEUE_NAME)} and will not start unless it is resumed.`);
  } else if (status === 'PENDING' || status === 'SUSPENDED') {
    // Checked before each step attempt (ts:src/dbos-executor.ts:1155) and in DBOS operations such as sleep/recv.
    effects.push('The executor running it stops at its next DBOS operation (step, sleep, recv, …). Code already running inside a step is not interrupted.');
  }
  if (cancelChildren) {
    // Level-by-level cascade over parent_workflow_id (ts:src/system_database.ts:2692-2709).
    effects.push(
      `Also cancels its descendants, level by level (${plural(input.children, 'direct child', 'direct children')}); descendants that are already SUCCESS, ERROR or CANCELLED are left as they are.`,
    );
  } else if (input.children > 0) {
    warnings.push(`It has ${plural(input.children, 'child workflow')}, which keep running unless you also cancel children.`);
  }
  effects.push('Recorded steps, inputs and outputs are kept, so it can be resumed later.');

  return {
    ...base,
    allowed: reason === undefined,
    reason,
    effects,
    clientCall: clientCallFor('cancel', wf.id, { cancelChildren }),
    warnings: warnings.length ? warnings : undefined,
    options: { children: input.children, cancelChildren },
  };
}

function planResume(input: PlanInput, base: Base): PlanBody {
  const wf = input.workflow;
  const status = base.currentStatus;
  const effects: string[] = [];
  const warnings: string[] = [];
  let reason: string | undefined;

  if (RESUME_NOOP_STATUSES.includes(status)) {
    reason = `The workflow is ${status}. DBOSClient.resumeWorkflow leaves SUCCESS and ERROR workflows unchanged; fork it to run it again.`;
  }
  // The row keeps its queue, or gets the internal one (COALESCE($2, queue_name, _dbos_internal_queue), :2755).
  const queue = wf.queue ?? INTERNAL_QUEUE_NAME;
  effects.push(
    `Sets the status from ${status} to ENQUEUED on queue ${q(queue)}${wf.queue ? '' : ' (the internal queue every DBOS SDK polls)'}${queue === INTERNAL_QUEUE_NAME ? '' : '; it waits its turn under that queue’s limits'}.`,
    'Resets recovery attempts to 0 and clears its deadline, deduplication ID, executor claim, suspend key and completed_at. A workflow timeout, if set, starts again when it is dequeued.',
    'When an executor dequeues it, the workflow function runs again from the start: steps already recorded return their saved outputs without running again, and execution continues from the first unrecorded step.',
  );
  if (isActive(status)) {
    warnings.push(
      `It is ${status}, not stopped. Resuming re-enqueues it anyway; do this only for a workflow whose executor is gone, or it may run twice concurrently.`,
    );
  }
  return {
    ...base,
    allowed: reason === undefined,
    reason,
    effects,
    clientCall: clientCallFor('resume', wf.id, {}),
    requires: [versionRequirement(wf.appVersion, wf.name)],
    warnings: warnings.length ? warnings : undefined,
  };
}

function planFork(input: PlanInput, params: ActionParams, base: Base): PlanBody {
  const wf = input.workflow;
  const steps = input.steps;
  const valid = forkStartSteps(steps);
  const startStep = params.startStep ?? defaultForkStartStep(steps);
  const applicationVersion = params.applicationVersion ?? undefined;
  const targetVersion = applicationVersion ?? wf.appVersion;
  const effects: string[] = [];
  const warnings: string[] = [];
  let reason: string | undefined;

  if (!Number.isSafeInteger(startStep) || !valid.includes(startStep)) {
    reason = `Start step ${String(startStep)} is not valid for this workflow; choose one of: ${valid.join(', ')}.`;
  }
  const copied = steps.filter((s) => s.functionId < startStep);
  const rerun = steps.filter((s) => s.functionId >= startStep);
  const at = steps.find((s) => s.functionId === startStep);

  // bulkForkWorkflows (ts:src/system_database.ts:3226+): a new status row, ENQUEUED, inheriting queue/key/priority.
  effects.push(
    `Creates a new workflow with a new random ID, status ENQUEUED on queue ${q(wf.queue ?? INTERNAL_QUEUE_NAME)}, same name ${q(wf.name)}, and forked_from = ${q(wf.id)}.`,
    `Copies the original's inputs as stored${wf.inputs.serialization ? ` (serialization ${q(wf.inputs.serialization)})` : ''}; they are not decoded or changed.`,
  );
  if (copied.length > 0) {
    effects.push(
      `Copies ${plural(copied.length, 'recorded step')} with function_id < ${startStep} (${copied.map((s) => `${s.functionId} ${s.name}`).join(', ')}) with their saved outputs; they will not run again. Events and streams written by those steps are copied too.`,
    );
  } else {
    effects.push('Copies no steps: the fork runs the workflow from the beginning.');
  }
  if (rerun.length > 0) {
    effects.push(
      `Runs again from step ${startStep}${at ? ` (${at.name})` : ''}: ${plural(rerun.length, 'recorded step')} will execute again, with their side effects.`,
    );
  } else if (steps.length > 0) {
    effects.push('Copies every recorded step: the fork replays them and continues after the last one.');
  }
  effects.push(
    `Runs as application version ${targetVersion ? q(targetVersion) : '(none)'}${applicationVersion && applicationVersion !== wf.appVersion ? ` instead of the original's ${q(wf.appVersion ?? '(none)')}` : ''}.`,
    'The original workflow is not changed, except that it is marked as forked from.',
  );
  if (copied.some((s) => s.childWorkflowId)) {
    warnings.push('Some copied steps started or awaited child workflows: the fork keeps their recorded results and does not re-run those children.');
  }
  if (isActive(String(wf.status))) {
    warnings.push(`The original is still ${String(wf.status)} and keeps running; the fork runs independently of it.`);
  }

  const options: ActionPlan['options'] = {
    steps: steps.map((s): ForkStepOption => ({ functionId: s.functionId, name: s.name, failed: s.error.text !== null })),
    startStep,
    applicationVersion: wf.appVersion,
    applicationVersions: input.appVersions,
  };
  return {
    ...base,
    allowed: reason === undefined,
    reason,
    effects,
    clientCall: clientCallFor('fork', wf.id, { startStep, applicationVersion }),
    requires: [versionRequirement(targetVersion, wf.name)],
    warnings: warnings.length ? warnings : undefined,
    options,
  };
}

/** Normalizes untrusted params for one kind; returns an error message for invalid input. */
export function normalizeParams(
  kind: ActionKind,
  raw: ActionParams,
  opts: { requireStartStep?: boolean } = {},
): { params: ActionParams } | { error: string } {
  if (kind === 'cancel') {
    if (raw.cancelChildren !== undefined && typeof raw.cancelChildren !== 'boolean') return { error: 'cancelChildren must be a boolean' };
    return { params: { cancelChildren: raw.cancelChildren === true } };
  }
  if (kind === 'resume') return { params: {} };
  const params: ActionParams = {};
  if (raw.startStep !== undefined) {
    if (typeof raw.startStep !== 'number' || !Number.isSafeInteger(raw.startStep) || raw.startStep < 0) {
      return { error: 'startStep must be a non-negative integer' };
    }
    params.startStep = raw.startStep;
  } else if (opts.requireStartStep) {
    return { error: 'startStep is required for fork' };
  }
  if (raw.applicationVersion !== undefined && raw.applicationVersion !== '') {
    // eslint-disable-next-line no-control-regex
    if (typeof raw.applicationVersion !== 'string' || raw.applicationVersion.length > 256 || /[\u0000-\u001f\u007f]/.test(raw.applicationVersion)) {
      return { error: 'applicationVersion must be a printable string of at most 256 characters' };
    }
    params.applicationVersion = raw.applicationVersion;
  }
  return { params };
}
