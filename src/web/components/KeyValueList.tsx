import type { Child } from 'hono/jsx';

export interface KeyValue {
  label: string;
  value: Child;
  /** Span the full row (long values). */
  wide?: boolean;
  /** Span two columns (full IDs). */
  span2?: boolean;
}

/** Definition list in a responsive grid of label/value pairs. Empty values are skipped by the caller. */
export function KeyValueList(props: { items: KeyValue[] }) {
  return (
    <dl class="kv">
      {props.items.map((i) => (
        <div class={`kv-item${i.wide ? ' kv-wide' : i.span2 ? ' kv-span2' : ''}`}>
          <dt>{i.label}</dt>
          <dd>{i.value}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface KeyValueGroup {
  title: string;
  items: KeyValue[];
}

/**
 * Labelled groups of label/value rows side by side (e.g. Identity · Timing · Execution). Each group
 * is its own <dl> with a fixed label column, so values line up within a group and unrelated fields
 * never share a row. Three columns when wide, two, then one.
 */
export function KeyValueGroups(props: { groups: KeyValueGroup[] }) {
  return (
    <div class="kv-groups">
      {props.groups
        .filter((g) => g.items.length > 0)
        .map((g) => (
          <section class="kv-group" aria-label={g.title}>
            <h3 class="kv-group-title">{g.title}</h3>
            <dl class="kv-rows">
              {g.items.map((i) => (
                <div class="kv-row">
                  <dt>{i.label}</dt>
                  <dd>{i.value}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
    </div>
  );
}
