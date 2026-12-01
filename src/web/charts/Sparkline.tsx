import { count } from '../format.js';
import { fix2 as fix } from './scale.js';

export interface SparklineProps {
  /** Oldest first. `null` is a gap (e.g. a failure rate in a bucket with no finished workflows). */
  values: (number | null)[];
  /** What the line shows, e.g. "Failed per hour". Prefixes the aria-label. */
  label: string;
  /** Status tone class for the line; default is the neutral accent. */
  tone?: string;
  /** Formats values in the aria-label. Default: integer counts. */
  format?: (v: number) => string;
}

const W = 100;
const H = 24;
const PAD = 2;

/**
 * Tiny trend line with a faint area wash, for stat tiles. Stretched to its CSS box
 * (`preserveAspectRatio="none"`) with a non-scaling 2px stroke; the y-range starts at 0 so a flat
 * low series doesn't look dramatic. Fewer than two points, or no non-zero value, draws a flat baseline.
 */
export function Sparkline(props: SparklineProps) {
  const fmt = props.format ?? count;
  const present = props.values.filter((v): v is number => v !== null && Number.isFinite(v));
  const tone = props.tone ?? 'tone-accent';
  const max = present.length ? Math.max(...present) : 0;
  const flat = props.values.length < 2 || max <= 0;
  const aria = present.length
    ? `${props.label}: ${present.length} points, low ${fmt(Math.min(...present))}, high ${fmt(max)}, latest ${fmt(present[present.length - 1]!)}`
    : `${props.label}: no data`;

  if (flat) {
    return (
      <svg class={`c-spark is-flat ${tone}`} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={aria}>
        <line class="c-spark-line" x1="0" x2={W} y1={H - PAD} y2={H - PAD} vector-effect="non-scaling-stroke" />
      </svg>
    );
  }

  const step = W / (props.values.length - 1);
  const x = (i: number) => fix(i * step);
  const y = (v: number) => fix(H - PAD - (v / max) * (H - 2 * PAD));
  const runs = toRuns(props.values);
  return (
    <svg class={`c-spark ${tone}`} viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={aria}>
      {runs.map((run) => (
        <path class="c-spark-area" d={`M${x(run[0]!.i)},${H - PAD} ${run.map((p) => `L${x(p.i)},${y(p.v)}`).join(' ')} L${x(run[run.length - 1]!.i)},${H - PAD}Z`} />
      ))}
      {runs.map((run) =>
        run.length === 1 ? (
          <line class="c-spark-line" x1={x(run[0]!.i)} x2={x(run[0]!.i)} y1={y(run[0]!.v)} y2={y(run[0]!.v)} vector-effect="non-scaling-stroke" />
        ) : (
          <polyline class="c-spark-line" points={run.map((p) => `${x(p.i)},${y(p.v)}`).join(' ')} vector-effect="non-scaling-stroke" />
        ),
      )}
    </svg>
  );
}

function toRuns(values: (number | null)[]): { i: number; v: number }[][] {
  const runs: { i: number; v: number }[][] = [];
  let cur: { i: number; v: number }[] = [];
  values.forEach((v, i) => {
    if (v === null || !Number.isFinite(v)) {
      if (cur.length) runs.push(cur);
      cur = [];
    } else cur.push({ i, v });
  });
  if (cur.length) runs.push(cur);
  return runs;
}

