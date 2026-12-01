import type { Child } from 'hono/jsx';

/** Page title, optional subtitle, and an actions slot on the right (e.g. a SegmentedControl). */
export function PageHeader(props: { title: string; sub?: Child; actions?: Child }) {
  return (
    <header class="page-head">
      <div class="page-title">
        <h1>{props.title}</h1>
        {props.sub && <p class="page-sub">{props.sub}</p>}
      </div>
      {props.actions}
    </header>
  );
}
