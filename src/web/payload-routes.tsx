// Routes behind the bounded payload rendering:
//   GET …/workflows/:id/payload?of=…   one stored value: a slice of a capped JSON node (view=more),
//                                      the rest of a long text (view=rest), the whole tree
//                                      (view=tree, "Open as tree"), or the plain text (view=text,
//                                      also what a non-htmx request gets: Copy and the no-JS links).
//   GET …/workflows/:id/steps/:n       a step's payloads, loaded the first time its row opens; without
//                                      htmx it redirects to the page with that step open (?step=n).
import type { Context, Env, Hono } from 'hono';
import { decodeOptionsFor, decodePayload, type Decoded } from '../decode/index.js';
import type { AppInfo } from '../registry.js';
import type { SysDbReader } from '../sysdb/types.js';
import { JsonChildren, PayloadTools, PayloadView } from './components/index.js';
import { fullText, parsePath, valueAt } from './components/payload-budget.js';
import { describeError } from './errors.js';
import { payloadUrl, workflowUrl, type PayloadRef } from './query.js';
import { StepPayloads } from './views/workflow.js';

export interface PayloadRouteDeps {
  appOf: (c: Context) => AppInfo | undefined;
  readerOf: (a: AppInfo) => SysDbReader;
}

const int = (s: string | undefined, max = 1e9): number | undefined => (s !== undefined && /^\d{1,9}$/.test(s) && Number(s) <= max ? Number(s) : undefined);

/** The `of=…` query as a PayloadRef, or undefined when it isn't a valid one. */
export function parsePayloadRef(q: (k: string) => string | undefined): PayloadRef | undefined {
  const of = q('of');
  if (of === 'inputs' || of === 'output' || of === 'error') return { of };
  if (of === 'step') {
    const n = int(q('n'));
    const part = q('part');
    return n !== undefined && (part === 'output' || part === 'error') ? { of, n, part } : undefined;
  }
  if (of === 'event') {
    const key = q('key');
    const h = q('h');
    if (key === undefined || key.length > 2000) return undefined;
    if (h === undefined) return { of, key };
    const hi = int(h);
    return hi === undefined ? undefined : { of, key, h: hi };
  }
  if (of === 'message') {
    const n = int(q('n'));
    return n === undefined ? undefined : { of, n };
  }
  return undefined;
}

/** The decoded value a ref points at, or null when the workflow or the value doesn't exist. */
export async function resolvePayload(reader: SysDbReader, app: AppInfo, id: string, ref: PayloadRef): Promise<Decoded | null> {
  const dec = decodeOptionsFor(app);
  switch (ref.of) {
    case 'inputs':
    case 'output':
    case 'error': {
      const wf = await reader.getWorkflow(id);
      return wf ? decodePayload(wf[ref.of], dec) : null;
    }
    case 'step': {
      const s = await reader.getStep(id, ref.n);
      return s ? decodePayload(s[ref.part], dec) : null;
    }
    case 'event': {
      const e = (await reader.listEvents(id)).find((x) => x.key === ref.key);
      if (!e) return null;
      if (ref.h === undefined) return decodePayload(e.value, dec);
      const h = e.history?.[ref.h];
      return h ? decodePayload(h.value, dec) : null;
    }
    case 'message': {
      const m = (await reader.listMessages(id))[ref.n];
      return m ? decodePayload(m.message, dec) : null;
    }
  }
}

const KEY_MAX = 1000;

export function mountPayloadRoutes<E extends Env>(app: Hono<E>, deps: PayloadRouteDeps): void {
  app.get('/apps/:appId/workflows/:workflowId/payload', async (c) => {
    const a = deps.appOf(c);
    const id = c.req.param('workflowId');
    const ref = parsePayloadRef((k) => c.req.query(k));
    if (!a || id.length > 500 || !ref) return c.text('Not found', 404);
    const view = c.req.query('view');
    const hx = c.req.header('HX-Request') === 'true';
    let d: Decoded | null;
    try {
      d = await resolvePayload(deps.readerOf(a), a, id, ref);
    } catch (err) {
      const error = describeError(err, a.id);
      return hx && view !== 'text' && view !== undefined
        ? c.html(<p class="error-text" role="alert">{error.title}</p>, 500)
        : c.text(error.title, 500);
    }
    if (!d || d.kind === 'null') return c.text('Not found', 404);
    if (!hx || view === 'text' || view === undefined) return c.text(fullText(d));

    const key = c.req.query('sk') ?? 'payload';
    const src = payloadUrl(a, id, ref);
    if (key.length > KEY_MAX) return c.text('Bad request', 400);
    if (view === 'rest') {
      const from = int(c.req.query('from')) ?? 0;
      return c.html(<pre class="j-pre">{fullText(d).slice(from)}</pre>);
    }
    if (view === 'more') {
      const at = parsePath(c.req.query('at'));
      const from = int(c.req.query('from'));
      const node = d.kind === 'json' && at ? valueAt(d.value, at) : undefined;
      if (!at || from === undefined || node === null || typeof node !== 'object') return c.text('Not found', 404);
      return c.html(
        <JsonChildren value={node} path={key} depth={int(c.req.query('d'), 1000) ?? 0} collapseDeep={c.req.query('c') === '1'} at={at} src={src} from={from} />,
      );
    }
    if (view === 'tree') {
      const label = c.req.query('label')?.slice(0, 40);
      const args = c.req.query('args') === '1';
      const inline = c.req.query('place') === 'inline';
      return c.html(
        <>
          <PayloadView decoded={d} stateKey={key} label={label} args={args} src={src} tree placement={inline ? 'inline' : 'card'} />
          {!inline && <PayloadTools decoded={d} stateKey={key} label={label} args={args} src={src} tree oob />}
        </>,
      );
    }
    return c.text('Bad request', 400);
  });

  app.get('/apps/:appId/workflows/:workflowId/steps/:n', async (c) => {
    const a = deps.appOf(c);
    const id = c.req.param('workflowId');
    const n = int(c.req.param('n'));
    if (!a || id.length > 500 || n === undefined) return c.text('Not found', 404);
    if (c.req.header('HX-Request') !== 'true') return c.redirect(`${workflowUrl(a, id)}?step=${n}#step-${n}`, 303);
    let step;
    try {
      step = await deps.readerOf(a).getStep(id, n);
    } catch (err) {
      const error = describeError(err, a.id);
      return c.html(<p class="error-text" role="alert">{error.title}</p>, 500);
    }
    if (!step) return c.text('Not found', 404);
    return c.html(<StepPayloads app={a} wfId={id} step={step} dec={decodeOptionsFor(a)} />);
  });
}
