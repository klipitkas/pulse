import { Icon } from './Icon.js';
import { StatusDot } from './StatusDot.js';
import { Mono } from './IdText.js';

export type StepFate = 'reused' | 'rerun' | 'skipped';
export interface StepChip {
  functionId: number;
  name: string;
  fate: StepFate;
  failed?: boolean;
}

type Item = { kind: 'step'; step: StepChip } | { kind: 'gap'; from: number; to: number; count: number };

/** Collapse the middle of long same-fate runs ("0 … 12") so a 40+ step strip stays short. */
export function collapseSteps(steps: StepChip[], keep = 2, threshold = 24): Item[] {
  if (steps.length <= threshold) return steps.map((step) => ({ kind: 'step', step }));
  const out: Item[] = [];
  let i = 0;
  while (i < steps.length) {
    let j = i;
    while (j + 1 < steps.length && steps[j + 1]!.fate === steps[i]!.fate && !steps[j + 1]!.failed) j++;
    const run = steps.slice(i, j + 1);
    if (run.length > keep * 2 + 1) {
      out.push(...run.slice(0, keep).map((step) => ({ kind: 'step' as const, step })));
      const hidden = run.slice(keep, run.length - keep);
      out.push({ kind: 'gap', from: hidden[0]!.functionId, to: hidden.at(-1)!.functionId, count: hidden.length });
      out.push(...run.slice(run.length - keep).map((step) => ({ kind: 'step' as const, step })));
    } else out.push(...run.map((step) => ({ kind: 'step' as const, step })));
    i = j + 1;
  }
  return out;
}

const FATE_LABEL: Record<StepFate, string> = { reused: 'reused (copied, not run again)', rerun: 'runs again', skipped: 'skipped' };

/** Fork preview: one chip per step, reused (muted, check) vs run again (amber, ↻); failed steps get a red dot. */
export function StepStrip(props: { steps: StepChip[]; summary?: string }) {
  return (
    <div class="step-strip">
      <ol class="step-chips" aria-label="Steps">
        {collapseSteps(props.steps).map((it) =>
          it.kind === 'gap' ? (
            <li class="step-chip step-chip-gap" title={`Steps ${it.from}–${it.to} (${it.count})`}>
              <Mono>…</Mono>
            </li>
          ) : (
            <li class={`step-chip fate-${it.step.fate}`} title={`${it.step.functionId} · ${it.step.name}: ${FATE_LABEL[it.step.fate]}${it.step.failed ? ' · failed' : ''}`}>
              {it.step.fate === 'reused' ? <Icon name="check" class="icon chip-icon" /> : <Icon name="rerun" class="icon chip-icon" />}
              {it.step.failed && <StatusDot status="ERROR" />}
              <span class="mono chip-id">{it.step.functionId}</span>
              <span class="chip-name">{it.step.name}</span>
            </li>
          ),
        )}
      </ol>
      {props.summary && <p class="step-strip-summary">{props.summary}</p>}
    </div>
  );
}
