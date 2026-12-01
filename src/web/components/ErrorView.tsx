import type { Decoded } from '../../decode/index.js';
import { optText } from '../../sysdb/query-helpers.js';
import { plural } from '../format.js';
import { groupFrames, parseStack } from '../stack.js';
import { CopyButton } from './CopyButton.js';
import { DetailsButton, DetailsDialog } from './DetailsModal.js';
import { KeyValueList } from './KeyValueList.js';
import { PayloadView, bytes } from './PayloadView.js';
import { Mono } from './IdText.js';
import { HiddenPayload, payloadsHidden } from './HiddenPayload.js';

interface ErrorShape {
  name?: string;
  message?: string;
  stack?: string;
  cause?: unknown;
  errors?: unknown[];
  extra: [string, unknown][];
}

const KNOWN = new Set(['name', 'message', 'stack', 'cause', 'errors']);

/** Pull name/message/stack/cause/errors and the remaining own fields out of a decoded error value. */
export function errorShape(v: unknown): ErrorShape | null {
  if (typeof v === 'string') return { message: v, extra: [] };
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const shape: ErrorShape = {
    name: optText(o.name),
    message: optText(o.message),
    stack: optText(o.stack),
    cause: o.cause,
    errors: Array.isArray(o.errors) ? o.errors : undefined,
    extra: Object.entries(o).filter(([k, val]) => !KNOWN.has(k) && val !== undefined && val !== null && val !== ''),
  };
  if (!shape.name && !shape.message && !shape.stack) return null;
  return shape;
}

/** "Name: message" + stack, what people paste into issues. */
export function errorCopyText(s: ErrorShape): string {
  const head = [s.name, s.message].filter(Boolean).join(': ');
  return s.stack && !s.stack.startsWith(head) ? `${head}\n${s.stack}` : (s.stack ?? head);
}

export interface RetriesInfo {
  step: string;
  retries: number;
  /** Messages of the underlying attempts, oldest first (may be empty when not recorded). */
  attempts: { name?: string; message: string; stack?: string }[];
}

const RETRIES_RE = /Step (.+?) has exceeded its maximum of (\d+) retries/;

/**
 * DBOS "retries exhausted" errors: TS DBOSMaxStepRetriesError (dbosErrorCode 23, `errors: Error[]`,
 * message "Step X has exceeded its maximum of N retries. Previous errors: Error 1: … . Error 2: …"),
 * Python DBOSMaxStepRetriesExceeded (step_name, max_retries, errors).
 */
export function retriesInfo(s: ErrorShape): RetriesInfo | null {
  const extra = Object.fromEntries(s.extra);
  const byCode = extra.dbosErrorCode === 23 || extra.dbosErrorCode === '23';
  const byName = s.name === 'DBOSMaxStepRetriesError' || s.name === 'DBOSMaxStepRetriesExceeded';
  const m = s.message ? RETRIES_RE.exec(s.message) : null;
  if (!byCode && !byName && !m) return null;
  const step = (m?.[1] ?? (typeof extra.step_name === 'string' ? extra.step_name : undefined) ?? 'step').trim();
  const retries = Number(m?.[2] ?? extra.max_retries ?? s.errors?.length ?? 0);
  let attempts: RetriesInfo['attempts'] = [];
  if (s.errors?.length) {
    attempts = s.errors.map((e) => {
      const sub = errorShape(e);
      return { name: sub?.name, message: sub?.message ?? (typeof e === 'string' ? e : JSON.stringify(e)), stack: sub?.stack };
    });
  } else if (s.message && /Previous errors:/.test(s.message)) {
    const tail = s.message.slice(s.message.indexOf('Previous errors:') + 'Previous errors:'.length);
    attempts = tail
      .split(/(?:^|\.?\s+)Error \d+:\s*/)
      .map((x) => x.trim().replace(/\.$/, ''))
      .filter(Boolean)
      .map((message) => ({ message }));
  }
  return { step, retries, attempts };
}

/** Identical consecutive attempts collapse into one entry ("Attempt 1–4"). */
export function dedupeAttempts(attempts: RetriesInfo['attempts']): { from: number; to: number; attempt: RetriesInfo['attempts'][number] }[] {
  const out: { from: number; to: number; attempt: RetriesInfo['attempts'][number] }[] = [];
  attempts.forEach((a, i) => {
    const last = out.at(-1);
    if (last && last.attempt.message === a.message && last.attempt.name === a.name) last.to = i + 1;
    else out.push({ from: i + 1, to: i + 1, attempt: a });
  });
  return out;
}

