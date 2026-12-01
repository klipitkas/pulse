// Pulse demo app (TypeScript). Runs unchanged on @dbos-inc/dbos-sdk 4.27.x and 5.7.x.
// Run with Node 24 type stripping: `node app.ts`. No decorators, only registerWorkflow/runStep.
import { DBOS } from '@dbos-inc/dbos-sdk';
import { int, paragraphs, pick, rng, sentence, TASKS, toolCall } from './fake.ts';

const APP_NAME = process.env.APP_NAME ?? 'demo-ts';
const DB_URL = process.env.DBOS_SYSTEM_DATABASE_URL ?? 'postgres://dbos_app:dbos_app@localhost:5433/demo_ts5';
const RETENTION_MS = Number(process.env.RETENTION_HOURS ?? 6) * 3_600_000;
const QUEUE = 'reports';
const QUEUE_BACKLOG_MAX = 8;

const pause = (ms: number) => new Promise<void>((res) => setTimeout(res, ms));
const seed = () => Math.floor(Math.random() * 2 ** 31);

class PaymentError extends Error {
  code: string;
  constructor(message: string, code: string) {
    super(message);
    this.name = 'PaymentError';
    this.code = code;
  }
}

// ---------- workflows ----------

const checkout = DBOS.registerWorkflow(
  async function checkout(order: { orderId: string; items: number; amountCents: number }) {
    const reserved = await DBOS.runStep(async () => {
      await pause(int(rng(order.items), 50, 300));
      return { reserved: order.items, warehouse: 'ath-1' };
    }, { name: 'reserveInventory' });
    const charge = await DBOS.runStep(async () => ({ chargeId: `ch_${order.orderId}`, amountCents: order.amountCents, currency: 'EUR' }), { name: 'chargeCard' });
    await DBOS.setEvent('status', { phase: 'charged', at: new Date().toISOString() });
    await DBOS.runStep(async () => `Receipt sent for ${order.orderId}`, { name: 'sendReceipt' });
    return { ...reserved, ...charge, ok: true, placedAt: new Date() };
  },
  { name: 'checkout' },
);

const failingPayment = DBOS.registerWorkflow(
  async function failingPayment(order: { orderId: string; amountCents: number }) {
    await DBOS.runStep(async () => ({ valid: true }), { name: 'validateOrder' });
    await DBOS.runStep(async () => {
      throw new PaymentError(`Card declined for ${order.orderId}: insufficient funds`, 'card_declined_51');
    }, { name: 'chargeCard' });
    return 'unreachable';
  },
  { name: 'failingPayment' },
);

const flakySync = DBOS.registerWorkflow(
  async function flakySync(input: { seed: number; failRate: number }) {
    const got = await DBOS.runStep(
      async () => {
        if (Math.random() < input.failRate) throw new Error('Upstream 503: vendor API temporarily unavailable');
        return { synced: int(rng(input.seed), 10, 500), source: 'vendor-api' };
      },
      { name: 'syncVendor', retriesAllowed: true, maxAttempts: 4, intervalSeconds: 0.5, backoffRate: 1.5 },
    );
    await DBOS.runStep(async () => ({ written: got.synced }), { name: 'writeBatch' });
    return got;
  },
  { name: 'flakySync' },
);

const buildReport = DBOS.registerWorkflow(
  async function buildReport(input: { reportId: string; seed: number }) {
    const r = rng(input.seed);
    const rows = await DBOS.runStep(async () => {
      await pause(int(r, 3000, 7000));
      return int(r, 100, 5000);
    }, { name: 'aggregate' });
    const body = await DBOS.runStep(async () => paragraphs(r, 1, 2), { name: 'render' });
    return { reportId: input.reportId, rows, body };
  },
  { name: 'buildReport' },
);

