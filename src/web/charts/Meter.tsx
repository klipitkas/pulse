import { fix2 } from './scale.js';
/**
 * A 4px utilisation bar for a table cell (e.g. queue concurrency in use). Decorative: the cell's
 * text carries the numbers. SVG geometry, so no inline width style under CSP. Over capacity clamps
 * to full; a full bar gets `is-full`.
 */
export function Meter(props: { value: number; tone?: string }) {
  const v = Number.isFinite(props.value) ? Math.max(0, props.value) : 0;
  const w = v > 0 ? Math.max(2, Math.min(1, v) * 100) : 0;
  return (
    <svg class={`c-meter${v >= 1 ? ' is-full' : ''}`} viewBox="0 0 100 4" preserveAspectRatio="none" aria-hidden="true">
      <rect class="c-meter-track" x="0" y="0" width="100" height="4" />
      {w > 0 && <rect class={`c-meter-fill ${props.tone ?? 'tone-accent'}`} x="0" y="0" width={fix2(w)} height="4" />}
    </svg>
  );
}
