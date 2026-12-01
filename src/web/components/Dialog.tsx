import type { Child } from 'hono/jsx';

/**
 * Modal dialog. Rendered into #dialog-root by htmx; pulse.js (data-component="dialog") calls
 * showModal() (focus trap, Esc, backdrop) and removes it on close. Without JS the same panel is
 * rendered in a normal page.
 */
export function Dialog(props: { id: string; title: Child; children: Child; wide?: boolean; /** Stays in the page; opened by [data-open-dialog]. */ persistent?: boolean }) {
  return (
    <dialog id={props.id} class={`dialog${props.wide ? ' dialog-wide' : ''}`} data-component="dialog" data-persistent={props.persistent ? '' : undefined} aria-labelledby={`${props.id}-title`}>
      <div class="dialog-head">
        <h2 id={`${props.id}-title`} class="dialog-title">
          {props.title}
        </h2>
        <button type="button" class="dialog-close" data-close="" aria-label="Close">
          ×
        </button>
      </div>
      <div class="dialog-body">{props.children}</div>
    </dialog>
  );
}
