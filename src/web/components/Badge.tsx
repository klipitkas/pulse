import type { Child } from 'hono/jsx';
import { Icon, type IconName } from './Icon.js';

const TONE = { accent: 'accent', success: 'success', error: 'error', amber: 'warn', grey: 'neutral', violet: 'suspended' } as const;

/**
 * Small pill for a role or state ("Admin", "Write", "Disabled"). `tone` picks a status tone
 * (`.tone-<x>` sets --tone); `dot` adds the tone's dot; `icon` an icon instead.
 */
export function Badge(props: { tone?: keyof typeof TONE; dot?: boolean; icon?: IconName; title?: string; children: Child }) {
  return (
    <span class={`badge tone-${TONE[props.tone ?? 'grey']}`} title={props.title}>
      {props.icon ? <Icon name={props.icon} class="icon badge-icon" /> : props.dot && <span class="dot" aria-hidden="true"></span>}
      <span class="badge-label">{props.children}</span>
    </span>
  );
}
