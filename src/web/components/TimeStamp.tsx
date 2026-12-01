import { TIME_ZONE_LABEL, absoluteTime, shortTime } from '../format.js';
import { RelativeTime } from './RelativeTime.js';

/**
 * An absolute time with its zone and a live relative time:
 * "1 Dec 12:41:07 UTC · 5m ago". The relative part is ink-3 in a fixed-width slot, so it can tick
 * without moving anything. Same-day times (`sameDayAs`) drop the date but keep the zone.
 */
export function TimeStamp(props: { ms: number; now: number; sameDayAs?: number; relative?: boolean }) {
  return (
    <span class="timestamp" title={absoluteTime(props.ms)}>
      <span class="num">{shortTime(props.ms, props.sameDayAs)}</span>
      <span class="ts-zone">{TIME_ZONE_LABEL}</span>
      {props.relative !== false && (
        <span class="ts-rel">
          <RelativeTime ms={props.ms} now={props.now} />
        </span>
      )}
    </span>
  );
}
