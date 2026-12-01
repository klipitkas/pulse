import type { Child } from 'hono/jsx';

/**
 * Empty or informational state. `inset` sits inside a card body (e.g. an empty table);
 * otherwise it is a standalone centred card (404s, "coming soon").
 */
export function EmptyState(props: { title: string; text?: Child; action?: Child; inset?: boolean; mark?: boolean; /** Small fixed-height version for detail cards. */ compact?: boolean }) {
  return (
    <div class={`${props.inset ? 'empty empty-inset' : 'empty empty-card'}${props.compact ? ' empty-compact' : ''}`} role="status">
      {props.mark !== false && (
        <svg class="empty-mark" viewBox="0 0 120 24" aria-hidden="true" focusable="false">
          <path d="M2 12h40l4-8 6 16 5-12 3 4h58" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      )}
      <p class="empty-title">{props.title}</p>
      {props.text && <p class="empty-text">{props.text}</p>}
      {props.action}
    </div>
  );
}
