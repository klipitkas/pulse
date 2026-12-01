export type LiveState = 'live' | 'connecting' | 'paused' | 'reconnecting' | 'polling' | 'off';
// "connecting" already reads "Live" (grey dot until the stream opens), so the common case never
// changes the text width: no layout shift when the connection comes up.
const LABELS: Record<LiveState, string> = { live: 'Live', connecting: 'Live', paused: 'Paused', reconnecting: 'Reconnecting', polling: 'Polling', off: 'Not live' };

/**
 * Header live indicator. pulse.js (data-component="live") owns the EventSource for `eventsUrl`
 * and sets data-state: live | paused | reconnecting | polling | off. Passing `state` renders a
 * static indicator with no behaviour (component gallery).
 */
export function LiveIndicator(props: { eventsUrl?: string; pollS?: number; state?: LiveState }) {
  const s = props.state ?? 'connecting';
  return (
    <span
      class="conn"
      data-component={props.state ? undefined : 'live'}
      data-state={s}
      data-events={props.eventsUrl}
      data-poll-s={props.pollS === undefined ? undefined : String(props.pollS)}
      role="status"
      aria-live="polite"
    >
      <span class="conn-dot" aria-hidden="true"></span>
      <span class="conn-text">{LABELS[s]}</span>
    </span>
  );
}
