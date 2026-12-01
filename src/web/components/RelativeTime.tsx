import { absoluteTime, relativeTime } from '../format.js';

/** "3m ago", absolute UTC in `title`; pulse.js keeps it fresh (data-component="relative-time"). */
export function RelativeTime(props: { ms: number; now: number }) {
  return (
    <time class="num" data-component="relative-time" datetime={new Date(props.ms).toISOString()} title={absoluteTime(props.ms)} data-ts={String(props.ms)}>
      {relativeTime(props.ms, props.now)}
    </time>
  );
}
