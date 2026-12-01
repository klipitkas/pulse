import { TextField } from './TextField.js';

/** From/to `datetime-local` pair, interpreted in `tz` (the server treats values as UTC). */
export function DateRange(props: { from: { name: string; value: string }; to: { name: string; value: string }; tz?: string; class?: string }) {
  return (
    <div class={['date-range', props.class].filter(Boolean).join(' ')}>
      <TextField type="datetime-local" name={props.from.name} label="From" value={props.from.value} />
      <TextField type="datetime-local" name={props.to.name} label="To" value={props.to.value} />
      <span class="tz">{props.tz ?? 'UTC'}</span>
    </div>
  );
}
