import type { Child } from 'hono/jsx';
import { Button } from './Button.js';

export interface Column<T> {
  /** Column key; also the width class `col-<key>`. */
  key: string;
  header: string;
  align?: 'right';
  cell: (row: T) => Child;
  /** Full value for the cell's title (truncated cells). */
  title?: (row: T) => string | undefined;
}

type Attrs = Record<string, string | undefined>;

/**
 * Table in an inset card body. Pass `empty` for the zero-row state, `banner` for a note above the
 * table, and `footer` (usually <LoadMore/>) below it. Notes live outside the <table> on purpose: a
 * colspan row would create columns for cells that CSS hides on narrow screens. `bodyId` names the
 * <tbody> so "Load more" can append to it. Loading state: the region gets .htmx-request and dims.
 */
export function DataTable<T>(props: { columns: Column<T>[]; rows: T[]; label: string; empty: Child; banner?: Child; footer?: Child; class?: string; bodyId?: string }) {
  if (props.rows.length === 0) return <>{props.empty}</>;
  return (
    <div class="table-scroll">
      {props.banner && <div class="table-note">{props.banner}</div>}
      <table class={['data-table', props.class].filter(Boolean).join(' ')} aria-label={props.label}>
        <thead>
          <tr>
            {props.columns.map((c, i) => (
              <th scope="col" class={colClass(c, props.columns[i - 1])}>
                {c.header}
              </th>
            ))}
          </tr>
        </thead>
        <tbody id={props.bodyId}>
          <DataRows columns={props.columns} rows={props.rows} />
        </tbody>
      </table>
      {props.footer}
    </div>
  );
}

/** `after-num`: a left-aligned column right after a right-aligned one gets extra lead-in (desktop CSS). */
const colClass = (c: { key: string; align?: 'right' }, prev?: { align?: 'right' }) =>
  `col-${c.key}${c.align === 'right' ? ' align-right' : ''}${prev?.align === 'right' && c.align !== 'right' ? ' after-num' : ''}`;

/** Just the <tr>s, for fragments that append to an existing table. */
export function DataRows<T>(props: { columns: Column<T>[]; rows: T[] }) {
  return (
    <>
      {props.rows.map((row) => (
        <tr>
          {props.columns.map((c, i) => (
            <td class={colClass(c, props.columns[i - 1])} title={c.title?.(row)} data-label={c.header}>
              {c.cell(row)}
            </td>
          ))}
        </tr>
      ))}
    </>
  );
}

/**
 * Keyset pagination footer (below the table, id="more"). With a next URL: "Load more", which htmx
 * answers with rows appended to `#<bodyId>` plus a replacement footer (out of band); a plain link
 * without JS. Without a next URL: no footer (or OOB delete to remove an existing button).
 */
export function LoadMore(props: { bodyId: string; nextUrl?: string; oob?: boolean; attrs?: Attrs }) {
  if (!props.nextUrl) {
    return props.oob ? <div id="more" hx-swap-oob="delete"></div> : null;
  }
  return (
    <div id="more" class="table-foot" hx-swap-oob={props.oob ? 'true' : undefined}>
      <Button
        variant="quiet"
        class="more-btn"
        href={props.nextUrl}
        loading
        attrs={{ 'hx-get': props.nextUrl, 'hx-target': `#${props.bodyId}`, 'hx-swap': 'beforeend', 'hx-push-url': 'false', ...props.attrs }}
      >
        Load more
      </Button>
    </div>
  );
}
