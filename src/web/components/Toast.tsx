import type { Child } from 'hono/jsx';

/** The page's toast region (in Shell). Responses append toasts to it out of band. */
export function ToastRegion() {
  return <div id="toasts" class="toasts" aria-live="polite" aria-relevant="additions"></div>;
}

/** One toast; pulse.js (data-component="toast") dismisses it after a few seconds. */
export function Toast(props: { tone?: 'ok' | 'error'; children: Child }) {
  return (
    <div class={`toast toast-${props.tone ?? 'ok'}`} role={props.tone === 'error' ? 'alert' : 'status'} data-component="toast">
      {props.children}
    </div>
  );
}
