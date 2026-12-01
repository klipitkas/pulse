import type { Child } from 'hono/jsx';
import { Icon, type IconName } from './Icon.js';

export interface SegmentOption {
  value: string;
  label: string;
  id?: string;
  /** Full label for the tooltip when `label` is shortened. */
  title?: string;
  /** Icon-only option: the label becomes its accessible name (and tooltip). */
  icon?: IconName;
  /** The option's plain label when `label` currently shows a value (e.g. "Custom" vs "1 Dec 10:00 – 12:00"). */
  defaultLabel?: string;
  /**
   * Content of a popover anchored under this option (e.g. a DateRangePicker for "Custom").
   * pulse.js opens it when the option is chosen or clicked again; without JS it renders in flow
   * under the control while the option is checked.
   */
  popover?: Child;
}

/**
 * Radio group styled as a segmented switch. pulse.js (data-component="segmented") adds the sliding
 * thumb and the option popovers. Without JS the checked option carries its own background.
 */
export function SegmentedControl(props: { name: string; legend: string; value: string; options: SegmentOption[]; class?: string }) {
  return (
    <fieldset class={['segmented', props.class].filter(Boolean).join(' ')} data-component="segmented">
      <legend class="sr-only">{props.legend}</legend>
      {props.options.map((o) => {
        const seg = (
          <label class={`seg${o.icon ? ' seg-icon' : ''}`} title={o.title ?? (o.icon ? o.label : undefined)}>
            <input type="radio" name={props.name} value={o.value} checked={props.value === o.value} id={o.id} aria-haspopup={o.popover ? 'dialog' : undefined} />
            {o.icon ? (
              <span>
                <Icon name={o.icon} class="icon" />
                <span class="sr-only">{o.label}</span>
              </span>
            ) : (
              <span data-default-label={o.defaultLabel}>{o.label}</span>
            )}
          </label>
        );
        if (!o.popover) return seg;
        return (
          <span class="seg-wrap">
            {seg}
            <div class="menu seg-popover" role="dialog" aria-label={`${o.title ?? o.label} options`}>
              {o.popover}
            </div>
          </span>
        );
      })}
    </fieldset>
  );
}
