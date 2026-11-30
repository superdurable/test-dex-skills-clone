"""Worker + minimal controller (CLI) for the budget revision round."""
import argparse
import json
import os
import sys
import threading
import uuid
from dataclasses import asdict
from datetime import timedelta

from dex import (BlobCacheConfig, Client, ClientOptions, Registry, StartFlowOptions,
                 Worker, WorkerOptions, PullWorkerOptions, open_blob_cache)

from .flow import (BudgetRevisionRound, Adjustment, RoundInput, DEPARTMENTS, OUTCOMES, REPORT)

FLOW = BudgetRevisionRound()
ADDR = os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801")


def _build():
    cache = open_blob_cache(BlobCacheConfig(os.environ.get("BLOB_CACHE_DIR", ".dex-blob-cache"), 1 << 28))
    registry = Registry([FLOW])
    return cache, registry


def run_worker() -> None:
    cache, registry = _build()
    worker = Worker(registry, cache, WorkerOptions(
        server_address=ADDR, pull=PullWorkerOptions(max_concurrent_tasks=64)))
    t = threading.Thread(target=worker.start, daemon=True)
    t.start()
    worker.wait_pull_registered(timeout=30)
    print("worker ready", flush=True)
    try:
        t.join()
    except KeyboardInterrupt:
        pass
    finally:
        worker.close(); t.join(30); cache.close()


class Controller:
    """start_round / get_state / wait_for_report. The round has no human actions: approvals
    come from the approval service."""

    def __init__(self) -> None:
        self.cache, registry = _build()
        self.client = Client(registry, self.cache, ClientOptions(server_address=ADDR))

    def start_round(self, adjustments: list[Adjustment], round_id: str | None = None) -> str:
        names = [a.department for a in adjustments]
        if len(set(names)) != len(names) or any(not n for n in names):
            raise ValueError("department names must be non-empty and unique within a round")
        round_id = round_id or f"budget-round-{uuid.uuid4().hex[:12]}"
        # request_id = round id: retrying the same start never creates a second round.
        self.client.start_flow(FLOW, round_id, RoundInput(adjustments),
                               StartFlowOptions(request_id=round_id, ignore_already_started=True))
        return round_id

    def get_state(self, round_id: str) -> dict:
        info = self.client.describe_flow(round_id)
        deps = self.client.get_attributes(round_id, DEPARTMENTS).get(DEPARTMENTS, []) or []
        vals = self.client.get_attributes(round_id, REPORT, *[OUTCOMES.instance(d) for d in deps])
        outcomes = {d: (asdict(vals.get(OUTCOMES.instance(d))) if vals.get(OUTCOMES.instance(d)) else None)
                    for d in deps}
        report = vals.get(REPORT)
        return {"round_id": round_id, "status": str(info.status), "departments": deps,
                "outcomes": outcomes, "pending": [d for d, o in outcomes.items() if o is None],
                "report": report.text if report and report.text else None}

    def wait_for_report(self, round_id: str, timeout_s: float = 60) -> dict:
        from dex import LongPollTimeoutError
        try:
            self.client.wait_for_flow(round_id, timedelta(seconds=timeout_s))
        except LongPollTimeoutError:
            pass
        return self.get_state(round_id)

    def close(self) -> None:
        self.client.close(); self.cache.close()


def main() -> None:
    p = argparse.ArgumentParser(prog="budget_round")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    s = sub.add_parser("start"); s.add_argument("adjustments", help='JSON: {"Marketing": 1000, ...}')
    s.add_argument("--round-id")
    g = sub.add_parser("state"); g.add_argument("round_id")
    w = sub.add_parser("wait"); w.add_argument("round_id"); w.add_argument("--timeout", type=float, default=60)
    a = p.parse_args()
    if a.cmd == "worker":
        run_worker(); return
    c = Controller()
    try:
        if a.cmd == "start":
            adj = [Adjustment(k, float(v)) for k, v in json.loads(a.adjustments).items()]
            print(c.start_round(adj, a.round_id))
        elif a.cmd == "state":
            print(json.dumps(c.get_state(a.round_id), indent=2))
        else:
            st = c.wait_for_report(a.round_id, a.timeout)
            print(st["report"] or json.dumps(st, indent=2))
    finally:
        c.close()


if __name__ == "__main__":
    main()
