import type { Status } from '../../sysdb/types.js';
import { statusMeta } from '../status.js';

/** Coloured dot for a workflow status. Ring-shaped for family variants (delayed, max recovery, unknown). */
export function StatusDot(props: { status: Status }) {
  return <span class={`dot tone-${statusMeta(props.status).tone}`} aria-hidden="true"></span>;
}
