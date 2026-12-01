// Public types of the actions module.

export type ActionKind = 'cancel' | 'resume' | 'fork';
export const ACTION_KINDS: readonly ActionKind[] = ['cancel', 'resume', 'fork'];

export interface ForkStepOption {
  functionId: number;
  name: string;
  /** The step recorded an error (a natural place to fork from). */
  failed: boolean;
}

export interface PresentedStep {
  functionId: number;
  name: string;
  /** reused: its recorded result is kept and it does not run; rerun: it executes again; skipped: reserved, not produced today. */
  fate: 'reused' | 'rerun' | 'skipped';
  failed?: boolean;
}

/** Plain-language dialog content. No DBOS internals outside `technical`. */
export interface ActionPresentation {
  /** One plain sentence, e.g. "Run childTask again as a new workflow, starting at step 3." */
  headline: string;
  /** fork: the step-fate split; resume: the steps it will not repeat. Omitted when there are no recorded steps, and for cancel. */
  steps?: {
    items: PresentedStep[];
    /** e.g. "Steps 0–2 reused · steps 3–7 run again", "All 1 step runs again". */
    summary: string;
  };
  callouts: { tone: 'warning' | 'info'; title: string; text: string }[];
  facts: { label: string; value: string; mono?: boolean; copy?: string; note?: string }[];
  /** One plain sentence, e.g. "Needs a running executor on version 4a97dd2f with childTask registered." Omitted for cancel. */
  requirement?: string;
  /** Everything internal: the exact client call, queue names, columns, serialization, full versions. */
  technical: { label: string; value: string }[];
}

export interface ActionPlan {
  kind: ActionKind;
  workflowId: string;
  appId: string;
  /** One-line error of a failed workflow, for the dialog header. */
  errorSummary?: string;
  /** Whether execute() would run now. */
  allowed: boolean;
  /** Why not: disabled, capability (schema too old), or status. */
  reason?: string;
  currentStatus: string;
  /** Plain-English bullets of exactly what will happen. */
  effects: string[];
  /** The exact client call, e.g. `client.cancelWorkflow("abc", { cancelChildren: false })`. */
  clientCall: string;
  /** Conditions outside Pulse's control, e.g. which app version must be running. */
  requires?: string[];
  /** Things the operator should know but that do not block the action. */
  warnings?: string[];
  /** Structured, plain-language version of effects/requires/warnings for the dialog. */
  presentation: ActionPresentation;
  options?: {
    /** cancel: number of direct children (parent_workflow_id = this workflow). */
    children?: number;
    /** cancel: default for the cascade checkbox. */
    cancelChildren?: boolean;
    /** fork: valid start steps, in order. Steps with function_id < startStep are copied, the rest re-run. */
    steps?: ForkStepOption[];
    /** fork: the start step the dialog preselects. */
    startStep?: number;
    /** fork: the source workflow's application_version (the default target). */
    applicationVersion?: string;
    /** fork: other versions seen in this app, for the version picker. */
    applicationVersions?: string[];
  };
}

export interface ActionParams {
  startStep?: number;
  cancelChildren?: boolean;
  applicationVersion?: string;
}

export interface ActionResult {
  ok: boolean;
  /** pulse.audit_log id. Undefined only when actions are disabled (nothing is contacted, nothing is written). */
  auditId?: string;
  newWorkflowId?: string;
  error?: string;
}

export type AuditStatus = 'pending' | 'ok' | 'error';

export interface AuditEntry {
  id: string;
  /** epoch ms */
  at: number;
  actor: string;
  appId: string;
  action: ActionKind;
  workflowId: string;
  params: Record<string, unknown>;
  status: AuditStatus;
  error?: string;
  newWorkflowId?: string;
  durationMs?: number;
}

/** Thrown by plan/execute for an app id that is not configured (web: 404). */
export class UnknownAppError extends Error {
  override name = 'UnknownAppError';
}
/** Thrown by plan for a workflow id that does not exist in the app (web: 404). */
export class WorkflowNotFoundError extends Error {
  override name = 'WorkflowNotFoundError';
}
