import type { Child } from 'hono/jsx';

/**
 * Live regions re-fetch on `pulse:change`, which pulse.js fires when the SSE stream at
 * /apps/:id/events reports a change (or on its polling fallback, or once on returning to the tab).
 * The throttle coalesces bursts; slower views throttle harder.
 */
export const liveTrigger = (throttle = '1s'): string => `pulse:change throttle:${throttle}`;
export const LIVE_TRIGGER = liveTrigger();

/**
 * A region that re-renders itself on live changes. `fp` is what it shows; the server answers 204
 * while the page's copy is current (see liveFragment in app.tsx).
 */
export function LiveRegion(props: { id: string; url: string; fp: string; throttle?: string; class?: string; children: Child }) {
  return (
    <div id={props.id} class={props.class ?? 'results'} hx-get={props.url} hx-trigger={liveTrigger(props.throttle)} hx-swap="outerHTML" data-live="" data-fp={props.fp}>
      {props.children}
    </div>
  );
}
