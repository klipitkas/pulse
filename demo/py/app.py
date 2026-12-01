"""Pulse demo app (Python). Runs unchanged on dbos 2.31.x and 3.7.x.

Payloads use the default (pickle) serializer, except `portable_job`, which is
declared with the portable JSON serializer and enqueued on a queue.
"""

import datetime as dt
import os
import random
import signal
import threading
import time
from dataclasses import dataclass

from dbos import DBOS, DBOSConfig, SetEnqueueOptions, SetWorkflowID, WorkflowSerializationFormat

from fake import TASKS, paragraphs, sentence, tool_call

APP_NAME = os.environ.get("APP_NAME", "demo-py")
DB_URL = os.environ.get("DBOS_SYSTEM_DATABASE_URL", "postgresql://dbos_app:dbos_app@localhost:5433/demo_py3")
RETENTION_S = float(os.environ.get("RETENTION_HOURS", "6")) * 3600
QUEUE = "reports"
QUEUE_BACKLOG_MAX = 8


class PaymentError(Exception):
    def __init__(self, message: str, code: str):
        super().__init__(message)
        self.code = code


@dataclass
class Order:
    order_id: str
    items: int
    amount_cents: int


# ---------- steps ----------

@DBOS.step(name="reserveInventory")
def reserve_inventory(order: Order) -> dict:
    time.sleep(random.uniform(0.05, 0.3))
    return {"reserved": order.items, "warehouse": "ath-1"}


@DBOS.step(name="chargeCard")
def charge_card(order: Order, fail: bool) -> dict:
    if fail:
        raise PaymentError(f"Card declined for {order.order_id}: insufficient funds", "card_declined_51")
    return {"chargeId": f"ch_{order.order_id}", "amountCents": order.amount_cents, "currency": "EUR"}


@DBOS.step(name="sendReceipt")
def send_receipt(order: Order) -> str:
    return f"Receipt sent for {order.order_id}"


@DBOS.step(name="validateOrder")
def validate_order(order: Order) -> dict:
    return {"valid": True}


@DBOS.step(name="syncVendor", retries_allowed=True, max_attempts=4, interval_seconds=0.5, backoff_rate=1.5)
def sync_vendor(seed: int, fail_rate: float) -> dict:
    if random.random() < fail_rate:
        raise ConnectionError("Upstream 503: vendor API temporarily unavailable")
    return {"synced": random.Random(seed).randint(10, 500), "source": "vendor-api"}


@DBOS.step(name="writeBatch")
def write_batch(n: int) -> dict:
    return {"written": n}


@DBOS.step(name="aggregate")
def aggregate(seed: int) -> int:
    r = random.Random(seed)
    time.sleep(r.uniform(3, 7))
    return r.randint(100, 5000)


@DBOS.step(name="render")
def render(seed: int) -> str:
    return paragraphs(random.Random(seed + 1), 1, 2)


@DBOS.step(name="processShard")
def process_shard(index: int, seed: int) -> dict:
    r = random.Random(seed)
    time.sleep(r.uniform(0.1, 0.8))
    return {"index": index, "value": r.randint(1, 100)}


@DBOS.step(name="verifyShard")
def verify_shard(parent: str, index: int) -> None:
    raise ValueError(f"Shard {index} of {parent} is corrupt")


@DBOS.step(name="llm.plan")
def llm_plan(seed: int, i: int) -> str:
    r = random.Random(seed * 1000 + i)
    time.sleep(r.uniform(0.08, 0.4))
    return f"## Step {i + 1}: Plan\n\n{paragraphs(r)}"


@DBOS.step(name="llm.reason")
def llm_reason(seed: int, i: int) -> str:
    r = random.Random(seed * 1000 + i)
    time.sleep(r.uniform(0.08, 0.4))
    return f"## Step {i + 1}: Reasoning\n\n{paragraphs(r)}"


@DBOS.step(name="tool.call")
def tool_step(seed: int, i: int) -> dict:
    r = random.Random(seed * 1000 + i)
    time.sleep(r.uniform(0.05, 0.3))
    return tool_call(r, i)


