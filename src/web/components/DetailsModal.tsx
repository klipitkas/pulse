import type { Child } from 'hono/jsx';
import { Dialog } from './Dialog.js';

/**
 * A page-level "Details" link that opens its content in the shared modal Dialog (rendered into the
 * page, no request), instead of expanding inline and pushing the page down. Without JS the same
 * content is an inline <details>. Use for page-level detail only; inside a dialog keep inline
 * disclosures (no nested modals).
 *
 * The trigger and the dialog are separate pieces so the trigger can sit inline inside running text
 * (a <dialog> is not allowed inside a <p>; the browser would close the paragraph early and push the
 * link onto its own line). Use `DetailsButton` inside the sentence and `DetailsDialog` after it, or
 * `DetailsModal` when both can sit next to each other in block context.
 */
export function DetailsButton(props: { id: string; label?: string }) {
  return (
    <button type="button" class="link-btn details-link js-only" data-open-dialog={props.id} aria-haspopup="dialog">
      {props.label ?? 'Details'}
    </button>
  );
}

export function DetailsDialog(props: { id: string; title: string; label?: string; children: Child }) {
  return (
    <>
      <Dialog id={props.id} title={props.title} persistent>
        {props.children}
      </Dialog>
      <noscript>
        <details class="details-inline">
          <summary>{props.label ?? 'Details'}</summary>
          {props.children}
        </details>
      </noscript>
    </>
  );
}

export function DetailsModal(props: { id: string; title: string; label?: string; children: Child }) {
  return (
    <>
      <DetailsButton id={props.id} label={props.label} />
      <DetailsDialog id={props.id} title={props.title} label={props.label}>
        {props.children}
      </DetailsDialog>
    </>
  );
}