/** The headline for an error: retries-exhausted errors become "Step X failed after N retries" + the last cause. */
function Headline(props: { shape: ErrorShape; retries: RetriesInfo | null }) {
  const { shape, retries } = props;
  if (retries) {
    const last = retries.attempts.at(-1);
    const same = retries.attempts.length > 1 && retries.attempts.every((a) => a.message === last?.message);
    return (
      <div class="err-head">
        <span class="err-pill mono">{shape.name ?? 'Error'}</span>
        <div class="err-message-wrap">
          <p class="err-message">
            Step <Mono>{retries.step}</Mono> failed after {retries.retries} retries
          </p>
          {last && (
            <p class="err-cause">
              {last.message}
              {same && <span class="muted"> · same error all {retries.attempts.length} times</span>}
            </p>
          )}
        </div>
      </div>
    );
  }
  return (
    <div class="err-head">
      <span class="err-pill mono">{shape.name ?? 'Error'}</span>
      <p class="err-message">{shape.message ?? (shape.name ? '' : 'Unknown error')}</p>
    </div>
  );
}

const fmt = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v));

function Stack(props: { stack: string; stateKey: string }) {
  const parsed = parseStack(props.stack);
  if (parsed.kind === 'text') return <pre class="stack-text">{parsed.raw}</pre>;
  return (
    <ol class="frames">
      {groupFrames(parsed.frames).map((g, i) =>
        g.kind === 'frame' ? (
          <li class={`frame${g.first ? ' is-culprit' : ''}`}>
            <span class="frame-fn">{g.frame.async ? 'async ' : ''}{g.frame.fn ?? '<anonymous>'}</span>
            <span class="frame-loc mono" title={g.frame.full}>
              {g.frame.location}
            </span>
          </li>
        ) : (
          <li class="frame-group">
            <details data-keep-open="" data-key={`${props.stateKey}~fw${i}`}>
              <summary>
                {plural(g.frames.length, 'framework frame')}
              </summary>
              <ol class="frames">
                {g.frames.map((f) => (
                  <li class="frame is-framework">
                    <span class="frame-fn">{f.fn ?? '<anonymous>'}</span>
                    <span class="frame-loc mono" title={f.full}>
                      {f.location}
                    </span>
                  </li>
                ))}
              </ol>
            </details>
          </li>
        ),
      )}
    </ol>
  );
}

function ErrorBody(props: { shape: ErrorShape; stateKey: string; depth: number }) {
  const s = props.shape;
  const cause = props.depth < 5 ? errorShape(s.cause) : null;
  const retries = retriesInfo(s);
  return (
    <>
      <Headline shape={s} retries={retries} />
      {s.extra.length > 0 && <KeyValueList items={s.extra.map(([k, v]) => ({ label: k, value: <span class="mono err-fact">{fmt(v)}</span> }))} />}
      {s.stack && <Stack stack={s.stack} stateKey={props.stateKey} />}
      {retries && retries.attempts.length > 0 && (
        <div class="err-attempts">
          <p class="err-sub">Attempts ({retries.attempts.length})</p>
          <ol class="attempts">
            {dedupeAttempts(retries.attempts).map((g, i) => (
              <li class="attempt">
                <p class="attempt-head">
                  <span class="attempt-n num">{g.from === g.to ? `Attempt ${g.from}` : `Attempts ${g.from}–${g.to}`}</span>
                  <span class="attempt-msg">
                    {g.attempt.name && <span class="mono">{g.attempt.name}: </span>}
                    {g.attempt.message}
                  </span>
                </p>
                {g.attempt.stack && <Stack stack={g.attempt.stack} stateKey={`${props.stateKey}~a${i}`} />}
              </li>
            ))}
          </ol>
        </div>
      )}
      {!retries && s.errors && s.errors.length > 0 && (
        <div class="err-aggregate">
          <p class="err-sub">{s.errors.length} errors</p>
          {s.errors.map((e, i) => {
            const sub = errorShape(e);
            return sub ? (
              <div class="err-nested">
                <ErrorBody shape={sub} stateKey={`${props.stateKey}~e${i}`} depth={props.depth + 1} />
              </div>
            ) : (
              <pre class="stack-text">{fmt(e)}</pre>
            );
          })}
        </div>
      )}
      {cause && (
        <div class="err-nested">
          <p class="err-sub">Caused by</p>
          <ErrorBody shape={cause} stateKey={`${props.stateKey}~cause`} depth={props.depth + 1} />
        </div>
      )}
    </>
  );
}

/** The full decoded error, collapsed, for copy/inspection. */
function RawError(props: { decoded: Decoded; stateKey: string; src?: string }) {
  return (
    <details class="err-raw" data-keep-open="" data-key={`${props.stateKey}~raw`}>
      <summary>Raw error</summary>
      <PayloadView decoded={props.decoded} label="error" stateKey={`${props.stateKey}~rawv`} src={props.src} />
    </details>
  );
}

