import { isLongText, type Decoded } from '../../decode/index.js';
import { CopyButton } from './CopyButton.js';
import { JsonView, LongString, argBlocks, isTree } from './JsonView.js';
import { Mono } from './IdText.js';
import { HiddenPayload, payloadsHidden } from './HiddenPayload.js';
import { INLINE_COPY_MAX, TEXT_BUDGET, domId, fullText, headEnd, withParams, withinBudget, type JsonPath, type PayloadSrc } from './payload-budget.js';

const STRINGS_CAP = 24;

export function bytes(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} kB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** Visible label only for the not-happy states; the happy format goes into the size's title. */
function warning(d: Decoded): string | undefined {
  if (d.kind === 'opaque') return `${d.format.replace(/ \(.*\)$/, '')} · not decoded (${bytes(d.binaryBytes ?? d.rawBytes)})`;
  if (/shown raw/i.test(d.format)) return 'Custom types shown raw';
  if (d.truncated) return `Truncated: showing ${bytes(d.display.length)} of ${bytes(d.rawBytes)}`;
  return undefined;
}

/**
 * How a payload's value renders. `plain`: over the size budget, so plain text (the first slice, the
 * rest and the tree on request); only when the payload has a route to load those from.
 */
export function payloadMode(d: Decoded, src: PayloadSrc, tree?: boolean): 'tree' | 'plain' {
  if (!src || tree || d.kind === 'opaque' || d.kind === 'null') return 'tree';
  if (d.kind === 'text' || isLongText(d)) return fullText(d).length > TEXT_BUDGET ? 'plain' : 'tree';
  return withinBudget(d) ? 'tree' : 'plain';
}

/** Root path of each workflow argument inside the stored inputs (see argBlocks). */
function argPath(v: unknown, label: string, i: number): JsonPath {
  if (Array.isArray(v)) return [i];
  const positional = (v as { positionalArgs?: unknown[] }).positionalArgs?.length ?? 0;
  return i < positional ? ['positionalArgs', i] : ['namedArgs', label];
}

const payloadId = (key: string) => domId('pl', key);
const toolsId = (key: string) => domId('pt', key);

/**
 * Long text as plain text: the first TEXT_BUDGET characters, then "Show the remaining N kB", which
 * loads the rest on first open (pulse.js `lazy`). Without JS it links to the whole text.
 */
export function PlainText(props: { text: string; stateKey: string; src: string; from?: number }) {
  const from = props.from ?? 0;
  const end = from + headEnd(props.text.slice(from));
  const rest = props.text.length - end;
  const restId = domId('pr', props.stateKey);
  return (
    <div class="json j-plain">
      <pre class="j-pre">{props.text.slice(from, end)}</pre>
      {rest > 0 && (
        <details class="j-more j-rest" data-component="lazy" data-keep-open="" data-key={`${props.stateKey}~rest`} data-lazy-target={`#${restId}`}>
          <summary class="j-line">
            <span class="j-more-btn">Show the remaining {bytes(Buffer.byteLength(props.text.slice(end)))}</span>
          </summary>
          <div id={restId} class="j-more-body" data-lazy-url={withParams(props.src, { view: 'rest', from: end })}>
            <a class="lazy-fallback nojs-only j-more-btn" href={withParams(props.src, { view: 'text' })}>
              Open the whole value as text
            </a>
          </div>
        </details>
      )}
    </div>
  );
}

/**
 * A decoded payload (inputs, output, error, step output, event value, message). Sits directly on
 * the card's inset surface: a quiet header (size, Expand/Collapse all for trees, Copy) and the value
 * as highlighted, collapsible JSON; long strings read as prose; `args` splits workflow inputs into
 * labelled arguments; binary formats (pickle, gob) are labelled "not decoded" with the raw text
 * behind a disclosure. `stateKey` keys every disclosure so open state survives live refreshes.
 */
/**
 * Size (format in its title), amber problem label, Expand/Collapse all (trees) and Copy. Rendered in
 * a Card's header (`PayloadTools` + `PayloadView placement="card"`) or floating top-right inside the
 * value (the default). `data-for` ties the tree buttons to their payload.
 */
export function PayloadTools(props: {
  decoded: Decoded;
  stateKey: string;
  label?: string;
  args?: boolean;
  src?: PayloadSrc;
  tree?: boolean;
  /** Rendered inside the value (PayloadView's default) rather than in a card header. */
  inline?: boolean;
  /** Out-of-band replacement (the card header's tools after "Open as tree"). */
  oob?: boolean;
}) {
  const d = props.decoded;
  // Hidden payloads (authz): no size, no copy, no tree links.
  if (d.kind === 'null' || payloadsHidden()) return null;
  const warn = warning(d);
  const opaque = d.kind === 'opaque';
  const plain = payloadMode(d, props.src, props.tree) === 'plain';
  const tree = !opaque && !plain && d.kind === 'json' && isTree(d.value);
  // Over the budget, a structured value can still be opened as a tree (loaded on request).
  const canTree = plain && d.kind === 'json' && d.value !== null && typeof d.value === 'object';
  const sizeTitle = `Stored as ${d.format} · ${d.rawBytes.toLocaleString('en-US')} bytes${d.source ? ` (${d.source})` : ''}`;
  const large = Boolean(props.src && (d.truncated || d.rawBytes > INLINE_COPY_MAX));
  const text = large ? '' : fullText(d);
  const copyUrl = large || (props.src && text.length > INLINE_COPY_MAX) ? withParams(props.src!, { view: 'text' }) : undefined;
  return (
    <span class="payload-tools" id={toolsId(props.stateKey)} data-component="json-tools" data-for={props.stateKey} hx-swap-oob={props.oob ? 'true' : undefined}>
      {warn && <span class="payload-warn">{warn}</span>}
      <span class="payload-size num" title={sizeTitle}>
        {bytes(d.rawBytes)}
      </span>
      {tree && (
        <>
          <button type="button" class="link-btn" data-json="expand">
            Expand all
          </button>
          <button type="button" class="link-btn" data-json="collapse">
            Collapse all
          </button>
        </>
      )}
      {canTree && props.src && (
        <a
          class="link-btn"
          href={withParams(props.src, { view: 'text' })}
          hx-get={withParams(props.src, {
            view: 'tree',
            sk: props.stateKey,
            place: props.inline ? 'inline' : 'card',
            ...(props.args ? { args: 1 } : {}),
            ...(props.label ? { label: props.label } : {}),
          })}
          hx-target={`#${payloadId(props.stateKey)}`}
          hx-swap="outerHTML"
          hx-push-url="false"
        >
          Open as tree
        </a>
      )}
      <CopyButton value={copyUrl ? '' : text} url={copyUrl} label={opaque ? 'Copy the raw stored text' : `Copy ${props.label ?? 'value'} as JSON`} />
    </span>
  );
}

