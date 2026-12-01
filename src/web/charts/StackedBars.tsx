import { count } from '../format.js';
import { fix2 as fix, niceTicks, timeTicks, utcRange, type TimeTick } from './scale.js';

/** One stacked layer. `tone` is a status tone class (`tone-success`, …) so bars match the list's dots. */
export interface StackSeries {
  key: string;
  label: string;
  tone: string;
}

/** One time bucket; `values` is aligned with `series`. */
export interface StackBucket {
  start: number;
  end: number;
  values: number[];
}

export interface StackedBarsProps {
  /** Bottom to top. */
  series: StackSeries[];
  buckets: StackBucket[];
  /** What one bar counts, e.g. "Workflows created per hour". Used in the aria-label and table caption. */
  label: string;
  /** X-axis ticks on bucket start edges. Defaults to `timeTicks` over the bucket starts. */
  ticks?: TimeTick[];
  /** Plot height in CSS px (the y-axis and the plot share it). */
  height?: number;
  emptyText?: string;
  /** Where a bucket leads (e.g. the list filtered to that hour). Each non-empty column becomes a link; without it, hover only. */
  hrefFor?: (b: StackBucket) => string;
  /** Accessible verb for a bucket link, after the counts: default "open these workflows". */
  linkHint?: string;
}

// Layout, in px. The plot's viewBox height equals its rendered height, so only x stretches:
// vertical gaps and gridlines stay exact; horizontally each bucket gets SLOT units, BAR of them inked.
const SLOT = 10;
const BAR = 7;
const PAD_TOP = 6;
const GAP = 2;
const Y_AXIS_W = 44;
const X_AXIS_H = 22;

/**
 * Stacked columns over time, server-rendered. Three SVGs in a CSS grid so text never stretches:
 * a fixed-width y-axis, the plot (`preserveAspectRatio="none"`, width 100%), and an x-axis whose
 * labels sit at percentage x positions. Over the plot, a row of equal-width HTML columns (flex, so
 * no inline widths) is the hover/focus target: each shows a popover with the bucket's time and exact
 * counts, and is a link when `hrefFor` is given. A visually hidden table carries the same numbers.
 */
