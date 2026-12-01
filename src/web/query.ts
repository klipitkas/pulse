import { z } from 'zod';
import type { WorkflowFilter } from '../sysdb/types.js';

/** Time range presets; "custom" uses from/to. */
export const RANGES = ['1m', '5m', '15m', '1h', '24h', '7d', 'all', 'custom'] as const;
export type Range = (typeof RANGES)[number];
export const DEFAULT_RANGE: Range = '24h';
const RANGE_MS: Record<Exclude<Range, 'all' | 'custom'>, number> = {
  '1m': 60_000,
  '5m': 5 * 60_000,
  '15m': 15 * 60_000,
  '1h': 3_600_000,
  '24h': 86_400_000,
  '7d': 7 * 86_400_000,
};
/** `<input type="datetime-local">` value in UTC (minute precision): the list's custom-range format. */
export const toDatetimeLocal = (ms: number): string => new Date(ms).toISOString().slice(0, 16);

export const RANGE_LABEL: Record<Range, string> = {
  '1m': 'Last minute',
  '5m': 'Last 5 minutes',
  '15m': 'Last 15 minutes',
  '1h': 'Last hour',
  '24h': 'Last 24 hours',
  '7d': 'Last 7 days',
  all: 'All time',
  custom: 'Custom range',
};

const text = z.string().trim().max(200);
const list = z.array(text).max(50).transform((xs) => [...new Set(xs.filter(Boolean))]);
/** `<input type="datetime-local">` value; interpreted as UTC (the UI labels it so). */
const localDateTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/, 'Expected YYYY-MM-DDTHH:MM')
  .refine((s) => !Number.isNaN(Date.parse(`${s}Z`)), 'Invalid date');

export const listQuerySchema = z.object({
  status: z.array(z.string().regex(/^[A-Z_]{1,64}$/, 'Unknown status')).max(20).transform((xs) => [...new Set(xs)]),
  name: list,
  queue: list,
  version: list,
  executor: list,
  id: text.optional(),
  range: z.enum(RANGES).default(DEFAULT_RANGE),
  from: localDateTime.optional(),
  to: localDateTime.optional(),
  cursor: z.string().max(1000).regex(/^[A-Za-z0-9_\-=+/]*$/).optional(),
});
export type ListQuery = z.infer<typeof listQuerySchema>;

const MULTI = ['status', 'name', 'queue', 'version', 'executor'] as const;
const SINGLE = ['id', 'range', 'from', 'to', 'cursor'] as const;

/** Raw `c.req.queries()` → validated query. Empty single values count as absent. */
export function parseListQuery(raw: Record<string, string[]>) {
  const input: Record<string, unknown> = {};
  for (const k of MULTI) input[k] = raw[k] ?? [];
  for (const k of SINGLE) {
    const v = raw[k]?.[0]?.trim();
    if (v) input[k] = v;
  }
  return listQuerySchema.safeParse(input);
}

export function toFilter(q: ListQuery, now: number): WorkflowFilter {
  const f: WorkflowFilter = {};
  if (q.status.length) f.status = q.status;
  if (q.name.length) f.name = q.name;
  if (q.queue.length) f.queue = q.queue;
  if (q.version.length) f.appVersion = q.version;
  if (q.executor.length) f.executor = q.executor;
  if (q.id) f.idPrefix = q.id;
  if (q.range === 'custom') {
    if (q.from) f.createdFrom = Date.parse(`${q.from}Z`);
    if (q.to) f.createdTo = Date.parse(`${q.to}Z`);
  } else if (q.range !== 'all') {
    f.createdFrom = now - RANGE_MS[q.range];
  }
  return f;
}

/** Query string for a list URL, omitting defaults so shared links stay short. */
export function listSearch(q: ListQuery, overrides: Partial<ListQuery> = {}): string {
  const m = { ...q, ...overrides };
  const p = new URLSearchParams();
  if (m.range !== DEFAULT_RANGE) p.set('range', m.range);
  if (m.range === 'custom') {
    if (m.from) p.set('from', m.from);
    if (m.to) p.set('to', m.to);
  }
  for (const s of m.status) p.append('status', s);
  for (const v of m.name) p.append('name', v);
  for (const v of m.queue) p.append('queue', v);
  for (const v of m.version) p.append('version', v);
  for (const v of m.executor) p.append('executor', v);
  if (m.id) p.set('id', m.id);
  if (m.cursor) p.set('cursor', m.cursor);
  const s = p.toString();
  return s ? `?${s}` : '';
}

const NO_FILTERS: ListQuery = { status: [], name: [], queue: [], version: [], executor: [], range: DEFAULT_RANGE };

/** The workflow list, optionally filtered: `listUrl(app, { queue: ['emails'], range: 'all' })`. */
export const listUrl = (app: { id: string }, filters: Partial<ListQuery> = {}): string => `/apps/${app.id}/workflows${listSearch(NO_FILTERS, filters)}`;
export const workflowUrl = (app: { id: string }, id: string): string => `/apps/${app.id}/workflows/${encodeURIComponent(id)}`;
export const actionUrl = (app: { id: string }, id: string, kind: string): string => `${workflowUrl(app, id)}/actions/${kind}`;

/** Which stored value of a workflow a payload route serves (see the payload route in app.tsx). */
export type PayloadRef =
  | { of: 'inputs' | 'output' | 'error' }
  | { of: 'step'; n: number; part: 'output' | 'error' }
  | { of: 'event'; key: string; h?: number }
  | { of: 'message'; n: number };

/** A stored value's own route: slices, the tree on demand and the full text (large payloads). */
export function payloadUrl(app: { id: string }, id: string, ref: PayloadRef): string {
  const q = Object.entries(ref)
    .filter(([, v]) => v !== undefined)
    .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`)
    .join('&');
  return `${workflowUrl(app, id)}/payload?${q}`;
}

/** A step's payloads, loaded the first time its row opens. */
export const stepBodyUrl = (app: { id: string }, id: string, functionId: number): string => `${workflowUrl(app, id)}/steps/${functionId}`;

export function hasFilters(q: ListQuery): boolean {
  return Boolean(q.status.length || q.name.length || q.queue.length || q.version.length || q.executor.length || q.id || q.range !== DEFAULT_RANGE);
}