/**
 * A decoded payload (inputs, output, error, step output, event value, message): highlighted,
 * collapsible JSON; long strings stay JSON strings with real line breaks; `args` splits workflow
 * inputs into arguments (labelled only when there are several, each with its own copy); binary
 * formats (pickle, gob) are labelled "not decoded". `placement="card"`: the tools are in the card
 * header (render <PayloadTools/> there); otherwise they float in the value's top-right corner.
 * `stateKey` keys every disclosure so open state survives live refreshes.
 */
export function PayloadView(props: {
  decoded: Decoded;
  label?: string;
  empty?: string;
  stateKey?: string;
  args?: boolean;
  placement?: 'card' | 'inline';
  /** The payload's route: enables the size budget, "Show N more" and fetched copy (payload-budget.ts). */
  src?: PayloadSrc;
  /** Render as a tree whatever the size ("Open as tree"). */
  tree?: boolean;
}) {
  if (payloadsHidden()) return <HiddenPayload what={props.label} />;
  const d = props.decoded;
  const key = props.stateKey ?? 'payload';
  const src = props.src;
  if (d.kind === 'null') return <p class="payload-empty">{props.empty ?? 'No value.'}</p>;
  const opaque = d.kind === 'opaque';
  const plain = payloadMode(d, src, props.tree) === 'plain';
  const blocks = !opaque && !plain && props.args && d.kind === 'json' ? argBlocks(d.value) : null;
  const multi = blocks !== null && (blocks.length > 1 || blocks.some((b) => !b.label.startsWith('arg ')));
  let body;
  if (opaque) {
    const pk = d.pickle;
    const shown = pk ? pk.strings.slice(0, STRINGS_CAP) : [];
    body = (
      <>
        {pk && pk.strings.length > 0 ? (
          <div class="pickle-scan">
            <p class="payload-note">Readable strings (read from the pickle without running it)</p>
            <ul class="pickle-strings">
              {shown.map((x) => (
                <li class="mono">{x}</li>
              ))}
              {pk.strings.length > shown.length && <li class="pickle-more">+{pk.strings.length - shown.length} more</li>}
            </ul>
            {pk.classes.length > 0 && (
              <p class="pickle-refs">
                References: <Mono>{pk.classes.join(', ')}</Mono>
              </p>
            )}
            {pk.truncated && <p class="pickle-refs">Scanned the first 64 KiB only.</p>}
          </div>
        ) : (
          <p class="payload-note">Pulse never unpickles or runs stored data, so this value is shown only as stored.</p>
        )}
        <details class="payload-raw" data-keep-open="" data-key={`${key}~raw`}>
          <summary>Show bytes (base64)</summary>
          {src && d.display.length > TEXT_BUDGET ? <PlainText text={d.display} stateKey={`${key}~raw`} src={src} /> : <pre class="code-block">{d.display}</pre>}
        </details>
      </>
    );
  } else if (plain && src) {
    body = <PlainText text={fullText(d)} stateKey={key} src={src} />;
  } else if (d.kind === 'text' || (d.kind === 'json' && isLongText(d))) {
    body = (
      <div class="json">
        <div class="j-line j-long-line">
          <LongString text={d.kind === 'json' && typeof d.value === 'string' ? d.value : d.display} stateKey={key} />
        </div>
      </div>
    );
  } else if (blocks && blocks.length === 1 && !multi) {
    body = <JsonView value={blocks[0]!.value} stateKey={`${key}.0`} src={src} at={argPath(d.value, blocks[0]!.label, 0)} />;
  } else if (blocks && blocks.length > 0) {
    body = (
      <div class="args">
        {blocks.map((b, i) => (
          <div class="arg">
            <div class="arg-head">
              <span class="arg-label mono">{b.label}</span>
              <CopyButton value={JSON.stringify(b.value, null, 2) ?? ''} label={`Copy ${b.label}`} />
            </div>
            <JsonView value={b.value} stateKey={`${key}.${i}`} src={src} at={argPath(d.value, b.label, i)} />
          </div>
        ))}
      </div>
    );
  } else {
    body = <JsonView value={d.kind === 'json' ? d.value : d.display} stateKey={key} src={src} />;
  }
  const inline = props.placement !== 'card';
  return (
    <div class={`payload${opaque ? ' payload-opaque' : ''}${inline ? ' payload-inline' : ''}`} id={src ? payloadId(key) : undefined} data-payload={key}>
      {inline && <PayloadTools decoded={d} stateKey={key} label={props.label} args={props.args} src={src} tree={props.tree} inline />}
      {body}
    </div>
  );
}
