import type { Status } from '../sysdb/types.js';

export interface StatusMeta {
  label: string;
  /** CSS modifier: colour family + solid/ring shape. */
  tone: string;
}

/** Display order for the counts strip: active first, then terminal. */
export const STATUS_ORDER = ['PENDING', 'ENQUEUED', 'DELAYED', 'SUSPENDED', 'SUCCESS', 'ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED', 'CANCELLED'] as const;

const META: Record<string, StatusMeta> = {
  PENDING: { label: 'Pending', tone: 'pending' },
  ENQUEUED: { label: 'Enqueued', tone: 'enqueued' },
  DELAYED: { label: 'Delayed', tone: 'delayed' },
  SUSPENDED: { label: 'Suspended', tone: 'suspended' },
  SUCCESS: { label: 'Success', tone: 'success' },
  ERROR: { label: 'Error', tone: 'error' },
  MAX_RECOVERY_ATTEMPTS_EXCEEDED: { label: 'Max recovery', tone: 'maxrec' },
  CANCELLED: { label: 'Cancelled', tone: 'cancelled' },
};

/** Unknown statuses pass through with their raw name and a neutral ring. */
export function statusMeta(s: Status): StatusMeta {
  return META[s] ?? { label: s, tone: 'unknown' };
}

/**
 * DBOS `recovery_attempts` counts executions, not recoveries: it is 1 for a normal first run
 * (py:dbos/_sys_db.py sets 1 on direct start; TS/Python increment on dequeue; enqueued rows are 0).
 * So the number of recoveries after a crash/restart is attempts - 1, and only > 0 is worth showing.
 */
export function recoveries(recoveryAttempts: number): number {
  return recoveryAttempts > 1 ? recoveryAttempts - 1 : 0;
}
