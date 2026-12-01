/**
 * Labelled input with the label segment. Search fields get a clear (×) button
 * (pulse.js, data-component="text-field").
 */
export function TextField(props: {
  name: string;
  label: string;
  value: string;
  type?: 'search' | 'text' | 'datetime-local';
  placeholder?: string;
  mono?: boolean;
  disabled?: boolean;
  maxLength?: number;
  /** Search fields apply while typing after this pause (pulse.js); Enter applies at once. */
  debounceMs?: number;
}) {
  const type = props.type ?? 'text';
  const clearable = type === 'search';
  return (
    <label class={`control field${type === 'datetime-local' ? ' field-date' : ''}`} data-component={clearable ? 'text-field' : undefined} data-debounce={clearable ? String(props.debounceMs ?? 350) : undefined}>
      <span class="control-label">{props.label}</span>
      <input
        type={type}
        name={props.name}
        value={props.value}
        placeholder={props.placeholder}
        class={props.mono ? 'mono' : undefined}
        spellcheck={type === 'datetime-local' ? undefined : false}
        autocomplete="off"
        maxlength={props.maxLength ?? (type === 'datetime-local' ? undefined : 200)}
        disabled={props.disabled}
      />
      {clearable && (
        <span class="field-slot">
          <button type="button" class="clear-x" aria-label={`Clear ${props.label}`} hidden={!props.value}>
            ×
          </button>
          <span class="field-spin" aria-hidden="true"></span>
        </span>
      )}
    </label>
  );
}
