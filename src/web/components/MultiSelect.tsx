import { StatusDot } from './StatusDot.js';
import { Chevron, Icon } from './Icon.js';

export interface MultiSelectOption {
  value: string;
  label: string;
  /** Mono prefix shown before the label, e.g. a step number ("2"). Part of the search text. */
  prefix?: string;
  /** Muted tag after the label, e.g. "(same as source)". Part of the search text. */
  tag?: string;
  /** Status tone for a dot before the label. */
  tone?: string;
  /** Colour of the tag (e.g. "(failed)" in the error tone). */
  tagTone?: 'error';
}

/** Upper bound of distinctValues() lists; at this size the dropdown says it may be incomplete. */
export const DISTINCT_CAP = 200;

/** "statuses" → "status", "versions" → "version" (the nouns used here). */
export const singular = (noun: string) => (noun.endsWith('uses') || noun.endsWith('xes') ? noun.slice(0, -2) : noun.endsWith('s') ? noun.slice(0, -1) : noun);

const display = (o: MultiSelectOption) => (o.prefix !== undefined ? `${o.prefix} · ${o.label}` : o.label);

/**
 * Searchable dropdown used for every "pick from a list" control: a <details> popover with a search
 * box, highlighted matches and keyboard navigation (pulse.js, data-component="multiselect").
 *
 * - `mode="multi"` (default): checkboxes named like the query param; plain GET forms work without
 *   JS. Clear, and with `allowCustom` filtering by a typed value not in the list. Selected first.
 * - `mode="single"`: hidden radios named `name`; rows show a check mark; choosing one sets the
 *   value, fires `change` (htmx sees it), closes and returns focus to the trigger. Without JS a
 *   native <select> is rendered instead (inside <noscript>).
 *
 * `attrs` go on the root, e.g. hx-get + hx-trigger="change" to react to a choice.
 */
export function MultiSelect(props: {
  name: string;
  label: string;
  /** Plural noun for counts and hints, e.g. "queues". */
  noun: string;
  options: MultiSelectOption[];
  selected: string[];
  mode?: 'multi' | 'single';
  mono?: boolean;
  /** Show a status dot per option (values are workflow statuses). */
  statusDots?: boolean;
  allowCustom?: boolean;
  /** Wider trigger for long values (e.g. workflow names). */
  wide?: boolean;
  /** Stretch the trigger to its container (form fields). */
  block?: boolean;
  /** Render open (component gallery). */
  open?: boolean;
  attrs?: Record<string, string | undefined>;
}) {
  const single = props.mode === 'single';
  const sel = new Set(single ? props.selected.slice(0, 1) : props.selected);
  const known = new Map(props.options.map((o) => [o.value, o]));
  const rows: MultiSelectOption[] = single
    ? props.options
    : [...props.selected.map((v) => known.get(v) ?? { value: v, label: v }), ...props.options.filter((o) => !sel.has(o.value))];
  const id = `ms-${props.name}`;
  const firstSel = [...sel][0];
  const oneOpt = firstSel !== undefined ? (known.get(firstSel) ?? { value: firstSel, label: firstSel }) : undefined;
  const firstLabel = oneOpt ? display(oneOpt) : undefined;
  const value = sel.size === 0 ? (single ? 'Choose…' : 'Any') : (firstLabel ?? '');
  const more = !single && sel.size > 1 ? sel.size - 1 : 0;
  const capped = props.allowCustom && props.options.length >= DISTINCT_CAP;
  const cls = ['ms', props.mono && 'ms-mono', props.wide && 'ms-wide', props.block && 'ms-block', single && 'ms-single', props.statusDots && 'ms-dots'].filter(Boolean).join(' ');
  const details = (
    <details
      class={cls}
      data-component="multiselect"
      data-name={props.name}
      data-single={single ? '' : undefined}
      data-free={props.allowCustom ? '' : undefined}
      data-noun={props.noun}
      open={props.open}
      {...props.attrs}
    >
      <summary class={`control ms-trigger${sel.size ? ' has-value' : ''}`} aria-haspopup="listbox">
        <span class="control-label">{props.label}</span>
        <span class={`ms-value${sel.size >= 1 && props.mono ? ' mono' : ''}`}>
          {props.statusDots && firstSel !== undefined && <StatusDot status={firstSel} />}
          <span class="ms-value-text">{value}</span>
        </span>
        <span class="ms-more num" hidden={more === 0}>
          +{more}
        </span>
        <Chevron />
      </summary>
      <div class="menu" role="dialog" aria-label={`${single ? 'Choose' : 'Filter by'} ${props.label.toLowerCase()}`}>
        <div class="menu-search">
          <input type="search" class="ms-q" placeholder={`Search ${props.noun}`} aria-label={`Search ${props.noun}`} aria-controls={`${id}-list`} autocomplete="off" spellcheck={false} />
          <button type="button" class="clear-x" aria-label="Clear search" hidden>
            ×
          </button>
        </div>
        <div class="menu-meta">
          <span class="ms-count" aria-live="polite">{`${rows.length} ${rows.length === 1 ? singular(props.noun) : props.noun}`}</span>
          {!single && (
            <button type="button" class="link-btn ms-clear" disabled={sel.size === 0}>
              Clear
            </button>
          )}
        </div>
        <div class="ms-list" id={`${id}-list`} role="listbox" aria-multiselectable={single ? undefined : 'true'} aria-label={props.label}>
          {rows.map((o, i) => (
            <label
              class="ms-row"
              role="option"
              id={`${id}-${i}`}
              aria-selected={sel.has(o.value) ? 'true' : 'false'}
              data-label={o.label}
              data-display={display(o)}
              data-search={[o.prefix, o.label, o.tag].filter(Boolean).join(' ')}
            >
              <input type={single ? 'radio' : 'checkbox'} name={props.name} value={o.value} checked={sel.has(o.value)} tabindex={-1} />
              {single && <Icon name="check" class="icon ms-check" />}
              {props.statusDots && <StatusDot status={o.value} />}
              {o.tone && <span class={`dot tone-${o.tone}`} aria-hidden="true"></span>}
              {o.prefix !== undefined && <span class="ms-prefix mono">{o.prefix}</span>}
              <span class={`ms-text${props.mono ? ' mono' : ''}`}>{o.label}</span>
              {(o.tag || single) && <span class={`ms-tag${o.tagTone ? ` tone-text-${o.tagTone}` : ''}`}>{o.tag ?? ''}</span>}
            </label>
          ))}
        </div>
        <p class="ms-empty" hidden={rows.length > 0}>
          {`No ${props.noun} recorded yet`}
        </p>
        {props.allowCustom && (
          <button type="button" class="ms-add" hidden>
            Filter by “<span class="ms-add-value mono"></span>”
          </button>
        )}
        {capped && <p class="ms-hint">Showing the {DISTINCT_CAP} most recent. Type an exact value to filter by it.</p>}
      </div>
    </details>
  );
  if (!single) return details;
  // No JS: the <details> (and its radios) are removed by CSS-free means: a native <select> carries the value.
  return (
    <span class="ms-single-wrap">
      {details}
      <noscript>
        <label class="form-field">
          <select name={props.name} class="control select-native" aria-label={props.label}>
            {rows.map((o) => (
              <option value={o.value} selected={sel.has(o.value)}>
                {`${display(o)}${o.tag ? ` ${o.tag}` : ''}`}
              </option>
            ))}
          </select>
        </label>
      </noscript>
    </span>
  );
}
