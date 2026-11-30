"""Minimal controller: runs the worker, starts claims, triggers decisions, reads state.

  controller.py [--address HOST:PORT] worker
  controller.py submit CLAIM EMPLOYEE MANAGER AMOUNT DESCRIPTION [--escalation-seconds N]
  controller.py decide CLAIM --role manager|finance_director --actor NAME --approve|--reject [--comment TEXT]
  controller.py status CLAIM
Address defaults to $DEX_ADDRESS or localhost:8801.
"""
import argparse
import asyncio
import dataclasses
import json
import os
import sys

from dex import (
    FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowClosingError,
    RpcLockConflictError, StartFlowOptions,
)

import app
from expense_claim_flow import (
    CLAIM, ESCALATION_SECONDS, ClaimRequest, DecisionRequest,
)


async def submit(client, req: ClaimRequest) -> dict:
    if req.amount_usd <= 0:
        return {"started": False, "error": "amount must be positive"}
    try:
        await client.start_flow(app.FLOW, req.claim_number, req, StartFlowOptions(
            request_id=f"submit-{req.claim_number}", ignore_already_started=True))
    except FlowAlreadyStartedError:
        return {"started": False, "error": f"claim {req.claim_number} already exists"}
    return {"started": True, "claim_number": req.claim_number}


async def decide(client, claim: str, request: DecisionRequest) -> dict:
    delay = 0.1
    for _ in range(8):
        try:
            out = await client.invoke_rpc(app.FLOW.decide_claim, claim, request)
            return dataclasses.asdict(out)
        except RpcLockConflictError:  # briefly busy: another decision/escalation is committing
            await asyncio.sleep(delay)
            delay = min(delay * 2, 2)
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            return {"accepted": False, "reason": "not accepted: the claim has already been decided or is closed",
                    "status": (await status(client, claim)).get("status")}
        except FlowNotFoundError:
            return {"accepted": False, "reason": "unknown claim", "status": None}
    return {"accepted": False, "reason": "busy, please try again", "status": None}


async def status(client, claim: str) -> dict:
    try:
        values = await client.get_attributes(claim, CLAIM)
    except FlowNotFoundError:
        return {"error": "unknown claim"}
    state = values.get(CLAIM)
    return dataclasses.asdict(state) if state else {"error": "claim not initialised yet"}


async def main() -> int:
    p = argparse.ArgumentParser()
    p.add_argument("--address", default=os.environ.get("DEX_ADDRESS", "localhost:8801"))
    p.add_argument("--cache-dir", default=".dex-cache")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    s = sub.add_parser("submit")
    s.add_argument("claim"); s.add_argument("employee"); s.add_argument("manager")
    s.add_argument("amount", type=float); s.add_argument("description")
    s.add_argument("--escalation-seconds", type=int,
                   default=int(os.environ.get("EXPENSE_ESCALATION_SECONDS", ESCALATION_SECONDS)))
    d = sub.add_parser("decide")
    d.add_argument("claim"); d.add_argument("--role", required=True, choices=["manager", "finance_director"])
    d.add_argument("--actor", required=True); d.add_argument("--comment", default="")
    g = d.add_mutually_exclusive_group(required=True)
    g.add_argument("--approve", action="store_true"); g.add_argument("--reject", action="store_true")
    st = sub.add_parser("status"); st.add_argument("claim")
    a = p.parse_args()

    if a.cmd == "worker":
        await app.run_worker(a.address, a.cache_dir)
        return 0
    cache, worker, client = app.build(a.address, a.cache_dir)
    try:
        if a.cmd == "submit":
            r = await submit(client, ClaimRequest(a.claim, a.employee, a.manager, a.amount,
                                                  a.description, a.escalation_seconds))
        elif a.cmd == "decide":
            r = await decide(client, a.claim, DecisionRequest(a.role, a.actor, a.approve, a.comment))
        else:
            r = await status(client, a.claim)
        print(json.dumps(r, indent=2))
    finally:
        await client.close()
        cache.close()
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(main()))
