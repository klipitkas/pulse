// Workflow actions (cancel, resume, fork) through DBOSClient, gated and audited.

import type { Config } from '../config.js';
import { createAuditStore, errorMessage, type AuditBegin, type AuditStore } from '../audit/index.js';
import { decodeError, decodeOptionsFor } from '../decode/index.js';
import { isActive, type SysDbReader } from '../sysdb/types.js';
import { auditUrlFor, createDbosClient, type ActionsAppConfig, type ClientFactory, type WorkflowActionsClient } from './client.js';
import { buildPlan, DISABLED_REASON, normalizeParams, type PlanInput } from './plan.js';
import {
  UnknownAppError,
  WorkflowNotFoundError,
  type ActionKind,
  type ActionParams,
  type ActionPlan,
  type ActionResult,
  type AuditEntry,
} from './types.js';

export * from './types.js';
export { checkActionCapability, REQUIRED_COLUMNS, ALL_REQUIRED_COLUMNS, minimumFor } from './columns.js';
export { actionsAppConfigSchema, type ActionsAppConfig, type WorkflowActionsClient, type ClientFactory } from './client.js';
export { DISABLED_REASON } from './plan.js';
export { buttonStates, presentCapabilities, type ActionButtonState, type AppActions } from './availability.js';

export interface ActionService {
  /** What the confirmation dialog shows. `params` are the operator's current choices (defaults when absent). */
  plan(appId: string, kind: ActionKind, workflowId: string, params?: ActionParams): Promise<ActionPlan>;
  /** Re-checks everything, audits, calls DBOSClient. Never trust a plan the browser sent back. */
  execute(appId: string, kind: ActionKind, workflowId: string, params: ActionParams, actor: string): Promise<ActionResult>;
  /** Newest first. [] when actions are disabled or nothing was audited yet. */
  recentAudit(appId: string, opts?: { workflowId?: string; limit?: number }): Promise<AuditEntry[]>;
  close(): Promise<void>;
}

export interface ActionServiceDeps {
  readerFor(appId: string): SysDbReader;
  /** Test seams. Defaults: DBOSClient.create and a postgres.js audit store per audit URL. */
  clientFactory?: ClientFactory;
  auditFactory?: (url: string) => AuditStore;
}

/** How long the fork dialog's version list is reused. */
const APP_VERSIONS_TTL_MS = 60_000;

