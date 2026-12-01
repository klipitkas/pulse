// Test/dev seams for the real ActionService (src/actions): a DBOSClient stand-in that applies
// actions to a FakeReader, and an in-memory audit store. The service's own gating, planning and
// auditing logic is used unchanged.
import { randomUUID } from 'node:crypto';
import type { AuditBegin, AuditStore } from '../audit/index.js';
import type { AuditEntry, ClientFactory } from '../actions/index.js';
import type { FakeReader } from './fake-reader.js';

export function fakeClientFactory(readerFor: (appId: string) => FakeReader): ClientFactory {
  return async (app) => {
    const r = readerFor(app.id);
    return {
      async cancelWorkflow(id, opts) {
        r.applyAction('cancel', id, { cancelChildren: opts?.cancelChildren });
      },
      async resumeWorkflow(id) {
        r.applyAction('resume', id, {});
      },
      async forkWorkflow(id, startStep, opts) {
        return r.applyAction('fork', id, { startStep, applicationVersion: opts?.applicationVersion }) as string;
      },
      async destroy() {},
    };
  };
}

export function memoryAuditStore(): AuditStore {
  const rows: AuditEntry[] = [];
  const add = (e: AuditBegin, status: AuditEntry['status']) => {
    const row: AuditEntry = { id: randomUUID(), at: Date.now(), actor: e.actor, appId: e.appId, action: e.action, workflowId: e.workflowId, params: e.params, status };
    rows.unshift(row);
    return row;
  };
  return {
    async migrate() {},
    async begin(e) {
      return add(e, 'pending').id;
    },
    async finish(id, r) {
      const row = rows.find((x) => x.id === id);
      if (row) Object.assign(row, { status: r.status, error: r.error, newWorkflowId: r.newWorkflowId, durationMs: r.durationMs });
    },
    async record(e, r) {
      const row = add(e, r.status);
      Object.assign(row, { error: r.error, durationMs: r.durationMs });
      return row.id;
    },
    async list(appId, opts) {
      return rows.filter((x) => x.appId === appId && (!opts?.workflowId || x.workflowId === opts.workflowId || x.newWorkflowId === opts.workflowId)).slice(0, opts?.limit ?? 50);
    },
    async close() {},
  };
}
