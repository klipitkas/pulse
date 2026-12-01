import type { Child } from 'hono/jsx';
import { isLongString } from '../../decode/index.js';
import { plural } from '../format.js';
import { CHILD_CAP, domId, withParams, type JsonPath, type PayloadSrc } from './payload-budget.js';

// Server-side JSON rendering: highlighted tokens, collapsible nodes and long strings as prose.
// Display only; values come already made display-safe by src/decode (no __proto__, depth marker).
// Escaping is hono/jsx's: every value goes in as a text child, never as raw HTML.

export type JsonTokenClass = 'j-key' | 'j-str' | 'j-num' | 'j-bool' | 'j-null' | 'j-punc';
export interface JsonToken {
  cls: JsonTokenClass;
  text: string;
}

/** A primitive as its JSON token. Big ints arrive as strings from the decoder and stay strings. */
export function primitiveToken(v: unknown): JsonToken {
  if (v === null || v === undefined) return { cls: 'j-null', text: 'null' };
  if (typeof v === 'string') return { cls: 'j-str', text: JSON.stringify(v) };
  if (typeof v === 'number') return { cls: 'j-num', text: Number.isFinite(v) ? String(v) : JSON.stringify(String(v)) };
  if (typeof v === 'boolean') return { cls: 'j-bool', text: String(v) };
  return { cls: 'j-str', text: JSON.stringify(String(v)) };
}

/**
 * Flat token stream of a value, as JSON.stringify(v, null, 2) would print it (minus whitespace).
 * Used for tests and for copy; rendering uses the nested JSX below.
 */
export function tokenizeJson(v: unknown): JsonToken[] {
  const out: JsonToken[] = [];
  const p = (text: string) => out.push({ cls: 'j-punc', text });
  const walk = (x: unknown) => {
    if (Array.isArray(x)) {
      p('[');
      x.forEach((item, i) => {
        if (i) p(',');
        walk(item);
      });
      p(']');
    } else if (x !== null && typeof x === 'object') {
      p('{');
      Object.entries(x as Record<string, unknown>).forEach(([k, val], i) => {
        if (i) p(',');
        out.push({ cls: 'j-key', text: JSON.stringify(k) });
        p(':');
        walk(val);
      });
      p('}');
    } else out.push(primitiveToken(x));
  };
  walk(v);
  return out;
}

/** Strings worth reading as text (decode's rule, shared). */
export { isLongString };

/** Lines the value would take pretty-printed, counting no further than `max`: decides whether deep nodes start collapsed. */
export function jsonLineCount(v: unknown, max = Infinity): number {
  let s: string;
  try {
    s = JSON.stringify(v, null, 2) ?? '';
  } catch {
    return 1;
  }
  let n = 1;
  for (let i = s.indexOf('\n'); i !== -1 && n < max; i = s.indexOf('\n', i + 1)) n++;
  return n;
}

/** Above this many pretty-printed lines, deep nodes start collapsed. */
const COLLAPSE_LINES = 40;

/**
 * A string as JSON shows it (quotes, escapes), but with its real newlines as line breaks, so long
 * text (LLM output) stays readable inside the JSON structure. Escapes everything else like
 * JSON.stringify. A literal backslash-n in the value stays escaped.
 */
export function jsonStringWithBreaks(text: string): string {
  const json = JSON.stringify(text);
  let out = '';
  for (let k = 0; k < json.length; k++) {
    const ch = json[k];
    if (ch === '\\') {
      const next = json[k + 1];
      out += next === 'n' ? '\n' : ch + next;
      k++;
    } else out += ch;
  }
  return out;
}

/**
 * Long JSON string: green mono, quoted, wrapped with a hanging indent under the opening quote, and
 * always shown in full (the decoder's maxChars cap is the only limit).
 */
export function LongString(props: { text: string; stateKey: string; comma?: boolean }) {
  return (
    <span class="j-longwrap">
      <span class="j-str j-long">
        {jsonStringWithBreaks(props.text)}
        {props.comma && <span class="j-punc">,</span>}
      </span>
    </span>
  );
}

