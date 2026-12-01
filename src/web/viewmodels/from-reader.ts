// Maps SysDbReader results to the view-model inputs. The only place that knows both shapes.
import type { OverviewStats, QueueStats } from '../../sysdb/types.js';
import type { OverviewInput } from './overview.js';

/** OverviewStats (from `reader.overview(range, { comparePrevious: true })`) -> overviewViewModel input. */
export function overviewInputFromStats(stats: OverviewStats): OverviewInput {
  const { overall, runningNow, previous, ...rest } = stats;
  const input: OverviewInput = { stats: rest, runningNow };
  if (overall.p95 !== null) input.p95Ms = overall.p95;
  if (previous) {
    input.previous = { stats: { buckets: previous.buckets } };
    if (previous.overall.p95 !== null) input.previous.p95Ms = previous.overall.p95;
  }
  return input;
}

/** queuesViewModel already takes QueueStats[] as the adapter returns them. */
export function queuesInputFromStats(stats: QueueStats[]): QueueStats[] {
  return stats;
}
