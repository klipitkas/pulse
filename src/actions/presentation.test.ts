import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildCapabilities } from '../sysdb/capabilities.js';
import type { StepRow, WorkflowDetail } from '../sysdb/types.js';
import { buildPlan, type PlanInput } from './plan.js';
import { stepsSummary } from './presentation.js';
import type { ActionPresentation, ActionParams, PresentedStep } from './types.js';

const caps = buildCapabilities(
  readFileSync(new URL('../sysdb/fixtures/columns-v136.txt', import.meta.url), 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean),
  136,
);
const HASH = '4a97dd2f0c1e9b7a5d3c2e1f00aa11bb';
const payload = (text: string | null = null, serialization: string | null = null) => ({ text, serialization });
const wf = (status: string, extra: Partial<WorkflowDetail> = {}): WorkflowDetail => ({
  id: 'wf-1',
  status,
  name: 'childTask',
  appVersion: HASH,
  createdAt: 1,
  recoveryAttempts: 0,
  inputs: payload('gASV', 'py_pickle'),
  output: payload(),
  error: payload(),
  ...extra,
});
const step = (functionId: number, name: string, opts: { failed?: boolean; child?: string } = {}): StepRow => ({
  functionId,
  name,
  output: payload(opts.failed ? null : '1'),
  error: payload(opts.failed ? 'boom' : null),
  childWorkflowId: opts.child,
});
const TS8 = Array.from({ length: 8 }, (_, i) => step(i, `s${i}`));
const PY4 = [step(1, 'a'), step(2, 'b'), step(3, 'c', { failed: true }), step(4, 'd')];

function present(kind: PlanInput['kind'], status: string, extra: Partial<PlanInput> = {}, params: ActionParams = {}): ActionPresentation {
  const input: PlanInput = { kind, appId: 'app', actionsEnabled: true, caps, workflow: wf(status), steps: TS8, children: 0, ...extra };
  return buildPlan(input, params).presentation;
}

/** DBOS internals that must not leak outside `technical`. */
const INTERNAL = /_dbos_internal_queue|application_version|serialization|py_pickle|forked_from|function_id|operation_outputs|ENQUEUED|PENDING|CANCELLED|client\.|4a97dd2f0c1e/;
function expectPlain(p: ActionPresentation) {
  const visible = [p.headline, p.requirement ?? '', p.steps?.summary ?? '', ...p.callouts.flatMap((c) => [c.title, c.text]), ...p.facts.flatMap((f) => [f.label, f.value, f.note ?? ''])];
  for (const v of visible) expect(v, v).not.toMatch(INTERNAL);
}
const fates = (p: ActionPresentation) => p.steps?.items.map((i) => `${i.functionId}${i.fate === 'reused' ? 'R' : 'X'}`).join(' ');
const fact = (p: ActionPresentation, label: string) => p.facts.find((f) => f.label === label);

describe('stepsSummary plurals', () => {
  const items = (spec: string): PresentedStep[] =>
    spec.split(' ').map((t) => ({ functionId: Number(t.slice(0, -1)), name: 'x', fate: t.endsWith('R') ? 'reused' : 'rerun' }));
  it.each([
    ['0X', 'All 1 step runs again'],
    ['0X 1X', 'All 2 steps run again'],
    ['0R', 'All 1 step reused'],
    ['0R 1R 2R', 'All 3 steps reused'],
    ['0R 1X', 'Step 0 reused · step 1 runs again'],
    ['0R 1R 2R 3X 4X 5X 6X 7X', 'Steps 0–2 reused · steps 3–7 run again'],
    ['1R 3R 4X', '2 steps reused · step 4 runs again'],
  ])('%s → %s', (spec, expected) => expect(stepsSummary(items(spec))).toBe(expected));
});

