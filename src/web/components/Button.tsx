import type { Child } from 'hono/jsx';

export type ButtonVariant = 'primary' | 'quiet' | 'ghost' | 'link';
type Attrs = Record<string, string | undefined>;

/**
 * Button, or a link styled as one when `href` is set. `loading` adds a spinner that shows while
 * htmx has the element in flight (.htmx-request). `attrs` carries hx-* and data-* attributes.
 */
export function Button(props: {
  variant?: ButtonVariant;
  href?: string;
  type?: 'button' | 'submit';
  disabled?: boolean;
  loading?: boolean;
  class?: string;
  title?: string;
  ariaLabel?: string;
  attrs?: Attrs;
  children: Child;
}) {
  const cls = [props.variant === 'link' ? 'link-btn' : `btn btn-${props.variant ?? 'quiet'}`, props.class].filter(Boolean).join(' ');
  const body = (
    <>
      <span class="btn-label">{props.children}</span>
      {props.loading && <span class="spinner" aria-hidden="true"></span>}
    </>
  );
  if (props.href !== undefined) {
    return (
      <a class={cls} href={props.href} title={props.title} aria-label={props.ariaLabel} {...props.attrs}>
        {body}
      </a>
    );
  }
  return (
    <button class={cls} type={props.type ?? 'button'} disabled={props.disabled} title={props.title} aria-label={props.ariaLabel} {...props.attrs}>
      {body}
    </button>
  );
}
