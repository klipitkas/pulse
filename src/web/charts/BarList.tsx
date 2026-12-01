import { fix2 } from './scale.js';
export interface BarListItem {
  label: string;
  /** Display value, already formatted ("1,204", "3m 12s"). */
  value: string;
  /** Bar length, 0..1 of the longest bar (or of a known capacity). Clamped; non-finite draws nothing. */
  share: number;
  /** Optional right-most column, e.g. "58%". */
  shareText?: string;
  /** Optional muted line under the label, e.g. limits. */
  meta?: string;
  /** Status tone class for the fill; default is the accent. */
  tone?: string;
  /** Greyed out (the internal queue). */
  dim?: boolean;
  href?: string;
  /** Native tooltip with exact numbers. */
  title?: string;
}

export interface BarListProps {
  items: BarListItem[];
  /** Accessible name for the list, e.g. "Backlog by queue". */
  label: string;
  emptyText?: string;
}

/**
 * Horizontal bars in rows (label, value, share; a thin bar underneath), like a "by channel" card.
 * The bar is SVG geometry (no inline width style under CSP). Values are text, so the list itself
 * is the accessible form; the bars are decorative.
 */
export function BarList(props: BarListProps) {
  if (props.items.length === 0) return <div class="c-chart-empty is-short">{props.emptyText ?? 'Nothing to show'}</div>;
  return (
    <ul class="c-barlist" aria-label={props.label}>
      {props.items.map((it) => {
        const share = Number.isFinite(it.share) ? Math.min(1, Math.max(0, it.share)) : 0;
        const w = share > 0 ? Math.max(0.75, share * 100) : 0;
        return (
          <li class={it.dim ? 'c-barlist-row is-dim' : 'c-barlist-row'} title={it.title}>
            <div class="c-barlist-head">
              <span class="c-barlist-label">{it.href ? <a href={it.href}>{it.label}</a> : it.label}</span>
              <span class="c-barlist-value num">{it.value}</span>
              {it.shareText !== undefined && <span class="c-barlist-share num">{it.shareText}</span>}
            </div>
            {it.meta && <div class="c-barlist-meta">{it.meta}</div>}
            <svg class="c-barlist-bar" viewBox="0 0 100 6" preserveAspectRatio="none" aria-hidden="true">
              <rect class="c-barlist-track" x="0" y="0" width="100" height="6" />
              {w > 0 && <rect class={`c-barlist-fill ${it.tone ?? 'tone-accent'}`} x="0" y="0" width={fix2(w)} height="6" />}
            </svg>
          </li>
        );
      })}
    </ul>
  );
}