@DBOS.step(name="llm.final")
def llm_final(seed: int, fail: bool, citations: list) -> dict:
    if fail:
        raise RuntimeError("Context window exceeded: 131072 tokens")
    r = random.Random(seed)
    return {"role": "assistant", "content": f"# Answer\n\n{paragraphs(r, 3, 5)}",
            "usage": {"promptTokens": r.randint(2000, 60000), "completionTokens": r.randint(200, 4000)},
            "citations": citations[:5], "at": dt.datetime.now(dt.timezone.utc)}


@DBOS.step(name="requestApproval")
def request_approval(request_id: str) -> dict:
    return {"notified": ["finance@example.com"], "requestId": request_id}


@DBOS.step(name="finalize")
def finalize(decision) -> str:
    if decision is None:
        return "expired"
    return f"{'approved' if decision['approved'] else 'rejected'} by {decision['by']}"


@DBOS.step(name="schedule")
def schedule(user_id: str) -> dict:
    return {"scheduled": True, "userId": user_id}


@DBOS.step(name="sendReminder")
def send_reminder(user_id: str, seed: int) -> str:
    return f"Reminder sent to {user_id}: {sentence(random.Random(seed))}"


@DBOS.step(name="portableStep")
def portable_step(job: dict) -> dict:
    return {"jobId": job["jobId"], "checksum": sum(job["values"]), "labels": sorted(job["labels"])}


# ---------- workflows ----------

@DBOS.workflow(name="checkout")
def checkout(order: Order) -> dict:
    reserved = reserve_inventory(order)
    charge = charge_card(order, False)
    DBOS.set_event("status", {"phase": "charged", "at": dt.datetime.now(dt.timezone.utc)})
    send_receipt(order)
    return {**reserved, **charge, "ok": True, "placedAt": dt.datetime.now(dt.timezone.utc)}


@DBOS.workflow(name="failingPayment")
def failing_payment(order: Order) -> str:
    validate_order(order)
    charge_card(order, True)
    return "unreachable"


@DBOS.workflow(name="flakySync")
def flaky_sync(seed: int, fail_rate: float) -> dict:
    got = sync_vendor(seed, fail_rate)
    write_batch(got["synced"])
    return got


@DBOS.workflow(name="buildReport")
def build_report(report_id: str, seed: int) -> dict:
    rows = aggregate(seed)
    return {"reportId": report_id, "rows": rows, "body": render(seed)}


@DBOS.workflow(name="childTask")
def child_task(parent: str, index: int, seed: int) -> dict:
    v = process_shard(index, seed)
    if random.Random(seed).random() < 0.15:
        verify_shard(parent, index)
    return v


@DBOS.workflow(name="fanOut")
def fan_out(batch_id: str, shards: int, seed: int) -> dict:
    handles = [DBOS.start_workflow(child_task, batch_id, i, seed + i) for i in range(shards)]
    results, failed = [], 0
    for h in handles:
        try:
            results.append(h.get_result())
        except Exception:
            failed += 1
    DBOS.set_event("summary", {"done": len(results), "failed": failed})
    return {"batchId": batch_id, "results": results, "failed": failed}


@DBOS.workflow(name="agentRun")
def agent_run(task: str, seed: int, steps: int) -> dict:
    transcript = []
    for i in range(steps):
        if i % 3 == 1:
            call = tool_step(seed, i)
            transcript.append(f"tool {call['tool']}: {len(call['result']['rows'])} rows")
        else:
            text = (llm_plan if i == 0 else llm_reason)(seed, i)
            transcript.append(text[:60])
        if i % 5 == 4:
            DBOS.set_event("progress", {"step": i + 1, "of": steps})
    return llm_final(seed, random.Random(seed).random() < 0.1, transcript)


@DBOS.workflow(name="approval")
def approval(request_id: str, amount_cents: int) -> str:
    request_approval(request_id)
    decision = DBOS.recv("approval", timeout_seconds=90)
    DBOS.set_event("decision", decision or {"approved": False, "by": "timeout"})
    return finalize(decision)


@DBOS.workflow(name="reminder")
def reminder(user_id: str, delay_s: float) -> str:
    schedule(user_id)
    DBOS.sleep(delay_s)
    return send_reminder(user_id, int(delay_s * 1000))


@DBOS.workflow(name="portableJob", serialization_type=WorkflowSerializationFormat.PORTABLE)
def portable_job(job: dict) -> dict:
    out = portable_step(job)
    DBOS.set_event("result", out)
    return out


