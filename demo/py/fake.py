"""Deterministic-ish fake data: everything derives from a seed, no network."""

import random

SUBJECTS = ["The ingestion pipeline", "Our checkout service", "The nightly reconciliation job", "The vendor API",
            "This customer account", "The billing ledger", "The search index", "The onboarding flow"]
VERBS = ["shows", "suggests", "indicates", "confirms", "hints at", "rules out"]
OBJECTS = ["a spike in retries after the 02:00 deploy", "stale cache entries for EU tenants",
           "a mismatch between invoice totals and line items", "rate limiting on the upstream provider",
           "duplicate events in the outbox table", "a slow query on the orders join",
           "an expired OAuth refresh token", "a configuration drift between regions"]
FOLLOW = ["I will verify this against the raw logs before drawing conclusions.",
          "Next, I should compare the numbers with last week's baseline.",
          "This is consistent with what the previous tool call returned.",
          "There is not enough evidence yet, so I will gather more context.",
          "The safest action is to draft a fix and ask for approval.",
          "I am fairly confident in this, but one data point looks off."]
TOOLS = ["search_docs", "query_metrics", "fetch_ticket", "read_logs", "sql_query", "list_deploys"]
TASKS = ["Investigate why EU invoices are off by a few cents",
         "Summarize yesterday's failed payments and propose fixes",
         "Triage the top five support tickets about slow search",
         "Explain the latency regression after the last deploy",
         "Draft a postmortem for the outbox duplication incident"]


def sentence(r: random.Random) -> str:
    return f"{r.choice(SUBJECTS)} {r.choice(VERBS)} {r.choice(OBJECTS)}. {r.choice(FOLLOW)}"


def paragraphs(r: random.Random, lo: int = 2, hi: int = 4) -> str:
    return "\n\n".join(" ".join(sentence(r) for _ in range(r.randint(2, 4))) for _ in range(r.randint(lo, hi)))


def tool_call(r: random.Random, step: int) -> dict:
    tool = r.choice(TOOLS)
    rows = [{"id": f"{tool[:3]}-{step}-{i}", "score": round(r.random(), 3),
             "ts": 1764547200000 + r.randint(0, 86_400_000), "note": sentence(r)}
            for i in range(r.randint(2, 6))]
    return {"tool": tool,
            "args": {"query": r.choice(OBJECTS), "limit": len(rows), "region": r.choice(["eu-west-1", "us-east-1", "ap-south-1"])},
            "result": {"ok": True, "latencyMs": r.randint(40, 900), "rows": rows}}
