import { Icon } from './Icon.js';

/**
 * Copies `value` to the clipboard (pulse.js, data-component="copy"); hidden without JS. With `url`,
 * the text is fetched from there on click instead (large payloads aren't embedded in the page).
 */
export function CopyButton(props: { value: string; url?: string; label?: string; /** -1 in table rows: the row link is the tab stop, `c` copies. */ tabIndex?: number }) {
  const label = props.label ?? 'Copy';
  return (
    <button
      type="button"
      class="copy-btn"
      data-component="copy"
      data-copy={props.url ? undefined : props.value}
      data-copy-url={props.url}
      aria-label={label}
      title={label}
      tabindex={props.tabIndex}
    >
      <Icon name="copy" class="icon copy-icon" />
      <Icon name="check" class="icon copied-icon" />
      <span class="sr-only copy-status" aria-live="polite"></span>
    </button>
  );
}