describe('fork presentation', () => {
  it('from the middle (TS)', () => {
    const p = present('fork', 'SUCCESS', {}, { startStep: 3 });
    expect(p.headline).toBe('Run childTask again as a new workflow, starting at step 3.');
    expect(fates(p)).toBe('0R 1R 2R 3X 4X 5X 6X 7X');
    expect(p.steps?.summary).toBe('Steps 0–2 reused · steps 3–7 run again');
    expect(p.callouts[0]).toEqual({ tone: 'warning', title: '5 steps will run again', text: 'Anything they do (emails, payments, API calls) happens again.' });
    expect(p.facts).toEqual([
      { label: 'New workflow', value: 'New ID, queued' },
      { label: 'Inputs', value: 'Same as the original' },
      { label: 'Version', value: '4a97dd2f', mono: true, copy: HASH, note: 'same as source' },
      { label: 'Queue', value: 'The internal queue', mono: false },
      { label: 'Original workflow', value: 'Unchanged' },
    ]);
    expect(p.requirement).toBe('Needs a running executor on version 4a97dd2f with childTask registered.');
    const tech = Object.fromEntries(p.technical.map((t) => [t.label, t.value]));
    expect(tech).toMatchObject({
      'Client call': 'client.forkWorkflow("wf-1", 3)',
      forked_from: 'wf-1',
      Queue: '_dbos_internal_queue',
      'Input serialization': 'py_pickle',
      'Application version': HASH,
    });
    expectPlain(p);
  });

  it('from the first step (Python numbers from 1): everything runs again', () => {
    const p = present('fork', 'ERROR', { steps: PY4 }, { startStep: 1 });
    expect(p.headline).toBe('Run childTask again from the beginning as a new workflow.');
    expect(fates(p)).toBe('1X 2X 3X 4X');
    expect(p.steps?.summary).toBe('All 4 steps run again');
    expect(p.steps?.items[2]).toEqual({ functionId: 3, name: 'c', fate: 'rerun', failed: true });
    expect(p.steps?.items[0]?.failed).toBeUndefined();
    expectPlain(p);
  });

  it('from the failed Python step (the default) and with one step left', () => {
    const p = present('fork', 'ERROR', { steps: PY4 });
    expect(p.steps?.summary).toBe('Steps 1–2 reused · steps 3–4 run again');
    const one = present('fork', 'ERROR', { steps: PY4 }, { startStep: 4 });
    expect(one.steps?.summary).toBe('Steps 1–3 reused · step 4 runs again');
    expect(one.callouts[0]).toMatchObject({ title: '1 step will run again', text: 'Anything it does (emails, payments, API calls) happens again.' });
  });

  it('past the last step: nothing recorded runs again', () => {
    const p = present('fork', 'SUCCESS', {}, { startStep: 8 });
    expect(p.headline).toBe('Run childTask again as a new workflow, reusing all 8 finished steps.');
    expect(p.steps?.summary).toBe('All 8 steps reused');
    expect(p.callouts[0]).toMatchObject({ tone: 'info', title: 'No finished step runs again' });
    const single = present('fork', 'SUCCESS', { steps: [step(1, 'only')] }, { startStep: 2 });
    expect(single.headline).toBe('Run childTask again as a new workflow, reusing all 1 finished step.');
    expect(single.steps?.summary).toBe('All 1 step reused');
  });

  it('with one recorded step, run again', () => {
    const p = present('fork', 'ERROR', { steps: [step(0, 'only', { failed: true })] }, { startStep: 0 });
    expect(p.steps?.summary).toBe('All 1 step runs again');
    expect(p.callouts[0]?.title).toBe('1 step will run again');
  });

  it('with no steps, a different version, a user queue, children and a running original', () => {
    const p = present('fork', 'PENDING', { steps: [], workflow: wf('PENDING', { queue: 'reports' }) }, { startStep: 0, applicationVersion: 'v2' });
    expect(p.steps).toBeUndefined();
    expect(p.callouts.map((c) => c.title)).toEqual(['The whole workflow runs again', 'The original is still running']);
    expect(fact(p, 'Version')).toEqual({ label: 'Version', value: 'v2', mono: true, copy: 'v2', note: 'source is 4a97dd2f' });
    expect(fact(p, 'Queue')).toEqual({ label: 'Queue', value: 'reports', mono: true });
    expect(p.requirement).toBe('Needs a running executor on version v2 with childTask registered.');
    const kids = present('fork', 'SUCCESS', { steps: [step(0, 'start', { child: 'c1' }), step(1, 'b')] }, { startStep: 1 });
    expect(kids.callouts.map((c) => c.title)).toContain('Child workflows are not re-run');
    expectPlain(p);
  });
});

