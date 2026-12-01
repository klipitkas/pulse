import type { ViewError } from '../errors.js';
import { Button } from './Button.js';

/**
 * Error state for a region. Unsupported schemas are permanent, so they get no retry; other
 * errors offer "Retry now" and, when `attrs` carries an hx-trigger, retry on their own.
 */
export function ErrorPanel(props: { error: ViewError; retryUrl?: string; id?: string; class?: string; attrs?: Record<string, string | undefined> }) {
  const retry = props.error.kind !== 'unsupported' && props.retryUrl;
  return (
    <div id={props.id} class={props.class} {...(retry ? props.attrs : {})}>
      <section class="error-panel" role="alert" data-kind={props.error.kind}>
        <h2 class="error-title">{props.error.title}</h2>
        <p class="error-text">{props.error.detail}</p>
        {props.error.kind === 'unsupported' ? (
          <p class="error-text muted">Pulse supports DBOS system databases with schema version 100 or newer (TS ≥ 4.26, Python ≥ 2.30).</p>
        ) : (
          retry && <p class="error-text muted">Pulse retries automatically.</p>
        )}
        {retry && (
          <Button variant="quiet" href={props.retryUrl}>
            Retry now
          </Button>
        )}
      </section>
    </div>
  );
}
