// Checks the SQL-building decisions by rendering queries to text. Nothing connects:
// postgres.js builds `.text` / `.parameters` without a server.
import { readFileSync } from 'node:fs';
import postgres from 'postgres';
import { afterAll, describe, expect, it } from 'vitest';
import { buildCapabilities } from './capabilities.js';
import { ACTIVE_STATUSES } from './types.js';
import {
  changeCountersQuery,
  changeFallbackQuery,
  distinctValuesQuery,
  getWorkflowQuery,
  listChildrenQuery,
  listEventHistoryQuery,
  listMessagesQuery,
  listStepsQuery,
  listWorkflowsQuery,
  overviewDurationsQuery,
  overviewOverallQuery,
  queueCountsQuery,
  runningNowQuery,
  queueLimitsQuery,
  statusCountsQuery,
  type QueryCtx,
} from './queries.js';

const sql = postgres({ host: '127.0.0.1', port: 1 });
afterAll(() => sql.end());

const columns = (v: number) =>
  readFileSync(new URL(`./fixtures/columns-v${v}.txt`, import.meta.url), 'utf8')
    .split('\n')
    .filter(Boolean);

const ctx = (cols: string[], extra: Partial<QueryCtx> = {}): QueryCtx => ({
  sql,
  schema: 'dbos',
  caps: buildCapabilities(cols, 136),
  ...extra,
});
const v108 = () => ctx(columns(108));
const v136 = () => ctx(columns(136));
const squash = (s: string) => s.replace(/\s+/g, ' ').trim();

describe('schema name', () => {
  it('is quoted as an identifier, never interpolated', () => {
    const q = statusCountsQuery({ ...v136(), schema: 'My$Schema' }, {});
    expect(q.text).toContain('FROM "My$Schema"."workflow_status" ws');
  });

  it('a hostile schema name stays inside the identifier quotes', () => {
    const q = statusCountsQuery({ ...v136(), schema: 'x"; DROP TABLE t; --' }, {});
    expect(q.text).toContain('FROM "x""; DROP TABLE t; --"."workflow_status"');
  });
});

describe('payloads', () => {
  it('v136: COALESCE(new table, legacy column) as the SDK does', () => {
    const t = squash(getWorkflowQuery(v136(), 'id').text);
    expect(t).toContain('COALESCE("wi"."inputs", ws."inputs") AS inputs');
    expect(t).toContain('COALESCE("wo"."output", ws."output") AS output');
    expect(t).toContain('COALESCE("wo"."error", ws."error") AS error');
    expect(t).toContain('LEFT JOIN "dbos"."workflow_input" wi');
    expect(t).toContain('LEFT JOIN "dbos"."workflow_output" wo');
  });

  it('v108: legacy columns only, no joins', () => {
    const t = squash(getWorkflowQuery(v108(), 'id').text);
    expect(t).toContain('ws."inputs" AS inputs');
    expect(t).not.toContain('COALESCE');
    expect(t).not.toContain('workflow_input');
  });

  it('payload tables without legacy columns: new tables only', () => {
    const cols = columns(136).filter((c) => !['workflow_status.inputs', 'workflow_status.output', 'workflow_status.error'].includes(c));
    const t = squash(getWorkflowQuery(ctx(cols), 'id').text);
    expect(t).toContain('"wi"."inputs" AS inputs');
    expect(t).not.toContain('COALESCE');
  });

  it('missing optional columns become NULL', () => {
    const t = squash(getWorkflowQuery(v108(), 'id').text);
    expect(t).toContain('NULL AS suspend_key');
    expect(squash(getWorkflowQuery(v136(), 'id').text)).toContain('"ws"."suspend_key" AS suspend_key');
  });

  it('the list query has no payload columns', () => {
    for (const c of [v108(), v136()]) {
      const t = listWorkflowsQuery(c, {}, undefined, 50).text;
      expect(t).not.toMatch(/inputs|output|error|workflow_input|serialization/);
    }
  });
});