describe('resume presentation', () => {
  it('cancelled workflow with steps', () => {
    const p = present('resume', 'CANCELLED', { steps: PY4 });
    expect(p.headline).toBe('Queue childTask again so it continues where it stopped.');
    expect(fates(p)).toBe('1R 2R 3R 4R');
    expect(p.steps?.summary).toBe('All 4 steps reused · continues after step 4');
    expect(p.callouts.map((c) => c.tone)).toEqual(['info']);
    expect(fact(p, 'Status')?.value).toBe('Cancelled → Enqueued');
    expect(fact(p, 'Version')).toMatchObject({ value: '4a97dd2f', note: 'unchanged' });
    expect(p.requirement).toBe('Needs a running executor on version 4a97dd2f with childTask registered.');
    expect(p.technical[0]).toEqual({ label: 'Client call', value: 'client.resumeWorkflow("wf-1")' });
    expectPlain(p);
  });
  it('running workflow: may run twice; one step; no steps', () => {
    const p = present('resume', 'PENDING', { steps: [step(1, 'a')] });
    expect(p.callouts[0]).toEqual({
      tone: 'warning',
      title: 'This workflow may run twice',
      text: 'It is still marked as Pending. Resume it only if the process running it has stopped.',
    });
    expect(p.steps?.summary).toBe('All 1 step reused · continues after step 1');
    expect(present('resume', 'CANCELLED', { steps: [] }).steps).toBeUndefined();
    const unversioned = present('resume', 'CANCELLED', { steps: [], workflow: wf('CANCELLED', { appVersion: undefined }) });
    expect(unversioned.requirement).toBe('Needs a running executor with childTask registered.');
    expectPlain(p);
  });
});

describe('cancel presentation', () => {
  it('running workflow with running children cascaded', () => {
    const p = present('cancel', 'PENDING', { children: 4, activeChildren: 3 }, { cancelChildren: true });
    expect(p.headline).toBe('Stop childTask and mark it cancelled.');
    expect(p.steps).toBeUndefined();
    expect(p.requirement).toBeUndefined();
    expect(fact(p, 'Status')?.value).toBe('Pending → Cancelled');
    expect(fact(p, 'Children')?.value).toBe('3 running children are cancelled too');
    expect(p.callouts.map((c) => c.title)).toEqual(['The current step finishes first', 'You can resume it later']);
    expect(p.technical[0]?.value).toBe('client.cancelWorkflow("wf-1", { cancelChildren: true })');
    expectPlain(p);
  });
  it('plurals for one child, and children left running', () => {
    expect(fact(present('cancel', 'PENDING', { children: 1, activeChildren: 1 }, { cancelChildren: true }), 'Children')?.value).toBe(
      '1 running child is cancelled too',
    );
    const left = present('cancel', 'ENQUEUED', { children: 2, activeChildren: 1 });
    expect(left.headline).toBe('Take childTask off the queue and mark it cancelled.');
    expect(left.callouts[0]).toMatchObject({ tone: 'warning', title: '1 running child workflow keeps running' });
    expect(fact(left, 'Children')?.value).toBe('1 running child is left alone');
    expect(present('cancel', 'PENDING', { children: 3, activeChildren: 2 }).callouts.find((c) => c.tone === 'warning')?.title).toBe(
      '2 running child workflows keep running',
    );
    expect(fact(present('cancel', 'PENDING', { children: 0 }), 'Children')).toBeUndefined();
    expectPlain(left);
  });
});
