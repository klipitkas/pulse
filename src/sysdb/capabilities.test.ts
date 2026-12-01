import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assertSupported, buildCapabilities } from './capabilities.js';
import { UnsupportedSchemaError } from './types.js';

// information_schema.columns ("table.column") captured from real schemas created by the SDKs:
// v108 = @dbos-inc/dbos-sdk 4.27 and dbos 2.31.1 (identical), v136 = 5.7 and 3.7.0 (identical).
const columns = (v: number) =>
  readFileSync(new URL(`./fixtures/columns-v${v}.txt`, import.meta.url), 'utf8')
    .split('\n')
    .filter(Boolean);

describe('buildCapabilities on real schemas', () => {
  it('v108 (TS 4.27 / Py 2.31.1): legacy payload columns only', () => {
    const c = buildCapabilities(columns(108), 108);
    expect(c).toMatchObject({
      schemaVersion: 108,
      supported: true,
      hasPayloadTables: false,
      hasLegacyPayloadColumns: true,
      hasCompletedAt: true,
      hasStartedAt: true,
      hasStepTimings: true,
      hasApplicationName: true,
      hasQueuesTable: true,
      hasEventsHistory: true,
      hasStreams: true,
      hasSerializationColumn: true,
      hasParentWorkflowId: true,
      hasForkedFrom: true,
      isSharded: false,
    });
    expect(c.columns.has('notifications.consumed_by_function_id')).toBe(false);
    expect(c.columns.has('workflow_status.suspend_key')).toBe(false);
  });

  it('v136 (TS 5.7 / Py 3.7.0): payload tables plus the legacy columns', () => {
    const c = buildCapabilities(columns(136), 136);
    expect(c).toMatchObject({ supported: true, hasPayloadTables: true, hasLegacyPayloadColumns: true, isSharded: false });
    expect(c.columns.has('notifications.consumed_by_function_id')).toBe(true);
    expect(c.columns.has('workflow_status.suspend_key')).toBe(true);
  });
});

describe('buildCapabilities edge cases', () => {
  it('pre-100 and missing versions are unsupported', () => {
    expect(buildCapabilities(columns(108), 99).supported).toBe(false);
    expect(buildCapabilities(columns(108), null).supported).toBe(false);
    expect(buildCapabilities(columns(108), 100).supported).toBe(true);
  });

  it('detects sharding by workflow_status.shard_key', () => {
    expect(buildCapabilities([...columns(136), 'workflow_status.shard_key'], 136).isSharded).toBe(true);
  });

  it('a partial payload table does not count', () => {
    const cols = columns(136).filter((c) => c !== 'workflow_output.error');
    expect(buildCapabilities(cols, 136).hasPayloadTables).toBe(false);
  });
});

describe('assertSupported', () => {
  it('accepts supported schemas', () => {
    expect(() => assertSupported(buildCapabilities(columns(108), 108), 'dbos')).not.toThrow();
  });

  it('explains an empty or invisible schema', () => {
    expect(() => assertSupported(buildCapabilities([], null), 'dbos_x')).toThrow(/No DBOS system tables are visible in schema "dbos_x"/);
  });

  it('names the needed version for old schemas', () => {
    const err = (() => {
      try {
        assertSupported(buildCapabilities(columns(108), 27), 'dbos');
      } catch (e) {
        return e;
      }
    })();
    expect(err).toBeInstanceOf(UnsupportedSchemaError);
    expect((err as Error).message).toMatch(/migration version 27; Pulse needs version 100 or later/);
    expect((err as Error).message).toMatch(/4\.26.*2\.30\.0/);
  });

  it('refuses sharded schemas', () => {
    expect(() => assertSupported(buildCapabilities([...columns(136), 'workflow_status.shard_key'], 136), 'dbos')).toThrow(/sharded/);
  });
});
