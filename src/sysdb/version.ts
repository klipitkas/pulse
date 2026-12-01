import { createHash } from 'node:crypto';
import { compact } from './query-helpers.js';
import type { EventRow, MessageRow, RawPayload, StepRow, WorkflowDetail, WorkflowRow, WorkflowVersion } from './types.js';

const md5 = (p: RawPayload): string | null => (p.text === null ? null : createHash('md5').update(p.text, 'utf8').digest('hex'));
const byteLen = (p: RawPayload): number | null => (p.text === null ? null : Buffer.byteLength(p.text, 'utf8'));

/**
 * The WorkflowVersion that workflowVersionQuery computes in SQL, from full reads. Used by the fake
 * reader, and by the integration tests to check that both agree on every schema.
 */
export function workflowVersionOf(wf: WorkflowDetail, steps: StepRow[], children: WorkflowRow[], events: EventRow[], messages: MessageRow[]): WorkflowVersion {
  return compact<WorkflowVersion>({
    status: String(wf.status),
    updatedAt: wf.updatedAt,
    startedAt: wf.startedAt,
    completedAt: wf.completedAt,
    recoveryAttempts: wf.recoveryAttempts,
    queue: wf.queue,
    executor: wf.executor,
    delayUntil: wf.delayUntil,
    suspendKey: wf.suspendKey,
    deadlineAt: wf.deadlineAt,
    priority: wf.priority,
    inputs: md5(wf.inputs),
    output: md5(wf.output),
    error: md5(wf.error),
    steps: steps.map((s) => [s.functionId, s.completedAt ?? null, byteLen(s.output), byteLen(s.error), s.childWorkflowId ?? null]),
    children: children.filter((c) => c.id !== wf.id).map((c) => [c.id, String(c.status), c.completedAt ?? null]),
    events: events.map((e) => [e.key, md5(e.value), e.history ? e.history.length : null]),
    messages: messages.map((m) => [m.topic, m.createdAt, m.consumed ?? null, md5(m.message)]),
  });
}
