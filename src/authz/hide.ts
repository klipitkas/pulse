// Payload hiding: with `hidePayloads`, no payload bytes leave the server.
//
// Two layers, so a view that forgets one still can't leak:
//  1. The authz middleware runs the request inside `withPayloadAccess`; PayloadView, PayloadTools and
//     ErrorView ask `payloadsHidden()` while rendering and draw the "Hidden by your permissions"
//     placeholder instead (no copy data, no raw view, no lazy/tree links).
//  2. Routes redact the data itself before rendering (redact* below): every payload's text is gone.
//     A present error keeps an empty text, so "this step failed" (status, not payload) still shows.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { EventRow, MessageRow, RawPayload, StepRow, WorkflowDetail } from '../sysdb/types.js';

const store = new AsyncLocalStorage<{ hidden: boolean }>();

/** Run `fn` (the rest of the request, rendering included) with payloads hidden or not. */
export function withPayloadAccess<T>(hidden: boolean, fn: () => T): T {
  return store.run({ hidden }, fn);
}

/** True while rendering for a principal whose access to this app hides payloads. */
export function payloadsHidden(): boolean {
  return store.getStore()?.hidden ?? false;
}

export const HIDDEN_TEXT = 'Hidden by your permissions';

const NONE: RawPayload = Object.freeze({ text: null, serialization: null }) as RawPayload;
/** An error that exists but whose content is hidden. */
const PRESENT: RawPayload = Object.freeze({ text: '', serialization: null }) as RawPayload;

export const redactPayload = (_p: RawPayload): RawPayload => NONE;
export const redactError = (p: RawPayload): RawPayload => (p.text === null ? NONE : PRESENT);

export const redactStep = (s: StepRow): StepRow => ({ ...s, output: NONE, error: redactError(s.error) });
export const redactEvent = (e: EventRow): EventRow => ({ ...e, value: NONE, history: e.history?.map((h) => ({ ...h, value: NONE })) });
export const redactMessage = (m: MessageRow): MessageRow => ({ ...m, message: NONE });
export function redactWorkflow<T extends WorkflowDetail>(wf: T): T {
  return { ...wf, inputs: NONE, output: NONE, error: redactError(wf.error), attributes: undefined };
}

/** The detail page's data (WorkflowData) with every payload removed. Never mutates its input (it may be shared). */
export function redactDetail<T extends { wf: WorkflowDetail; steps: StepRow[]; events: EventRow[]; messages: MessageRow[] }>(d: T): T {
  return { ...d, wf: redactWorkflow(d.wf), steps: d.steps.map(redactStep), events: d.events.map(redactEvent), messages: d.messages.map(redactMessage) };
}

type ReaderLike = {
  getWorkflow(id: string): Promise<WorkflowDetail | null>;
  getStep(id: string, n: number): Promise<StepRow | null>;
  listSteps(id: string, opts?: { payloads?: boolean | 'failed' }): Promise<StepRow[]>;
  listEvents(id: string): Promise<EventRow[]>;
  listMessages(id: string): Promise<MessageRow[]>;
};

/**
 * A reader whose payload-bearing reads come back redacted (for the lazy payload routes when payloads
 * are hidden). Everything else is passed through. Results are copies, so shared caches stay intact.
 */
export function redactingReader<R extends ReaderLike>(r: R): R {
  const over: Partial<Record<keyof ReaderLike, unknown>> = {
    getWorkflow: async (id: string) => {
      const wf = await r.getWorkflow(id);
      return wf && redactWorkflow(wf);
    },
    getStep: async (id: string, n: number) => {
      const s = await r.getStep(id, n);
      return s && redactStep(s);
    },
    listSteps: async (id: string, opts?: { payloads?: boolean | 'failed' }) => (await r.listSteps(id, opts)).map(redactStep),
    listEvents: async (id: string) => (await r.listEvents(id)).map(redactEvent),
    listMessages: async (id: string) => (await r.listMessages(id)).map(redactMessage),
  };
  return new Proxy(r, {
    get(target, prop, receiver) {
      if (typeof prop === 'string' && prop in over) return over[prop as keyof ReaderLike];
      const v: unknown = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? (v as (...x: unknown[]) => unknown).bind(target) : v;
    },
  });
}