const childTask = DBOS.registerWorkflow(
  async function childTask(input: { parent: string; index: number; seed: number }) {
    const r = rng(input.seed);
    const v = await DBOS.runStep(async () => {
      await pause(int(r, 100, 800));
      return { index: input.index, value: int(r, 1, 100) };
    }, { name: 'processShard' });
    if (r() < 0.15) {
      await DBOS.runStep(async () => {
        throw new Error(`Shard ${input.index} of ${input.parent} is corrupt`);
      }, { name: 'verifyShard' });
    }
    return v;
  },
  { name: 'childTask' },
);

const fanOut = DBOS.registerWorkflow(
  async function fanOut(input: { batchId: string; shards: number; seed: number }) {
    const handles = [];
    for (let i = 0; i < input.shards; i++) {
      handles.push(await DBOS.startWorkflow(childTask)({ parent: input.batchId, index: i, seed: input.seed + i }));
    }
    const results: unknown[] = [];
    let failed = 0;
    for (const h of handles) {
      try {
        results.push(await h.getResult());
      } catch {
        failed++;
      }
    }
    await DBOS.setEvent('summary', { done: results.length, failed });
    return { batchId: input.batchId, results, failed };
  },
  { name: 'fanOut' },
);

const agentRun = DBOS.registerWorkflow(
  async function agentRun(input: { task: string; seed: number; steps: number }) {
    const r = rng(input.seed);
    const transcript: string[] = [];
    for (let i = 0; i < input.steps; i++) {
      if (i % 3 === 1) {
        const call = await DBOS.runStep(async () => {
          await pause(int(r, 50, 300));
          return toolCall(r, i);
        }, { name: `tool.${pick(r, ['search_docs', 'query_metrics', 'read_logs', 'sql_query'])}` });
        transcript.push(`tool ${call.tool}: ${call.result.rows instanceof Array ? call.result.rows.length : 0} rows`);
      } else {
        const text = await DBOS.runStep(async () => {
          await pause(int(r, 80, 400));
          return `## Step ${i + 1}: ${i === 0 ? 'Plan' : 'Reasoning'}\n\n${paragraphs(r)}`;
        }, { name: i === 0 ? 'llm.plan' : 'llm.reason' });
        transcript.push(text.slice(0, 60));
      }
      if (i % 5 === 4) await DBOS.setEvent('progress', { step: i + 1, of: input.steps });
    }
    if (r() < 0.1) {
      await DBOS.runStep(async () => {
        throw new Error('Context window exceeded: 131072 tokens');
      }, { name: 'llm.final' });
    }
    const answer = await DBOS.runStep(async () => ({
      role: 'assistant',
      content: `# Answer\n\n${paragraphs(r, 3, 5)}`,
      usage: { promptTokens: int(r, 2000, 60000), completionTokens: int(r, 200, 4000) },
      citations: transcript.slice(0, 5),
    }), { name: 'llm.final' });
    return answer;
  },
  { name: 'agentRun' },
);

const approval = DBOS.registerWorkflow(
  async function approval(input: { requestId: string; amountCents: number }) {
    await DBOS.runStep(async () => ({ notified: ['finance@example.com'], requestId: input.requestId }), { name: 'requestApproval' });
    const decision = await DBOS.recv<{ approved: boolean; by: string }>('approval', 90);
    await DBOS.setEvent('decision', decision ?? { approved: false, by: 'timeout' });
    return await DBOS.runStep(async () => (decision ? `${decision.approved ? 'approved' : 'rejected'} by ${decision.by}` : 'expired'), { name: 'finalize' });
  },
  { name: 'approval' },
);

const reminder = DBOS.registerWorkflow(
  async function reminder(input: { userId: string; delayMs: number }) {
    await DBOS.runStep(async () => ({ scheduled: true, userId: input.userId }), { name: 'schedule' });
    await DBOS.sleep(input.delayMs);
    return await DBOS.runStep(async () => `Reminder sent to ${input.userId}: ${sentence(rng(input.delayMs))}`, { name: 'sendReminder' });
  },
  { name: 'reminder' },
);

// ---------- driver loop (outside workflows) ----------

let n = 0;
const id = (kind: string) => `${kind}-${Date.now().toString(36)}-${(n++).toString(36)}`;
const swallow = (p: Promise<unknown>) => p.catch(() => undefined);

