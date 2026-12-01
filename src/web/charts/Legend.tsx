export interface LegendItem {
  label: string;
  /** Status tone class, the same one the chart marks use. */
  tone: string;
  /** Optional formatted total shown after the label. */
  value?: string;
}

/** Swatch + label per series. Text stays in text inks; only the swatch carries the colour. */
export function Legend(props: { items: LegendItem[]; label?: string }) {
  return (
    <ul class="c-legend" aria-label={props.label ?? 'Legend'}>
      {props.items.map((it) => (
        <li class="c-legend-item">
          <span class={`c-legend-swatch ${it.tone}`} aria-hidden="true"></span>
          <span class="c-legend-label">{it.label}</span>
          {it.value !== undefined && <span class="c-legend-value num">{it.value}</span>}
        </li>
      ))}
    </ul>
  );
}
