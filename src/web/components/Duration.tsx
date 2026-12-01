import { absoluteTime, duration } from '../format.js';

/**
 * A finished duration (`ms`), a countdown to `until` ("starts in 12s", then "due"), or a live one
 * counting up from `since` ("running 3m 12s"),
 * which pulse.js ticks (data-component="live-duration"). Neither → an em dash.
 */
export function Duration(props: { ms?: number; since?: number; until?: number; verb?: string; now?: number }) {
  if (props.until !== undefined) {
    // Countdown to a future time ("starts in 12s"); once it has passed the workflow is waiting to be dequeued ("due").
    const left = props.until - (props.now ?? Date.now());
    return (
      <span class="live-dur num" data-component="live-duration" data-until={String(props.until)} title={`Becomes runnable at ${absoluteTime(props.until)}`}>
        {left > 0 ? `starts in ${duration(left)}` : 'due'}
      </span>
    );
  }
  if (props.since !== undefined) {
    const verb = props.verb ?? 'running';
    return (
      <span class="live-dur num" data-component="live-duration" data-since={String(props.since)} data-verb={verb}>
        {`${verb} ${duration((props.now ?? Date.now()) - props.since)}`}
      </span>
    );
  }
  if (props.ms === undefined) return <span class="muted">—</span>;
  return <span class="num">{duration(props.ms)}</span>;
}