export function StackedBars(props: StackedBarsProps) {
  const { series, buckets, label } = props;
  const height = props.height ?? 180;
  const totals = buckets.map((b) => sum(b.values));
  const grand = sum(totals);
  if (buckets.length === 0 || grand === 0) {
    return (
      <figure class="c-stack is-empty">
        <div class="c-chart-empty" role="img" aria-label={`${label}: no data in this range`}>
          {props.emptyText ?? 'No workflows in this range'}
        </div>
      </figure>
    );
  }

  const ticks = niceTicks(Math.max(...totals));
  const plotH = height - PAD_TOP;
  const y = (v: number) => height - (v / ticks.max) * plotH;
  const n = buckets.length;
  const width = n * SLOT;
  const xTicks = props.ticks ?? timeTicks(buckets.map((b) => b.start), buckets[0]!.end - buckets[0]!.start);

  return (
    <figure class="c-stack">
      <div class="c-stack-grid">
        <svg class="c-stack-y" width={Y_AXIS_W} height={height} aria-hidden="true">
          {ticks.values.map((v, i) => (
            <text class="c-axis-text" x={Y_AXIS_W - 8} y={fix(y(v))} text-anchor="end" dominant-baseline="middle">
              {ticks.labels[i]}
            </text>
          ))}
        </svg>
        <div class="c-stack-area">
        <svg class="c-stack-plot" viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" height={height} role="img" aria-label={summary(props, totals)}>
          {ticks.values.map((v) => (
            <line class={v === 0 ? 'c-axis-base' : 'c-grid'} x1="0" x2={width} y1={fix(y(v) - (v === 0 ? 0.5 : 0))} y2={fix(y(v) - (v === 0 ? 0.5 : 0))} vector-effect="non-scaling-stroke" />
          ))}
          {buckets.map((b, i) => (
            <g class="c-stack-col">
              {segments(b.values, y).map((s) => (
                <rect class={`c-stack-seg ${series[s.index]?.tone ?? 'tone-unknown'}`} x={fix(i * SLOT + (SLOT - BAR) / 2)} y={fix(s.y)} width={BAR} height={fix(s.h)} />
              ))}
            </g>
          ))}
        </svg>
        <div class="c-stack-hots">
          {buckets.map((b, i) => {
            const cls = `c-stack-hot${i >= n / 2 ? ' is-end' : ''}`;
            const tip = <Popover series={series} bucket={b} />;
            // An empty bucket has nothing to open: hover only, and no tab stop.
            const href = totals[i]! > 0 ? props.hrefFor?.(b) : undefined;
            return href ? (
              <a class={cls} href={href} aria-label={`${tooltip(series, b, totals[i]!)}. ${props.linkHint ?? 'Open these workflows'}`}>
                {tip}
              </a>
            ) : (
              <span class={cls}>{tip}</span>
            );
          })}
        </div>
        </div>
        <span aria-hidden="true"></span>
        <svg class="c-stack-x" height={X_AXIS_H} aria-hidden="true">
          {xTicks.map((t) => (
            <text class="c-axis-text" x={`${fix((t.index / n) * 100)}%`} y="15" text-anchor="middle">
              {t.label}
            </text>
          ))}
        </svg>
      </div>
      <table class="sr-only">
        <caption>{label}</caption>
        <thead>
          <tr>
            <th scope="col">Time (UTC)</th>
            {series.map((s) => (
              <th scope="col">{s.label}</th>
            ))}
            <th scope="col">Total</th>
          </tr>
        </thead>
        <tbody>
          {buckets.map((b, i) => (
            <tr>
              <th scope="row">{utcRange(b.start, b.end)}</th>
              {series.map((_, j) => (
                <td>{count(b.values[j] ?? 0)}</td>
              ))}
              <td>{count(totals[i]!)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  );
}

/** Visible segments bottom-up; every segment above another leaves a GAP px of surface beneath it. */
function segments(values: number[], y: (v: number) => number): { index: number; y: number; h: number }[] {
  const out: { index: number; y: number; h: number }[] = [];
  let cum = 0;
  values.forEach((v, index) => {
    if (!(v > 0)) return;
    const bottom = y(cum) - (out.length > 0 ? GAP : 0);
    const top = y(cum + v);
    cum += v;
    // A non-zero value never disappears: at least 1px, exact count in the tooltip and table.
    const h = Math.max(1, bottom - top);
    out.push({ index, y: bottom - h, h });
  });
  return out;
}

/** One-line text of a bucket, for the link's accessible name: "1 Dec 11:00–12:00 UTC: Failed 120, Succeeded 1,180 (1,300 in total)". */
function tooltip(series: StackSeries[], b: StackBucket, total: number): string {
  return `${utcRange(b.start, b.end)}: ${series.map((s, j) => `${s.label} ${count(b.values[j] ?? 0)}`).join(', ')} (${count(total)} in total)`;
}

/** The hover/focus card: time range, then one row per series, top of the stack first (as the eye reads it). */
function Popover(props: { series: StackSeries[]; bucket: StackBucket }) {
  const { series, bucket: b } = props;
  const rows = series.map((s, j) => ({ s, v: b.values[j] ?? 0 })).reverse();
  return (
    <span class="c-stack-tip" aria-hidden="true">
      <span class="c-stack-tip-time">{utcRange(b.start, b.end)}</span>
      {rows.map(({ s, v }) => (
        <span class={`c-stack-tip-row ${s.tone}${v > 0 ? '' : ' is-zero'}`}>
          <span class="c-legend-swatch"></span>
          <span>{s.label}</span>
          <span class="num">{count(v)}</span>
        </span>
      ))}
    </span>
  );
}

function summary(props: StackedBarsProps, totals: number[]): string {
  const { series, buckets, label } = props;
  const first = buckets[0]!;
  const last = buckets[buckets.length - 1]!;
  const bySeries = series.map((s, j) => `${s.label} ${count(sum(buckets.map((b) => b.values[j] ?? 0)))}`).join(', ');
  const peak = totals.indexOf(Math.max(...totals));
  return `${label}, ${utcRange(first.start, last.end)}. ${count(sum(totals))} in total: ${bySeries}. Peak ${count(totals[peak]!)} at ${utcRange(buckets[peak]!.start, buckets[peak]!.end)}.`;
}

function sum(xs: number[]): number {
  return xs.reduce((a, b) => a + (Number.isFinite(b) ? b : 0), 0);
}