describe('filters', () => {
  it('builds every filter as a bind parameter', () => {
    const q = listWorkflowsQuery(
      v136(),
      {
        status: ['ERROR'],
        name: ['a'],
        queue: ['q'],
        appVersion: ['v1'],
        executor: ['e'],
        idPrefix: '50%_x',
        createdFrom: 10,
        createdTo: 20,
        parentId: 'p',
      },
      { createdAt: 15, id: 'z' },
      50,
    );
    const t = squash(q.text);
    expect(t).toContain('ws."status" = ANY($1::text[])');
    expect(t).toContain('ws."queue_name" = ANY(');
    expect(t).toContain('ws."application_version" = ANY(');
    expect(t).toContain('ws."executor_id" = ANY(');
    expect(t).toMatch(/ws\.workflow_uuid LIKE \$\d+ ESCAPE '\\'/);
    expect(t).toContain('(ws.created_at, ws.workflow_uuid) < (');
    expect(t).toContain('ORDER BY ws.created_at DESC, ws.workflow_uuid DESC');
    expect(q.parameters).toContain('50\\%\\_x%');
    expect(q.parameters.at(-1)).toBe(51); // limit + 1 to detect a next page
  });

  it('empty filter arrays are ignored', () => {
    const t = listWorkflowsQuery(v136(), { status: [], name: [] }, undefined, 10).text;
    expect(t).not.toContain('WHERE');
  });

  it('statusCounts drops the status filter and groups by status', () => {
    const t = squash(statusCountsQuery(v136(), { status: ['ERROR'], name: ['a'] }).text);
    expect(t).not.toContain('"status" = ANY');
    expect(t).toContain('"name" = ANY');
    expect(t).toContain('GROUP BY ws.status');
  });

  it('parentId without parent_workflow_id matches nothing', () => {
    const cols = columns(136).filter((c) => c !== 'workflow_status.parent_workflow_id');
    expect(listWorkflowsQuery(ctx(cols), { parentId: 'p' }, undefined, 10).text).toContain('FALSE');
  });
});

describe('application_name scoping', () => {
  it('applies (application_name = $n OR IS NULL) when configured', () => {
    const q = statusCountsQuery(ctx(columns(136), { applicationName: 'shop' }), {});
    expect(squash(q.text)).toMatch(/\("ws"\.application_name = \$1 OR "ws"\.application_name IS NULL\)/);
    expect(q.parameters).toEqual(['shop']);
  });

  it('is omitted when not configured', () => {
    expect(statusCountsQuery(v136(), {}).text).not.toContain('application_name =');
  });

  it('is omitted when the column does not exist', () => {
    const cols = columns(136).filter((c) => c !== 'workflow_status.application_name');
    expect(statusCountsQuery(ctx(cols, { applicationName: 'shop' }), {}).text).not.toContain('application_name =');
  });

  it('scopes the queues table on its own application_name', () => {
    const t = queueLimitsQuery(ctx(columns(136), { applicationName: 'shop' }))!.text;
    expect(t).toContain('"q".application_name = $1');
  });

  it('does not scope ID-keyed reads (as the SDK)', () => {
    expect(getWorkflowQuery(ctx(columns(136), { applicationName: 'shop' }), 'id').text).not.toContain('application_name =');
  });
});

describe('steps and related reads', () => {
  it('orders steps by function_id and selects timings only when present', () => {
    expect(squash(listStepsQuery(v136(), 'id').text)).toContain('oo.started_at_epoch_ms AS started_at_epoch_ms');
    expect(listStepsQuery(v136(), 'id').text).toContain('ORDER BY oo.function_id');
    const cols = columns(136).filter((c) => c !== 'operation_outputs.completed_at_epoch_ms');
    expect(squash(listStepsQuery(ctx(cols), 'id').text)).toContain('NULL AS started_at_epoch_ms');
  });

  it('children = parent_workflow_id UNION step child_workflow_id', () => {
    const t = squash(listChildrenQuery(v136(), 'id').text);
    expect(t).toContain('p.parent_workflow_id = $1');
    expect(t).toContain('UNION');
    expect(t).toContain('oo.child_workflow_id IS NOT NULL');
  });

  it('event history only when the table exists', () => {
    expect(listEventHistoryQuery(v136(), 'id')).toBeDefined();
    const cols = columns(136).filter((c) => !c.startsWith('workflow_events_history.'));
    expect(listEventHistoryQuery(ctx(cols), 'id')).toBeUndefined();
  });

  it('consumed_by_function_id only on v136', () => {
    expect(squash(listMessagesQuery(v108(), 'id').text)).toContain('NULL AS consumed_by_function_id');
    expect(squash(listMessagesQuery(v136(), 'id').text)).toContain('"n"."consumed_by_function_id" AS consumed_by_function_id');
  });
});

