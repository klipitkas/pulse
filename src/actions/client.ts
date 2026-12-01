// The only place Pulse touches @dbos-inc/dbos-sdk. Actions go through DBOSClient, never through hand-written SQL.
// The SDK is imported lazily, so Pulse does not load it unless an action actually runs.

import type { DLogger } from '@dbos-inc/dbos-sdk';
import { z } from 'zod';
import type { AppConfig } from '../config.js';
import { redact } from '../audit/index.js';

/** The subset of DBOSClient Pulse calls (DBOSClient satisfies it structurally; tests pass a fake). */
export interface WorkflowActionsClient {
  cancelWorkflow(workflowID: string, options?: { cancelChildren?: boolean }): Promise<void>;
  resumeWorkflow(workflowID: string): Promise<unknown>;
  forkWorkflow(workflowID: string, startStep: number, options?: { applicationVersion?: string }): Promise<string>;
  destroy(): Promise<void>;
}

export type ClientFactory = (app: ActionsAppConfig, opts: { queryTimeoutMs: number }) => Promise<WorkflowActionsClient>;

/**
 * Per-app fields this module reads beyond src/config.ts's appSchema. config.ts must pass them through
 * (its z.object strips unknown keys), resolving "env:VAR" like the other URLs.
 */
export const actionsAppConfigSchema = z.object({
  /** Where pulse.audit_log lives; defaults to the actions connection (actionsDatabaseUrl ?? databaseUrl). */
  auditDatabaseUrl: z.string().min(1).optional(),
});
export type ActionsAppConfig = AppConfig & z.infer<typeof actionsAppConfigSchema>;

export const actionsUrlFor = (app: AppConfig): string => app.actionsDatabaseUrl ?? app.databaseUrl;
export const auditUrlFor = (app: ActionsAppConfig): string => app.auditDatabaseUrl ?? actionsUrlFor(app);

/** DBOS logs go to stderr, warnings and errors only, with credentials stripped. */
function pulseLogger(appId: string): DLogger {
  const fmt = (v: unknown) => redact(v instanceof Error ? v.message : typeof v === 'string' ? v : JSON.stringify(v));
  return {
    info: () => {},
    debug: () => {},
    warn: (v) => console.warn(`[pulse actions ${appId}] ${fmt(v)}`),
    error: (v) => console.error(`[pulse actions ${appId}] ${fmt(v)}`),
  };
}

export const createDbosClient: ClientFactory = async (app, opts) => {
  const { DBOSClient } = await import('@dbos-inc/dbos-sdk');
  return DBOSClient.create({
    systemDatabaseUrl: actionsUrlFor(app),
    systemDatabaseSchemaName: app.schema,
    applicationName: app.applicationName,
    observabilityQueryTimeoutMs: opts.queryTimeoutMs,
    systemDatabasePoolSize: 2,
    logger: pulseLogger(app.id),
  });
};
