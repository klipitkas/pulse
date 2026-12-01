import type { Child } from 'hono/jsx';

/**
 * Card surface: a header row (title + meta/actions slot) and a body. Bodies that are "inset"
 * (tables, stat strips) bring their own inset styling. `attrs` carries hx-* attributes so a card
 * can refresh itself.
 */
export function Card(props: {
  id?: string;
  title: Child;
  actions?: Child;
  class?: string;
  attrs?: Record<string, string | undefined>;
  children?: Child;
}) {
  const titleId = props.id ? `${props.id}-title` : undefined;
  return (
    <section id={props.id} class={['card', props.class].filter(Boolean).join(' ')} aria-labelledby={titleId} {...props.attrs}>
      <header class="card-head">
        <h2 id={titleId} class="card-title">
          {props.title}
        </h2>
        {props.actions}
      </header>
      {props.children}
    </section>
  );
}