const clsName = (p: { compact?: boolean; summary?: boolean }) => `error-view${p.compact ? ' is-compact' : ''}${p.summary ? ' is-summary' : ''}`;

/**
 * A workflow or step error, made readable: type pill and headline (retries-exhausted errors become
 * "Step X failed after N retries" with the last cause), extra fields, the stack as frames (app frames
 * prominent, framework frames folded, the first app frame marked), deduplicated attempts, cause
 * chains, and the raw decoded error collapsed at the bottom.
 *
 * `summary`: the compact top-of-page card: headline only, plus `where` ("Failed in step …, View
 * details ↓"). When the error has no step to hold its details (`details`), they sit in a collapsed
 * "Details" section of the card instead.
 */
export function ErrorView(props: { decoded: Decoded; stateKey: string; compact?: boolean; summary?: boolean; details?: boolean; where?: unknown; /** The error's payload route (see PayloadView `src`). */ src?: string }) {
  const cls0 = clsName(props);
  // Hidden payloads (authz): not even the headline (type + message); where it failed still shows.
  if (payloadsHidden())
    return (
      <section class={cls0} role="alert">
        <div class="err-head">
          <span class="err-pill mono">Error</span>
        </div>
        <HiddenPayload what="Error" error />
        {props.where}
      </section>
    );
  const d = props.decoded;
  const shape = d.kind === 'json' || d.kind === 'text' ? errorShape(d.kind === 'json' ? d.value : d.display) : null;
  const cls = clsName(props);
  // Python pickles: the decoder reads class names and strings without unpickling.
  const pk = d.pickle?.summary;
  if (!shape && pk && (pk.errorClass || pk.message)) {
    const errorClass = pk.errorClass?.split('.').pop();
    const scanned: ErrorShape = { name: errorClass, message: pk.message, extra: [] };
    const strings = d.pickle?.strings ?? [];
    // Python DBOSMaxStepRetriesExceeded: step_name / max_retries / errors only exist as strings here.
    const retries =
      errorClass === 'DBOSMaxStepRetriesExceeded'
        ? { step: strings.find((x) => /^[A-Za-z_][\w.]*$/.test(x) && x !== errorClass && !x.includes('.')) ?? 'step', retries: Number(strings.find((x) => /^\d+$/.test(x)) ?? 0), attempts: [] }
        : retriesInfo(scanned);
    return (
      <section class={cls} role="alert">
        <div class="err-copy">
          <CopyButton value={[errorClass, pk.message].filter(Boolean).join(': ')} label="Copy error as text" />
        </div>
        <Headline shape={scanned} retries={retries} />
        <p class="err-note">Read from the pickle without running it.</p>
        {props.where}
        {!props.summary && (
          <RawError decoded={d} stateKey={props.stateKey} src={props.src} />
        )}
      </section>
    );
  }
  if (!shape) {
    const pickled = /pickle/i.test(d.format);
    return (
      <section class={cls} role="alert">
        <div class="err-head">
          <span class="err-pill mono">{pickled ? 'Python exception' : 'Error'}</span>
          <p class="err-message">
            {d.kind === 'opaque' ? `Not decoded: ${pickled ? 'pickled by the Python SDK' : d.format} (${bytes(d.binaryBytes ?? d.rawBytes)})` : 'The error could not be read.'}
          </p>
          <CopyButton value={d.display} label="Copy the raw stored error" />
        </div>
        {props.where}
      </section>
    );
  }
  const copy = (
    <div class="err-copy">
      <CopyButton value={errorCopyText(shape)} label="Copy error and stack as text" />
    </div>
  );
  if (props.summary) {
    return (
      <section class={cls} role="alert">
        {copy}
        <Headline shape={shape} retries={retriesInfo(shape)} />
        {props.where}
        {props.details && (
          <>
            {/* A <dialog> can't live inside a <p>: the trigger goes in the sentence, the dialog after it. */}
            <p class="err-where">
              Thrown in the workflow body (no step recorded it). <DetailsButton id={`${props.stateKey}-details`} />
            </p>
            <DetailsDialog id={`${props.stateKey}-details`} title="Error details">
              <div class="err-details-body">
                <ErrorBody shape={shape} stateKey={`${props.stateKey}-m`} depth={0} />
                <RawError decoded={d} stateKey={props.stateKey} src={props.src} />
              </div>
            </DetailsDialog>
          </>
        )}
      </section>
    );
  }
  return (
    <section class={cls} role="alert">
      {copy}
      <ErrorBody shape={shape} stateKey={props.stateKey} depth={0} />
      {props.where}
      <RawError decoded={d} stateKey={props.stateKey} src={props.src} />
    </section>
  );
}