async function tick(): Promise<void> {
  const roll = Math.random();
  if (roll < 0.3) await DBOS.startWorkflow(checkout, { workflowID: id('order') })({ orderId: id('o'), items: int(Math.random, 1, 5), amountCents: int(Math.random, 500, 25000) });
  if (roll > 0.15 && roll < 0.3) await DBOS.startWorkflow(failingPayment, { workflowID: id('pay') })({ orderId: id('o'), amountCents: 9999 });
  if (Math.random() < 0.3) await DBOS.startWorkflow(flakySync, { workflowID: id('sync') })({ seed: seed(), failRate: 0.55 });
  if (Math.random() < 0.25) await DBOS.startWorkflow(fanOut, { workflowID: id('batch') })({ batchId: id('b'), shards: int(Math.random, 2, 5), seed: seed() });
  if (Math.random() < 0.15) {
    await DBOS.startWorkflow(agentRun, { workflowID: id('agent') })({ task: pick(Math.random, TASKS), seed: seed(), steps: int(Math.random, 15, 40) });
  }
  if (Math.random() < 0.2) {
    const reqId = id('approval');
    await DBOS.startWorkflow(approval, { workflowID: reqId })({ requestId: reqId, amountCents: int(Math.random, 1000, 900000) });
    if (Math.random() < 0.65) {
      setTimeout(() => void swallow(DBOS.send(reqId, { approved: Math.random() < 0.8, by: 'alice' }, 'approval')), int(Math.random, 5000, 30000));
    }
  }
  if (Math.random() < 0.15) await DBOS.startWorkflow(reminder, { workflowID: id('remind') })({ userId: `u${int(Math.random, 1, 50)}`, delayMs: int(Math.random, 10000, 40000) });

  const backlog = await DBOS.listWorkflows({ queueName: QUEUE, status: 'ENQUEUED', limit: QUEUE_BACKLOG_MAX });
  if (backlog.length < QUEUE_BACKLOG_MAX && Math.random() < 0.6) {
    for (let i = int(Math.random, 1, 3); i > 0; i--) {
      const rid = id('report');
      await DBOS.startWorkflow(buildReport, { workflowID: rid, queueName: QUEUE })({ reportId: rid, seed: seed() });
    }
  }
  if (Math.random() < 0.05) {
    const rid = id('report');
    await DBOS.startWorkflow(buildReport, { workflowID: rid, queueName: QUEUE, enqueueOptions: { delaySeconds: int(Math.random, 30, 120) } })({ reportId: rid, seed: seed() });
  }
}

let lastGc = 0;
async function retention(): Promise<void> {
  if (Date.now() - lastGc < 60_000) return;
  lastGc = Date.now();
  const old = await DBOS.listWorkflows({
    endTime: new Date(Date.now() - RETENTION_MS).toISOString(),
    status: ['SUCCESS', 'ERROR', 'CANCELLED', 'MAX_RECOVERY_ATTEMPTS_EXCEEDED'],
    limit: 500,
    loadInput: false,
    loadOutput: false,
  });
  if (old.length) {
    await DBOS.deleteWorkflows(old.map((w) => w.workflowID), true);
    console.log(`[${APP_NAME}] retention: deleted ${old.length} workflows`);
  }
}

async function main(): Promise<void> {
  DBOS.setConfig({ name: APP_NAME, systemDatabaseUrl: DB_URL, logLevel: process.env.LOG_LEVEL ?? 'warn' });
  await DBOS.launch();
  await DBOS.registerQueue(QUEUE, { globalConcurrency: 1, onConflict: 'always_update' });
  console.log(`[${APP_NAME}] launched`);

  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await DBOS.shutdown();
    process.exit(0);
  };
  process.on('SIGTERM', () => void stop());
  process.on('SIGINT', () => void stop());

  while (!stopping) {
    try {
      await tick();
      await retention();
    } catch (e) {
      console.error(`[${APP_NAME}] tick failed:`, e);
    }
    await pause(2000 + Math.random() * 3000);
  }
}

await main();
