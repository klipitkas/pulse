import { createHash } from 'node:crypto';
import type { Decoded } from '../../decode/index.js';

// Bounds for rendering stored payloads. A payload is a server-rendered
// tree only while it is small; above the budget it is plain text with the tree on demand, and every
// object/array shows at most CHILD_CAP children before a "Show N more" that loads the next slice.

/** Children rendered per object/array before "Show N more"; also the size of each further slice. */
export const CHILD_CAP = 100;
/** Above this much display text a payload renders as plain text (the tree loads on demand). */
export const TEXT_BUDGET = 64 * 1024;
/** Above this many JSON values (keys and items, nested) a payload renders as plain text. */
export const NODE_BUDGET = 5_000;
/** Copy text above this size is fetched on click instead of being embedded in the page. */
export const INLINE_COPY_MAX = 64 * 1024;

/** Path of a value inside the decoded payload: object keys and array indices. */
export type JsonPath = (string | number)[];

/**
 * Where a payload can be fetched again (the payload route of its workflow, with `?of=…`). Absent for
 * values that have no route (the component gallery, action dialogs): then nothing is capped.
 */
export type PayloadSrc = string | undefined;

export const withParams = (src: string, params: Record<string, string | number>): string =>
  `${src}${src.includes('?') ? '&' : '?'}${Object.entries(params)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&')}`;

/** A CSS-safe element id for a state key (keys can hold any event key text). */
export const domId = (prefix: string, key: string): string => `${prefix}-${createHash('sha1').update(key).digest('hex').slice(0, 12)}`;

/** JSON values in `v` (containers and leaves), counting no further than `max`. */
export function countNodes(v: unknown, max: number): number {
  let n = 0;
  const stack: unknown[] = [v];
  while (stack.length && n <= max) {
    const x = stack.pop();
    n++;
    if (x !== null && typeof x === 'object') for (const c of Object.values(x as object)) stack.push(c);
  }
  return n;
}

/**
 * The payload as plain text, complete: pretty JSON (2-space) for structured values, the string itself
 * for strings, the stored text otherwise. What Copy copies and what the plain-text view shows.
 */
const fullTextMemo = new WeakMap<Decoded, string>();

export function fullText(d: Decoded): string {
  if (d.kind === 'json') {
    if (typeof d.value === 'string') return d.value;
    // display is already the pretty-printed value unless it was cut for size.
    if (!d.truncated) return d.display;
    const cached = fullTextMemo.get(d);
    if (cached !== undefined) return cached;
    let out: string;
    try {
      out = JSON.stringify(d.value, null, 2) ?? d.display;
    } catch {
      out = d.display;
    }
    fullTextMemo.set(d, out);
    return out;
  }
  return d.display;
}

/** Whether a decoded JSON payload is small enough to render as a tree right away. */
export function withinBudget(d: Decoded): boolean {
  if (d.kind !== 'json') return true;
  if (d.truncated || d.display.length > TEXT_BUDGET) return false;
  return countNodes(d.value, NODE_BUDGET) <= NODE_BUDGET;
}

/**
 * Where the first slice of a long text ends: at most TEXT_BUDGET characters, after the last line
 * break in its final quarter when there is one, never inside a surrogate pair.
 */
export function headEnd(text: string, budget = TEXT_BUDGET): number {
  if (text.length <= budget) return text.length;
  const nl = text.lastIndexOf('\n', budget - 1);
  let end = nl >= budget * 0.75 ? nl + 1 : budget;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return end;
}

/** The value at `path` inside `root`, or undefined when the path doesn't lead anywhere. */
export function valueAt(root: unknown, path: JsonPath): unknown {
  let cur = root;
  for (const k of path) {
    if (cur === null || typeof cur !== 'object') return undefined;
    if (Array.isArray(cur)) {
      if (typeof k !== 'number' || k < 0 || k >= cur.length) return undefined;
      cur = cur[k];
    } else {
      if (typeof k !== 'string' || !Object.hasOwn(cur, k)) return undefined;
      cur = (cur as Record<string, unknown>)[k];
    }
  }
  return cur;
}

/** Parses a `at=` query value (a JSON array of keys/indices), or undefined when it isn't one. */
export function parsePath(s: string | undefined): JsonPath | undefined {
  if (s === undefined || s.length > 4000) return undefined;
  try {
    const v: unknown = JSON.parse(s);
    if (!Array.isArray(v) || v.length > 100) return undefined;
    return v.every((x) => typeof x === 'string' || (typeof x === 'number' && Number.isInteger(x) && x >= 0)) ? (v as JsonPath) : undefined;
  } catch {
    return undefined;
  }
}
