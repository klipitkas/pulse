// The detail page's light live read (SysDbReader.workflowVersion) on every
// demo schema: it moves when the output changes, when a step is added and when the status changes,
// only the parts that changed move, and it agrees with the same version computed from full reads.
import postgres from 'postgres';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createSysDbReader } from '../../src/sysdb/adapter.js';
import type { SysDbReader } from '../../src/sysdb/types.js';
import { workflowVersionOf } from '../../src/sysdb/version.js';
import { detailFingerprint } from '../../src/web/detail-data.js';
import { adminUrl, DEMO_APPS, isNewSchema, PG_HOST, PG_PORT, readOnlyUrl, unreachableReason } from './env.js';

const skipReason = await unreachableReason(readOnlyUrl(DEMO_APPS[0]!.database));
if (skipReason) process.stderr.write(`\n[version.test] SKIPPED: Postgres for the demo apps is not reachable at ${PG_HOST}:${PG_PORT} (${skipReason}).\n`);

/** main.inputs.output.events.messages */
const parts = (fp: string) => {
  const [main, inputs, output, events, messages] = fp.split('.');
  return { main, inputs, output, events, messages };
};

describe.skipIf(!!skipReason).each(DEMO_APPS)('workflow version on $id (DBOS $language $dbosVersion)', (app) => {
  let reader: SysDbReader;
  let admin: postgres.Sql;
  const id = `pulse-version-test-${app.id}-${Date.now()}`;
  const fpOf = async () => {
    const v = await reader.workflowVersion(id);
    expect(v).not.toBeNull();
    return detailFingerprint(v!, [], []);
  };

  beforeAll(async () => {
    reader = createSysDbReader({ id: app.id, name: app.id, databaseUrl: readOnlyUrl(app.database), schema: 'dbos' }, { queryTimeoutMs: 10_000, overviewCacheMs: 0 });
    admin = postgres(adminUrl(app.database), { max: 1, onnotice: false });
    const now = Date.now();
    // A synthetic workflow the demo app never touches: no queue, an executor that doesn't exist.
    await admin`
      INSERT INTO dbos.workflow_status (workflow_uuid, status, name, executor_id, created_at, updated_at, recovery_attempts, serialization)
      VALUES (${id}, 'PENDING', 'pulseVersionTest', 'pulse-test-nobody', ${now}, ${now}, 0, 'portable_json')`;
    if (isNewSchema(app)) await admin`INSERT INTO dbos.workflow_input (workflow_uuid, inputs) VALUES (${id}, '[1]')`;
    else await admin`UPDATE dbos.workflow_status SET inputs = '[1]' WHERE workflow_uuid = ${id}`;
  });

  afterAll(async () => {
    if (admin) {
      await admin`DELETE FROM dbos.operation_outputs WHERE workflow_uuid = ${id}`;
      if (isNewSchema(app)) {
        await admin`DELETE FROM dbos.workflow_output WHERE workflow_uuid = ${id}`;
        await admin`DELETE FROM dbos.workflow_input WHERE workflow_uuid = ${id}`;
      }
      await admin`DELETE FROM dbos.workflow_status WHERE workflow_uuid = ${id}`;
      await admin.end({ timeout: 2 });
    }
    await reader?.close();
  });

  it('is null for a workflow that does not exist', async () => {
    expect(await reader.workflowVersion('pulse-no-such-workflow')).toBeNull();
  });

  it('reads md5s, not payloads, from the right columns for this schema', async () => {
    const v = (await reader.workflowVersion(id))!;
    expect(v.status).toBe('PENDING');
    expect(v.inputs).toMatch(/^[0-9a-f]{32}$/);
    expect(v.output).toBeNull();
    expect(v.steps).toEqual([]);
  });

  it('moves when the output changes (only the output part), when a step is added and when the status changes', async () => {
    const f0 = await fpOf();
    expect(await fpOf()).toBe(f0); // stable while nothing changes

    if (isNewSchema(app)) await admin`INSERT INTO dbos.workflow_output (workflow_uuid, output) VALUES (${id}, '{"n":1}')`;
    else await admin`UPDATE dbos.workflow_status SET output = '{"n":1}' WHERE workflow_uuid = ${id}`;
    const f1 = await fpOf();
    expect(parts(f1).output).not.toBe(parts(f0).output);
    expect({ ...parts(f1), output: '' }).toEqual({ ...parts(f0), output: '' });

    // Same length, different content: a length-based fingerprint would miss this.
    if (isNewSchema(app)) await admin`UPDATE dbos.workflow_output SET output = '{"n":2}' WHERE workflow_uuid = ${id}`;
    else await admin`UPDATE dbos.workflow_status SET output = '{"n":2}' WHERE workflow_uuid = ${id}`;
    const f2 = await fpOf();
    expect(parts(f2).output).not.toBe(parts(f1).output);

    await admin`
      INSERT INTO dbos.operation_outputs (workflow_uuid, function_id, function_name, output, started_at_epoch_ms, completed_at_epoch_ms)
      VALUES (${id}, 0, 'stepOne', '"ok"', ${Date.now() - 5}, ${Date.now()})`;
    const f3 = await fpOf();
    expect(parts(f3).main).not.toBe(parts(f2).main);
    expect(parts(f3).output).toBe(parts(f2).output);
    expect((await reader.workflowVersion(id))!.steps).toHaveLength(1);

    await admin`UPDATE dbos.workflow_status SET status = 'SUCCESS', completed_at = ${Date.now()}, updated_at = ${Date.now()} WHERE workflow_uuid = ${id}`;
    const f4 = await fpOf();
    expect(parts(f4).main).not.toBe(parts(f3).main);
    // The output card's empty text depends on whether the workflow is still running.
    expect(parts(f4).output).not.toBe(parts(f3).output);
    expect(parts(f4).inputs).toBe(parts(f3).inputs);
  });

  it('agrees with the version computed from the full reads', async () => {
    // Finished workflows (they don't change under the test), with steps, children, events and messages where the app has them.
    const ids = await admin<{ workflow_uuid: string }[]>`
      (SELECT workflow_uuid FROM dbos.workflow_status WHERE status IN ('SUCCESS', 'ERROR') AND created_at < ${Date.now() - 60_000} ORDER BY created_at DESC LIMIT 8)
      UNION (SELECT e.workflow_uuid FROM dbos.workflow_events e JOIN dbos.workflow_status s USING (workflow_uuid) WHERE s.status = 'SUCCESS' LIMIT 3)
      UNION (SELECT n.destination_uuid FROM dbos.notifications n JOIN dbos.workflow_status s ON s.workflow_uuid = n.destination_uuid WHERE s.status = 'SUCCESS' LIMIT 3)
      UNION (SELECT parent_workflow_id FROM dbos.workflow_status WHERE parent_workflow_id IS NOT NULL AND status = 'SUCCESS' LIMIT 3)
      UNION (SELECT ${id})`;
    expect(ids.length).toBeGreaterThan(3);
    for (const { workflow_uuid: wid } of ids) {
      const [wf, steps, children, events, messages, v] = await Promise.all([
        reader.getWorkflow(wid),
        reader.listSteps(wid),
        reader.listChildren(wid),
        reader.listEvents(wid),
        reader.listMessages(wid),
        reader.workflowVersion(wid),
      ]);
      if (!wf) continue; // removed by retention meanwhile
      expect(v, wid).toEqual(workflowVersionOf(wf, steps, children, events, messages));
    }
  });
});