# ---------- driver loop (outside workflows) ----------

_n = 0


def new_id(kind: str) -> str:
    global _n
    _n += 1
    return f"{kind}-{int(time.time() * 1000):x}-{_n:x}"


def seed() -> int:
    return random.randrange(2**31)


def start(func, wid: str, *args):
    with SetWorkflowID(wid):
        return DBOS.start_workflow(func, *args)


def send_later(dest: str, msg: dict, delay: float) -> None:
    def go():
        try:
            DBOS.send(dest, msg, "approval")
        except Exception as e:  # noqa: BLE001
            print(f"[{APP_NAME}] send failed: {e}", flush=True)
    t = threading.Timer(delay, go)
    t.daemon = True
    t.start()


def tick(queue) -> None:
    roll = random.random()
    if roll < 0.3:
        start(checkout, new_id("order"), Order(new_id("o"), random.randint(1, 5), random.randint(500, 25000)))
    if 0.15 < roll < 0.3:
        start(failing_payment, new_id("pay"), Order(new_id("o"), 1, 9999))
    if random.random() < 0.3:
        start(flaky_sync, new_id("sync"), seed(), 0.55)
    if random.random() < 0.25:
        start(fan_out, new_id("batch"), new_id("b"), random.randint(2, 5), seed())
    if random.random() < 0.15:
        start(agent_run, new_id("agent"), random.choice(TASKS), seed(), random.randint(15, 40))
    if random.random() < 0.2:
        rid = new_id("approval")
        start(approval, rid, rid, random.randint(1000, 900000))
        if random.random() < 0.65:
            send_later(rid, {"approved": random.random() < 0.8, "by": "alice"}, random.uniform(5, 30))
    if random.random() < 0.15:
        start(reminder, new_id("remind"), f"u{random.randint(1, 50)}", random.uniform(10, 40))
    if random.random() < 0.15:
        with SetWorkflowID(new_id("portable")):
            queue.enqueue(portable_job, {"jobId": new_id("j"), "values": [random.randint(1, 9) for _ in range(5)],
                                         "labels": random.sample(["red", "green", "blue", "amber"], 2)})

    backlog = DBOS.list_workflows(queue_name=QUEUE, status="ENQUEUED", limit=QUEUE_BACKLOG_MAX,
                                  load_input=False, load_output=False)
    if len(backlog) < QUEUE_BACKLOG_MAX and random.random() < 0.6:
        for _ in range(random.randint(1, 3)):
            rid = new_id("report")
            with SetWorkflowID(rid):
                queue.enqueue(build_report, rid, seed())
    if random.random() < 0.05:
        rid = new_id("report")
        with SetWorkflowID(rid), SetEnqueueOptions(delay_seconds=random.randint(30, 120)):
            queue.enqueue(build_report, rid, seed())


_last_gc = 0.0


def retention() -> None:
    global _last_gc
    if time.time() - _last_gc < 60:
        return
    _last_gc = time.time()
    cutoff = dt.datetime.now(dt.timezone.utc) - dt.timedelta(seconds=RETENTION_S)
    old = DBOS.list_workflows(end_time=cutoff.isoformat(), status=["SUCCESS", "ERROR", "CANCELLED", "MAX_RECOVERY_ATTEMPTS_EXCEEDED"],
                              limit=500, load_input=False, load_output=False)
    if old:
        DBOS.delete_workflows([w.workflow_id for w in old], delete_children=True)
        print(f"[{APP_NAME}] retention: deleted {len(old)} workflows", flush=True)


def main() -> None:
    config: DBOSConfig = {"name": APP_NAME, "system_database_url": DB_URL,
                          "log_level": os.environ.get("LOG_LEVEL", "WARNING")}
    DBOS(config=config)
    DBOS.launch()
    queue = DBOS.register_queue(QUEUE, global_concurrency=1, on_conflict="always_update")
    print(f"[{APP_NAME}] launched", flush=True)

    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    while not stop.is_set():
        try:
            tick(queue)
            retention()
        except Exception as e:  # noqa: BLE001
            print(f"[{APP_NAME}] tick failed: {e!r}", flush=True)
        stop.wait(random.uniform(2, 5))
    DBOS.destroy()


if __name__ == "__main__":
    main()