export function createActionService(config: Config, deps: ActionServiceDeps): ActionService {
  const clientFactory = deps.clientFactory ?? createDbosClient;
  const auditFactory = deps.auditFactory ?? createAuditStore;
  const clients = new Map<string, Promise<WorkflowActionsClient>>();
  /** Keyed by URL so apps sharing a database share a pool. Never logged. */
  const audits = new Map<string, AuditStore>();

  const appFor = (appId: string): ActionsAppConfig => {
    const app = config.apps.find((a) => a.id === appId);
    if (!app) throw new UnknownAppError(`Unknown app: ${appId}`);
    return app as ActionsAppConfig;
  };

  const auditFor = (app: ActionsAppConfig): AuditStore => {
    const url = auditUrlFor(app);
    let store = audits.get(url);
    if (!store) {
      store = auditFactory(url);
      audits.set(url, store);
    }
    return store;
  };

  const clientFor = (app: ActionsAppConfig): Promise<WorkflowActionsClient> => {
    let p = clients.get(app.id);
    if (!p) {
      p = clientFactory(app, { queryTimeoutMs: config.queryTimeoutMs });
      clients.set(app.id, p);
      // A failed create is retried on the next call instead of being cached.
      p.catch(() => clients.delete(app.id));
    }
    return p;
  };

  /** Distinct application versions per app for the fork picker; they change rarely, so reused for a minute. */
  const versions = new Map<string, { at: number; values: Promise<string[] | undefined> }>();
  const appVersionsOf = (appId: string): Promise<string[] | undefined> => {
    const hit = versions.get(appId);
    if (hit && Date.now() - hit.at < APP_VERSIONS_TTL_MS) return hit.values;
    const entry = {
      at: Date.now(),
      values: deps.readerFor(appId).distinctValues('appVersion').catch(() => {
        if (versions.get(appId) === entry) versions.delete(appId);
        return undefined;
      }),
    };
    versions.set(appId, entry);
    return entry.values;
  };

  /** Everything a plan needs, in one parallel round of reads (the workflow row is read once). */
  async function planInput(appId: string, kind: ActionKind, workflowId: string): Promise<PlanInput & { errorSummary?: string }> {
    const reader = deps.readerFor(appId);
    const [workflow, caps, steps, children, appVersions] = await Promise.all([
      reader.getWorkflow(workflowId),
      reader.capabilities(),
      kind === 'cancel' ? Promise.resolve([]) : reader.listSteps(workflowId, { payloads: false }),
      // Direct children only (parent_workflow_id), which is what the SDK's cascade walks.
      kind === 'cancel' ? reader.listChildren(workflowId).then((rows) => rows.filter((r) => r.parentId === workflowId)) : Promise.resolve([]),
      kind === 'fork' ? appVersionsOf(appId) : Promise.resolve(undefined),
    ]);
    if (!workflow) throw new WorkflowNotFoundError(`Workflow ${workflowId} not found in app ${appId}`);
    const activeChildren = children.filter((c) => isActive(c.status)).length;
    const errorSummary = workflow.error.text === null ? undefined : (decodeError(workflow.error, decodeOptionsFor(appFor(appId))).summary ?? undefined);
    return { kind, appId, actionsEnabled: config.actionsEnabled, caps, workflow, steps, children: children.length, activeChildren, appVersions, errorSummary };
  }

  const planFrom = (input: PlanInput & { errorSummary?: string }, params: ActionParams): ActionPlan => {
    const plan = buildPlan(input, params);
    return input.errorSummary === undefined ? plan : { ...plan, errorSummary: input.errorSummary };
  };

  return {
    async plan(appId, kind, workflowId, params = {}) {
      appFor(appId);
      const input = await planInput(appId, kind, workflowId);
      // Malformed dialog input falls back to the defaults; execute() is where it is refused.
      const norm = normalizeParams(kind, params);
      return planFrom(input, 'params' in norm ? norm.params : {});
    },

    async execute(appId, kind, workflowId, rawParams, actor) {
      const app = appFor(appId);
      if (!config.actionsEnabled) return { ok: false, error: DISABLED_REASON };

      const audit = auditFor(app);
      try {
        await audit.migrate();
      } catch (e) {
        // No audit trail, no action.
        return { ok: false, error: `Action not run: ${errorMessage(e)}` };
      }

      const started = Date.now();
      const norm = normalizeParams(kind, rawParams ?? {}, { requireStartStep: true });
      const entry: AuditBegin = {
        actor,
        appId,
        action: kind,
        workflowId,
        params: 'params' in norm ? { ...norm.params } : { invalid: true },
      };
      const refuse = async (error: string): Promise<ActionResult> => {
        const auditId = await audit.record(entry, { status: 'error', error: `refused: ${error}`, durationMs: Date.now() - started });
        return { ok: false, auditId, error };
      };
      if ('error' in norm) return refuse(norm.error);

      let plan: ActionPlan;
      try {
        plan = buildPlan(await planInput(appId, kind, workflowId), norm.params);
      } catch (e) {
        return refuse(errorMessage(e));
      }
      entry.params = { ...norm.params, statusBefore: plan.currentStatus, clientCall: plan.clientCall };
      if (!plan.allowed) return refuse(plan.reason ?? 'not allowed');

      const auditId = await audit.begin(entry);
      const t0 = Date.now();
      try {
        const client = await clientFor(app);
        let newWorkflowId: string | undefined;
        if (kind === 'cancel') await client.cancelWorkflow(workflowId, { cancelChildren: norm.params.cancelChildren === true });
        else if (kind === 'resume') await client.resumeWorkflow(workflowId);
        else {
          const opts = norm.params.applicationVersion !== undefined ? { applicationVersion: norm.params.applicationVersion } : undefined;
          newWorkflowId = await client.forkWorkflow(workflowId, norm.params.startStep!, opts);
        }
        await finishQuietly(audit, auditId, { status: 'ok', newWorkflowId, durationMs: Date.now() - t0 });
        return { ok: true, auditId, newWorkflowId };
      } catch (e) {
        const error = errorMessage(e);
        await finishQuietly(audit, auditId, { status: 'error', error, durationMs: Date.now() - t0 });
        return { ok: false, auditId, error };
      }
    },

    async recentAudit(appId, opts) {
      const app = appFor(appId);
      if (!config.actionsEnabled) return [];
      return auditFor(app).list(appId, opts);
    },

    async close() {
      const cs = [...clients.values()];
      clients.clear();
      await Promise.allSettled(cs.map(async (p) => (await p).destroy()));
      const as = [...audits.values()];
      audits.clear();
      await Promise.allSettled(as.map((a) => a.close()));
    },
  };
}

/** The action already happened; a failed update leaves the row `pending`, which is the crash trace by design. */
async function finishQuietly(audit: AuditStore, id: string, r: Parameters<AuditStore['finish']>[1]): Promise<void> {
  try {
    await audit.finish(id, r);
  } catch (e) {
    console.warn(`[pulse actions] could not complete audit row ${id}: ${errorMessage(e)}`);
  }
}
