import { HIDDEN_TEXT, payloadsHidden } from '../../authz/hide.js';
import { Icon } from './Icon.js';

export { payloadsHidden };

/**
 * Stands in for a payload (inputs, output, error, step output, event value, message) when the
 * viewer's access hides payloads. Same surface as the payload it replaces; carries no data
 * attributes, copy text or links. `error`: the variant inside an ErrorView (keeps the error pill).
 */
export function HiddenPayload(props: { what?: string; error?: boolean }) {
  return (
    <div class={`payload payload-hidden${props.error ? ' is-error' : ''}`} role="note" aria-label={props.what ? `${props.what}: ${HIDDEN_TEXT}` : HIDDEN_TEXT}>
      <p class="payload-locked">
        <Icon name="lock" class="icon payload-lock" />
        <span>{HIDDEN_TEXT}</span>
      </p>
    </div>
  );
}
