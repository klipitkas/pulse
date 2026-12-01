import type { Child } from 'hono/jsx';
import { Icon } from './Icon.js';

/**
 * Boxed note: info (neutral), warn (amber) or danger (red). A full 1px tinted border and a light
 * tint, never a coloured left rule (which curves on rounded corners). Icon on the title's line.
 */
export function Callout(props: { tone?: 'info' | 'warn' | 'danger'; title?: string; children: Child }) {
  const tone = props.tone ?? 'info';
  return (
    <div class={`callout callout-${tone}`} role={tone === 'danger' ? 'alert' : undefined}>
      <Icon name={tone === 'info' ? 'info' : 'warning'} class="icon callout-icon" />
      <div class="callout-content">
        {props.title && <p class="callout-title">{props.title}</p>}
        <div class="callout-body">{props.children}</div>
      </div>
    </div>
  );
}