interface NodeProps {
  value: unknown;
  /** Path-based key, stable across refreshes ("inputs.0.items"). */
  path: string;
  depth: number;
  /** Nodes at depth ≥ 2 start closed (large values). */
  collapseDeep: boolean;
  /** Prefix printed before the value on its first line ("\"key\": "), and a trailing comma. */
  label?: Child;
  comma?: boolean;
  /** Where the value sits in the payload, and the payload's route: enables "Show N more". */
  at: JsonPath;
  src: PayloadSrc;
}

function Punc(props: { children: string }) {
  return <span class="j-punc">{props.children}</span>;
}

function JsonNode(props: NodeProps): Child {
  const { value, path, depth } = props;
  const comma = props.comma ? <Punc>,</Punc> : null;
  if (isLongString(value)) {
    return (
      <div class="j-line j-long-line">
        {props.label}
        <LongString text={value} stateKey={path} comma={props.comma} />
      </div>
    );
  }
  const isArr = Array.isArray(value);
  if (!isArr && (value === null || typeof value !== 'object')) {
    const t = primitiveToken(value);
    return (
      <div class="j-line">
        {props.label}
        <span class={t.cls}>{t.text}</span>
        {comma}
      </div>
    );
  }
  const entries = entriesOf(value);
  const [open, close] = isArr ? ['[', ']'] : ['{', '}'];
  if (entries.length === 0) {
    return (
      <div class="j-line">
        {props.label}
        <Punc>{open + close}</Punc>
        {comma}
      </div>
    );
  }
  const count = plural(entries.length, isArr ? 'item' : 'key');
  const startOpen = depth < 2 || !props.collapseDeep;
  return (
    <details class="j-node" data-keep-open="" data-key={path} open={startOpen}>
      <summary class="j-line">
        {props.label}
        <Punc>{open}</Punc>
        <span class="j-fold">
          {'…'}
          <Punc>{close}</Punc>
          {comma}
          <span class="j-count">{count}</span>
        </span>
      </summary>
      <div class="j-children">
        <JsonChildren value={value} entries={entries} path={path} depth={depth} collapseDeep={props.collapseDeep} at={props.at} src={props.src} from={0} />
      </div>
      <div class="j-line j-close">
        <Punc>{close}</Punc>
        {comma}
      </div>
    </details>
  );
}

type Entry = [string | number, unknown];

const entriesOf = (value: unknown): Entry[] => (Array.isArray(value) ? value.map((v, i): Entry => [i, v]) : Object.entries(value as Record<string, unknown>));

interface ChildrenProps {
  value: unknown;
  entries?: Entry[];
  path: string;
  depth: number;
  collapseDeep: boolean;
  at: JsonPath;
  src: PayloadSrc;
  /** First child to render. */
  from: number;
}

/**
 * The children of one object/array from index `from`: at most CHILD_CAP of them when the payload has
 * a route (`src`), followed by a "Show N more" disclosure that loads the next slice on first open
 * (pulse.js `lazy`; keyed, so an open one reloads after a live swap). Without JS the disclosure links
 * to the whole value as plain text.
 */
