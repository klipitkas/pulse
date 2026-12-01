import { INTERNAL_QUEUE_NAME } from '../../sysdb/types.js';
import type { Child } from 'hono/jsx';
import { middleTruncate } from '../format.js';
import { CopyButton } from './CopyButton.js';

/** Monospace inline text (identifiers, hashes, queue names). */
export function Mono(props: { children: Child; muted?: boolean }) {
  return <span class={`mono${props.muted ? ' muted' : ''}`}>{props.children}</span>;
}

/**
 * An identifier with the full value in `title`. By default CSS end-truncates it; with `maxChars`
 * it is middle-truncated server-side ("df099cec…db04c17c"), and `narrowChars` adds a shorter variant
 * that CSS swaps in on narrow screens. Optionally a link.
 */
export function IdText(props: { value: string; href?: string; muted?: boolean; display?: string; maxChars?: number; narrowChars?: number }) {
  const cls = `id-text mono${props.muted ? ' muted' : ''}`;
  const text = props.display ?? props.value;
  const body =
    props.maxChars === undefined ? (
      text
    ) : (
      <>
        <span class="id-wide">{middleTruncate(text, props.maxChars)}</span>
        {props.narrowChars !== undefined && <span class="id-narrow">{middleTruncate(text, props.narrowChars)}</span>}
      </>
    );
  return props.href ? (
    <a class={`${cls} id-link`} href={props.href} title={props.value}>
      {body}
    </a>
  ) : (
    <span class={cls} title={props.value}>
      {body}
    </span>
  );
}

/** Internal DBOS queue name (re-exported under the components' name). */
export const INTERNAL_QUEUE = INTERNAL_QUEUE_NAME;

/** A queue name: mono, or a muted "internal" pill for DBOS's own queue. */
export function QueueName(props: { name: string }) {
  if (props.name === INTERNAL_QUEUE) {
    return (
      <span class="pill-internal" title="_dbos_internal_queue (DBOS internal queue for resumes and recovery)">
        internal
      </span>
    );
  }
  return <IdText value={props.name} />;
}

/** An identifier with its copy button (`wide`: no truncation budget, for summaries and dialogs). */
export function IdWithCopy(props: {
  value: string;
  href?: string;
  display?: string;
  maxChars?: number;
  narrowChars?: number;
  wide?: boolean;
  copyLabel?: string;
  copyTabIndex?: number;
}) {
  return (
    <span class={props.wide ? 'id-cell id-cell-wide' : 'id-cell'}>
      <IdText value={props.value} href={props.href} display={props.display} maxChars={props.maxChars} narrowChars={props.narrowChars} />
      <CopyButton value={props.value} label={props.copyLabel ?? 'Copy workflow ID'} tabIndex={props.copyTabIndex} />
    </span>
  );
}
