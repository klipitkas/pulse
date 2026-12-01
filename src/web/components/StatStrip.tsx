import type { Child } from 'hono/jsx';
import { count } from '../format.js';
import { statusMeta } from '../status.js';

/** Inset row of stats, optionally topped by a distribution bar. */
export function StatStrip(props: { bar?: { status: string; count: number }[]; barLabel?: string; children: Child }) {
  return (
    <>
      {props.bar && <DistributionBar segments={props.bar} label={props.barLabel ?? 'Distribution'} />}
      <div class="stat-strip">{props.children}</div>
    </>
  );
}

/**
 * One stat. With `href` it is a toggle link (aria-pressed); `tone` colours the selected underline.
 */
/** A count tile; `valueText` replaces the formatted count for non-count values (a duration, "–"). */
export function Stat(props: { label: Child; value?: number; valueText?: string; /** Rendered instead of valueText (e.g. a ticking duration). */ valueNode?: Child; href?: string; pressed?: boolean; dim?: boolean; tone?: string; title?: string }) {
  const cls = ['stat', props.pressed && 'is-on', props.value === 0 && 'is-zero', props.dim && 'is-dim', props.tone && `tone-${props.tone}`].filter(Boolean).join(' ');
  const body = (
    <>
      <span class="stat-label">{props.label}</span>
      <span class="stat-value num">{props.valueNode ?? props.valueText ?? count(props.value ?? 0)}</span>
    </>
  );
  return props.href ? (
    <a class={cls} href={props.href} aria-pressed={props.pressed ? 'true' : 'false'} title={props.title}>
      {body}
    </a>
  ) : (
    <div class={cls} title={props.title}>
      {body}
    </div>
  );
}

/** Proportional status bar as SVG geometry (no inline styles under CSP). */
export function DistributionBar(props: { segments: { status: string; count: number }[]; label: string }) {
  const total = props.segments.reduce((a, s) => a + s.count, 0);
  let x = 0;
  return (
    <svg class="dist" viewBox="0 0 1000 4" preserveAspectRatio="none" role="img" aria-label={props.label}>
      <rect class="dist-track" x="0" y="0" width="1000" height="4" />
      {total > 0 &&
        props.segments
          .filter((s) => s.count > 0)
          .map((s) => {
            const w = (s.count / total) * 1000;
            const rect = (
              <rect class={`dist-seg tone-${statusMeta(s.status).tone}`} x={x.toFixed(2)} y="0" width={Math.max(w, 2).toFixed(2)} height="4">
                <title>{`${statusMeta(s.status).label}: ${count(s.count)}`}</title>
              </rect>
            );
            x += w;
            return rect;
          })}
    </svg>
  );
}
