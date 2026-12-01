// Data for the workflow detail page and its live region.
//
// A live check reads only the workflow's version (status, timings, md5 of each payload, step and
// child metadata: SysDbReader.workflowVersion) and fingerprints that. The full read, payloads
// included, runs only when the fingerprint moved, and the fragment then re-sends only the payload
// cards whose own part of the fingerprint moved (the others are kept in the page with hx-preserve).
import { ACTION_KINDS, buttonStates, presentCapabilities, type ActionButtonState, type ActionService, type AppActions, type AuditEntry } from '../actions/index.js';
import type { AppInfo } from '../registry.js';
import { isActive, type SysDbReader, type WorkflowVersion } from '../sysdb/types.js';
import { fingerprint } from './fingerprint.js';
import type { SharedReads } from './shared-reads.js';
import type { WorkflowData } from './views/workflow.js';

/** Payload cards that a live swap can keep when their part of the fingerprint is unchanged. */
export const KEEPABLE = ['inputs', 'output', 'events', 'messages'] as const;
export type KeepablePart = (typeof KEEPABLE)[number];

export interface DetailVersion {
  version: WorkflowVersion;
  audit: AuditEntry[];
  buttons: ActionButtonState[];
  appActions: AppActions;
  /** main.inputs.output.events.messages: each part a short hash. */
  fp: string;
}

export interface DetailDeps {
  app: AppInfo;
  reader: SysDbReader;
  actions?: ActionService;
  actionsEnabled: boolean;
  /** Shared reads across viewers (keyed by the app's change token); see shared-reads.ts. */
  shared?: SharedReads;
  token?: () => string | undefined;
}

/**
 * The fingerprint, part by part. Nothing time-derived (durations tick client-side). A card's part
 * includes whether the card is shown, so a kept card always exists in the page it is kept from.
 */
export function detailFingerprint(v: WorkflowVersion, audit: AuditEntry[], buttons: ActionButtonState[]): string {
  const live = isActive(v.status);
  const ioShown = live || v.events.length > 0 || v.messages.length > 0;
  const main = fingerprint([
    v.status, v.updatedAt, v.completedAt, v.startedAt, v.recoveryAttempts, v.queue, v.executor, v.delayUntil, v.suspendKey, v.deadlineAt, v.priority, v.error,
    v.steps, v.children,
    audit.map((a) => [a.id, a.status]),
    buttons.map((b) => b.allowed),
  ]);
  const parts: Record<KeepablePart, unknown> = {
    inputs: [v.inputs],
    output: [v.output, live],
    events: [ioShown, v.events],
    messages: [ioShown, v.messages],
  };
  return [main, ...KEEPABLE.map((k) => fingerprint(parts[k]))].join('.');
}

/** The cards the page already shows as they are now: the parts of its fingerprint that still match. */
export function keptParts(clientFp: string | undefined, fp: string): Set<KeepablePart> {
  const kept = new Set<KeepablePart>();
  if (!clientFp) return kept;
  const mine = fp.split('.');
  const theirs = clientFp.split('.');
  if (theirs.length !== mine.length) return kept;
  // Access-tag prefix on segment 0 ("v-" vs "h-"): if payload visibility changed, keep nothing.
  const tagOf = (s: string | undefined) => (s?.startsWith('v-') || s?.startsWith('h-') ? s.slice(0, 2) : '');
  if (tagOf(theirs[0]) !== tagOf(mine[0])) return kept;
  KEEPABLE.forEach((k, i) => {
    if (theirs[i + 1] === mine[i + 1]) kept.add(k);
  });
  return kept;
}

/** The light read: everything the fingerprint needs, no payloads. Null when the workflow doesn't exist. */
export async function loadDetailVersion(d: DetailDeps, id: string): Promise<DetailVersion | null> {
  const share = <T>(key: string, load: () => Promise<T>): Promise<T> => (d.shared ? d.shared.get(`${d.app.id}\u0000${key}`, d.token?.(), load) : load());
  const [version, caps, audit] = await Promise.all([
    share(`wfv:${id}`, () => d.reader.workflowVersion(id)),
    d.reader.capabilities(),
    d.actions ? share(`audit:${id}`, () => d.actions!.recentAudit(d.app.id, { workflowId: id, limit: 20 }).catch(() => [] as AuditEntry[])) : Promise.resolve([] as AuditEntry[]),
  ]);
  if (!version) return null;
  const appActions = presentCapabilities(caps, d.app.language, d.actionsEnabled && d.actions !== undefined);
  const buttons = d.actions
    ? buttonStates(appActions, version.status)
    : ACTION_KINDS.map((kind) => ({ kind, allowed: false, reason: 'Actions are not available in this server.' }));
  return { version, audit, buttons, appActions, fp: detailFingerprint(version, audit, buttons) };
}

/**
 * The full read for a version. Runs after the version read and is shared per fingerprint, so what is
 * rendered is never older than the fingerprint it is labelled with. Step outputs are left out (step
 * bodies load on demand), except for failed steps (rendered open) and sleeps (their wake-up time).
 */
export async function loadDetailData(d: DetailDeps, id: string, v: DetailVersion): Promise<WorkflowData | null> {
  const read = async (): Promise<WorkflowData | null> => {
    const [wf, steps, children, events, messages] = await Promise.all([
      d.reader.getWorkflow(id),
      d.reader.listSteps(id, { payloads: 'failed' }),
      d.reader.listChildren(id),
      d.reader.listEvents(id),
      d.reader.listMessages(id),
    ]);
    if (!wf) return null;
    return { wf, steps, children: children.filter((ch) => ch.id !== id), events, messages, audit: v.audit, buttons: v.buttons, appActions: v.appActions };
  };
  return d.shared ? d.shared.get(`${d.app.id}\u0000wf:${id}:${v.fp}`, d.token?.(), read) : read();
}