describe('overview and distinct values', () => {
  it('durations fall back to updated_at / created_at', () => {
    expect(squash(overviewDurationsQuery(v136(), 0, 1).text)).toContain(
      'GREATEST(COALESCE(ws.completed_at, ws.updated_at) - COALESCE(ws.started_at_epoch_ms, ws.created_at), 0)',
    );
    const cols = columns(136).filter((c) => c !== 'workflow_status.completed_at' && c !== 'workflow_status.started_at_epoch_ms');
    expect(squash(overviewDurationsQuery(ctx(cols), 0, 1).text)).toContain('GREATEST(ws.updated_at - ws.created_at, 0)');
  });

  it('distinct values are bounded and windowed', () => {
    const q = distinctValuesQuery(v136(), 'queue', 1_000_000_000_000)!;
    expect(squash(q.text)).toContain('SELECT ws."queue_name" AS v');
    expect(q.parameters[0]).toBe(1_000_000_000_000 - 7 * 24 * 3_600_000);
    expect(q.parameters.at(-1)).toBe(200);
  });

  it('distinct values for a missing column is undefined', () => {
    const cols = columns(136).filter((c) => c !== 'workflow_status.executor_id');
    expect(distinctValuesQuery(ctx(cols), 'executor', 0)).toBeUndefined();
  });
});

describe('change token', () => {
  it('reads only pg_stat_user_tables for the configured schema', () => {
    const q = changeCountersQuery({ sql, schema: 'My$Schema' });
    expect(q.text).toContain('FROM pg_stat_user_tables');
    expect(q.text).not.toContain('workflow_status"');
    expect(q.parameters[0]).toBe('My$Schema');
    expect(q.parameters[1]).toEqual(['workflow_status', 'operation_outputs', 'workflow_events', 'notifications']);
  });

  it('fallback is app-scoped when configured', () => {
    const scoped = squash(changeFallbackQuery(ctx(columns(136), { applicationName: 'shop' })).text);
    expect(scoped).toContain('max(ws.created_at)');
    expect(scoped.match(/application_name = \$/g)).toHaveLength(2);
    expect(changeFallbackQuery(v136()).text).not.toContain('application_name =');
  });
});

describe('overview extras', () => {
  it('durations count failures per name', () => {
    const q = overviewDurationsQuery(v136(), 0, 1);
    expect(squash(q.text)).toContain('count(*) FILTER (WHERE d.status = ANY(');
    expect(q.parameters).toContainEqual(['ERROR', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED']);
  });

  it('overall percentiles: one statement, grouped by window', () => {
    const q = overviewOverallQuery(ctx(columns(136), { applicationName: 'shop' }), 100, 200, 300);
    const t = squash(q.text);
    expect(t).toContain('(ws.created_at >= $1::bigint) AS cur');
    expect(t).toContain('percentile_cont(ARRAY[0.5, 0.95]) WITHIN GROUP (ORDER BY GREATEST(COALESCE(ws.completed_at, ws.updated_at)');
    expect(t).toContain('GROUP BY 1');
    expect(t).toContain('application_name = $');
    expect(q.parameters.slice(0, 1)).toEqual([200]);
    expect(q.parameters).toContain(100);
    expect(q.parameters).toContain(300);
  });

  it('runningNow counts PENDING, app-scoped', () => {
    expect(squash(runningNowQuery(v136()).text)).toContain("WHERE ws.status = 'PENDING'");
    expect(runningNowQuery(ctx(columns(136), { applicationName: 'shop' })).parameters).toEqual(['shop']);
  });

  it('queue counts include the earliest delay_until for DELAYED rows when the column exists', () => {
    expect(squash(queueCountsQuery(v136()).text)).toContain(
      "min(ws.delay_until_epoch_ms) FILTER (WHERE ws.status = 'DELAYED') AS oldest_delayed_until",
    );
    const cols = columns(136).filter((c) => c !== 'workflow_status.delay_until_epoch_ms');
    expect(squash(queueCountsQuery(ctx(cols)).text)).toContain('NULL AS oldest_delayed_until');
  });
});

describe('active-status literal', () => {
  it('lists exactly ACTIVE_STATUSES as constants, so partial indexes are usable', () => {
    for (const q of [queueCountsQuery(v136()), changeFallbackQuery(v136())]) {
      const literals = [...q.text.matchAll(/ws\.status (?:IN \(([^)]*)\)|= '([A-Z_]+)')/g)]
        .flatMap((m) => (m[1] ?? `'${m[2]}'`).split(',').map((x) => x.trim().replace(/'/g, '')));
      expect(new Set(literals)).toEqual(new Set(ACTIVE_STATUSES));
      expect(q.text).not.toMatch(/status = ANY/);
    }
  });
});