export function JsonChildren(props: ChildrenProps): Child {
  const entries = props.entries ?? entriesOf(props.value);
  const isArr = Array.isArray(props.value);
  const to = props.src ? Math.min(entries.length, props.from + CHILD_CAP) : entries.length;
  const rest = entries.length - to;
  const moreKey = `${props.path}~more${to}`;
  const moreId = domId('jm', moreKey);
  const next = Math.min(rest, CHILD_CAP);
  return (
    <>
      {entries.slice(props.from, to).map(([k, v], j) => (
        <JsonNode
          value={v}
          path={`${props.path}.${k}`}
          depth={props.depth + 1}
          collapseDeep={props.collapseDeep}
          comma={props.from + j < entries.length - 1}
          at={[...props.at, k]}
          src={props.src}
          label={
            isArr ? undefined : (
              <>
                <span class="j-key">{JSON.stringify(k)}</span>
                <Punc>{': '}</Punc>
              </>
            )
          }
        />
      ))}
      {rest > 0 && props.src && (
        <details class="j-more" data-component="lazy" data-keep-open="" data-key={moreKey} data-lazy-target={`#${moreId}`}>
          <summary class="j-line">
            <span class="j-more-btn">Show {next.toLocaleString('en-US')} more</span>
            {rest > next && <span class="j-count">{rest.toLocaleString('en-US')} not shown</span>}
          </summary>
          <div
            id={moreId}
            class="j-more-body"
            data-lazy-url={withParams(props.src, { view: 'more', at: JSON.stringify(props.at), from: to, sk: props.path, d: props.depth, c: props.collapseDeep ? 1 : 0 })}
          >
            <a class="lazy-fallback nojs-only j-more-btn" href={withParams(props.src, { view: 'text' })}>
              Open the whole value as text
            </a>
          </div>
        </details>
      )}
    </>
  );
}

/**
 * Highlighted, collapsible JSON. Every object/array is a <details> keyed by its path, so open state
 * survives live refreshes. Large values (> 40 lines) start with nodes below level 2 closed. With a
 * payload route (`src`), each node shows its first CHILD_CAP children and loads the rest on request.
 */
export function JsonView(props: { value: unknown; stateKey: string; src?: PayloadSrc; at?: JsonPath }) {
  const collapseDeep = jsonLineCount(props.value, COLLAPSE_LINES + 1) > COLLAPSE_LINES;
  return (
    <div class="json">
      <JsonNode value={props.value} path={props.stateKey} depth={0} collapseDeep={collapseDeep} at={props.at ?? []} src={props.src} />
    </div>
  );
}

/** Whether a value renders as a tree (has nested objects/arrays) and so gets Expand/Collapse all. */
export function isTree(v: unknown): boolean {
  if (v === null || typeof v !== 'object') return false;
  // Iterative bounded check: short-circuits as soon as depth > 2 without spreading large arrays/objects.
  const stack: { x: object; d: number }[] = [{ x: v, d: 1 }];
  let visited = 0;
  while (stack.length > 0 && visited < 500) {
    const { x, d } = stack.pop()!;
    visited++;
    const vals = Array.isArray(x) ? x : Object.values(x);
    for (let i = 0; i < vals.length; i++) {
      const child = vals[i];
      if (child !== null && typeof child === 'object') {
        if (d + 1 > 2) return true;
        stack.push({ x: child, d: d + 1 });
      }
      if (i >= 100) break;
    }
  }
  return jsonLineCount(v, COLLAPSE_LINES + 1) > COLLAPSE_LINES;
}

export interface ArgBlock {
  label: string;
  value: unknown;
}

/**
 * Workflow inputs as arguments: TS stores a positional array; Python portable JSON stores
 * {positionalArgs, namedArgs}. Returns null when the shape isn't recognisable (show the value).
 */
export function argBlocks(v: unknown): ArgBlock[] | null {
  if (Array.isArray(v)) return v.map((value, i) => ({ label: `arg ${i}`, value }));
  if (v !== null && typeof v === 'object') {
    const o = v as Record<string, unknown>;
    const keys = Object.keys(o);
    if (keys.length > 0 && keys.every((k) => k === 'positionalArgs' || k === 'namedArgs') && (Array.isArray(o.positionalArgs) || o.positionalArgs === undefined)) {
      const pos = ((o.positionalArgs as unknown[]) ?? []).map((value, i) => ({ label: `arg ${i}`, value }));
      const named = o.namedArgs && typeof o.namedArgs === 'object' ? Object.entries(o.namedArgs as Record<string, unknown>).map(([k, value]) => ({ label: k, value })) : [];
      return [...pos, ...named];
    }
  }
  return null;
}
