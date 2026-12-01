import type { Status } from '../../sysdb/types.js';
import { plural } from '../format.js';
import { recoveries, statusMeta } from '../status.js';
import { StatusDot } from './StatusDot.js';

/**
 * Default `layout="grid"` (tables): status as a fixed three-slot grid: [dot] [label, width of the longest label] [recoveries chip].
 * The chip slot is always reserved, so dots, labels and chips line up across rows and nothing
 * shifts when a chip appears. The chip shows recoveries (recovery_attempts - 1), see recoveries().
 */
export function StatusBadge(props: { status: Status; recoveryAttempts?: number; layout?: 'grid' | 'inline' }) {
  const meta = statusMeta(props.status);
  const attempts = props.recoveryAttempts ?? 0;
  const n = recoveries(attempts);
  const severe = props.status === 'MAX_RECOVERY_ATTEMPTS_EXCEEDED';
  const chip = n > 0 && (
    <span class={`recov num${severe ? ' is-severe' : ''}`} title={`Recovered ${plural(n, 'time')} after a crash or restart (recovery_attempts = ${attempts})`}>
      ↻{n}
    </span>
  );
  // Inline (headers, dialogs, lists outside the table): no reserved chip slot, so it sits flush.
  if (props.layout === 'inline') {
    return (
      <span class={`status status-inline tone-${meta.tone}`}>
        <StatusDot status={props.status} />
        <span class="status-label">{meta.label}</span>
        {chip}
      </span>
    );
  }
  return (
    <span class={`status tone-${meta.tone}`}>
      <StatusDot status={props.status} />
      <span class="status-label">{meta.label}</span>
      <span class="status-chip">{chip}</span>
    </span>
  );
}
