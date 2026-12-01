// Deterministic-ish fake data: everything derives from a numeric seed, no network.

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
export const int = (r: () => number, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));

const SUBJECTS = ['The ingestion pipeline', 'Our checkout service', 'The nightly reconciliation job', 'The vendor API', 'This customer account', 'The billing ledger', 'The search index', 'The onboarding flow'];
const VERBS = ['shows', 'suggests', 'indicates', 'confirms', 'hints at', 'rules out'];
const OBJECTS = ['a spike in retries after the 02:00 deploy', 'stale cache entries for EU tenants', 'a mismatch between invoice totals and line items', 'rate limiting on the upstream provider', 'duplicate events in the outbox table', 'a slow query on the orders join', 'an expired OAuth refresh token', 'a configuration drift between regions'];
const FOLLOW = ['I will verify this against the raw logs before drawing conclusions.', 'Next, I should compare the numbers with last week\'s baseline.', 'This is consistent with what the previous tool call returned.', 'There is not enough evidence yet, so I will gather more context.', 'The safest action is to draft a fix and ask for approval.', 'I am fairly confident in this, but one data point looks off.'];

export function sentence(r: () => number): string {
  return `${pick(r, SUBJECTS)} ${pick(r, VERBS)} ${pick(r, OBJECTS)}. ${pick(r, FOLLOW)}`;
}

export function paragraphs(r: () => number, min = 2, max = 4): string {
  const n = int(r, min, max);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    const s: string[] = [];
    for (let j = int(r, 2, 4); j > 0; j--) s.push(sentence(r));
    out.push(s.join(' '));
  }
  return out.join('\n\n');
}

const TOOLS = ['search_docs', 'query_metrics', 'fetch_ticket', 'read_logs', 'sql_query', 'list_deploys'] as const;

export function toolCall(r: () => number, step: number): { tool: string; args: Record<string, unknown>; result: Record<string, unknown> } {
  const tool = pick(r, TOOLS);
  const rows = Array.from({ length: int(r, 2, 6) }, (_, i) => ({
    id: `${tool.slice(0, 3)}-${step}-${i}`,
    score: Math.round(r() * 1000) / 1000,
    ts: 1764547200000 + int(r, 0, 86_400_000),
    note: sentence(r),
  }));
  return {
    tool,
    args: { query: pick(r, OBJECTS), limit: rows.length, region: pick(r, ['eu-west-1', 'us-east-1', 'ap-south-1']) },
    result: { ok: true, latencyMs: int(r, 40, 900), rows },
  };
}

export const TASKS = [
  'Investigate why EU invoices are off by a few cents',
  'Summarize yesterday\'s failed payments and propose fixes',
  'Triage the top five support tickets about slow search',
  'Explain the latency regression after the last deploy',
  'Draft a postmortem for the outbox duplication incident',
];
