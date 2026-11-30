"""Minimal controller: runs the Worker, submits claims, triggers decisions, reads state.

CLI (server address from DEX_SERVER_ADDRESS, default localhost:8801):
  expense-claims worker
  expense-claims submit  CLAIM EMPLOYEE MANAGER AMOUNT DESCRIPTION
  expense-claims decide  CLAIM {manager|finance_director} ACTOR {approve|reject} [COMMENT]
  expense-claims status  CLAIM
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
import tempfile
from dataclasses import asdict
from typing import Any

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, Registry, RpcLockConflictError,
    StartFlowOptions, WorkerOptions, open_blob_cache,
)

from .flow import (
    CLAIM, DECISION, PAYMENT_NUMBER, STAGE, STAGE_FINANCE_DIRECTOR, STAGE_MANAGER, STATUS,
    Claim, DecisionRequest, ExpenseClaimFlow,
)

FLOW = ExpenseClaimFlow()


def flow_id(claim_number: str) -> str:
    return f"claim-{claim_number}"


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801")


def make_registry() -> Registry:
    return Registry([FLOW], allow_async_handlers=True)


class ClaimsController:
    def __init__(self, client: AsyncClient) -> None:
        self.client = client

    async def submit_claim(self, claim_number: str, employee: str, manager: str,
                           amount_usd: float, description: str) -> dict[str, Any]:
        """Idempotent per claim number: resubmitting returns the existing claim's state."""
        if not claim_number or not employee or not manager or amount_usd <= 0:
            raise ValueError("claim_number, employee, manager and a positive amount are required")
        claim = Claim(claim_number, employee, manager, float(amount_usd), description)
        options = (StartFlowOptions(request_id=f"submit-{claim_number}", ignore_already_started=True)
                   .with_attribute(CLAIM, claim).with_attribute(STATUS, "SUBMITTED"))
        try:
            await self.client.start_flow(FLOW, flow_id(claim_number), claim, options)
        except FlowAlreadyStartedError:
            raise ValueError(f"claim {claim_number} already exists") from None
        return await self.get_claim(claim_number)

    async def decide(self, claim_number: str, role: str, actor: str, approve: bool,
                     comment: str = "") -> dict[str, Any]:
        """Returns {accepted, reason, status}. accepted=False means the decision was not accepted."""
        request = DecisionRequest(role, actor, approve, comment)
        for attempt in range(5):
            try:
                receipt = await self.client.invoke_rpc(FLOW.decide_claim, flow_id(claim_number), request)
                return asdict(receipt)
            except RpcLockConflictError:
                await asyncio.sleep(0.2 * (attempt + 1))
            except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
                return {"accepted": False, "reason": "decision not accepted: claim is closed or unknown",
                        "status": (await self.get_claim(claim_number)).get("status", "UNKNOWN")}
        return {"accepted": False, "reason": "decision not accepted: system busy, try again", "status": ""}

    async def get_claim(self, claim_number: str) -> dict[str, Any]:
        try:
            v = await self.client.get_attributes(
                flow_id(claim_number), CLAIM, STATUS, STAGE, DECISION, PAYMENT_NUMBER)
        except FlowNotFoundError:
            return {"claim_number": claim_number, "status": "NOT_FOUND"}
        claim, stage, decision = v.get(CLAIM), v.get(STAGE), v.get(DECISION)
        awaiting = None
        if stage == STAGE_MANAGER:
            awaiting = {"role": "manager", "who": claim.manager if claim else None}
        elif stage == STAGE_FINANCE_DIRECTOR:
            awaiting = {"role": "finance_director", "who": "finance director"}
        return {
            "claim_number": claim_number,
            "claim": asdict(claim) if claim else None,
            "status": v.get(STATUS, "SUBMITTED"),
            "awaiting_decision_from": awaiting,
            "decision": asdict(decision) if decision else None,
            "payment_number": v.get(PAYMENT_NUMBER),
        }


class Application:
    """Worker + Client sharing one registry and blob cache."""

    async def __aenter__(self) -> "Application":
        self._cache_dir = tempfile.mkdtemp(prefix="expense-blob-")
        self.cache = open_blob_cache(BlobCacheConfig(self._cache_dir, 1 << 28))
        registry = make_registry()
        addr = server_address()
        self.worker = AsyncWorker(registry, self.cache, WorkerOptions(server_address=addr))
        self.client = AsyncClient(registry, self.cache, ClientOptions(server_address=addr))
        self.controller = ClaimsController(self.client)
        self._task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)
        return self

    async def __aexit__(self, *exc: object) -> None:
        await self.worker.close()
        await self._task
        await self.client.close()
        self.cache.close()


async def _run(args: argparse.Namespace) -> None:
    async with Application() as app:
        c = app.controller
        if args.cmd == "worker":
            print("worker running", flush=True)
            await asyncio.Event().wait()
        elif args.cmd == "submit":
            out = await c.submit_claim(args.claim, args.employee, args.manager, args.amount, args.description)
        elif args.cmd == "decide":
            out = await c.decide(args.claim, args.role, args.actor, args.decision == "approve", args.comment)
        else:
            out = await c.get_claim(args.claim)
        print(json.dumps(out, indent=2))


def main() -> None:
    p = argparse.ArgumentParser(prog="expense-claims")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    s = sub.add_parser("submit")
    s.add_argument("claim"); s.add_argument("employee"); s.add_argument("manager")
    s.add_argument("amount", type=float); s.add_argument("description")
    d = sub.add_parser("decide")
    d.add_argument("claim"); d.add_argument("role", choices=["manager", "finance_director"])
    d.add_argument("actor"); d.add_argument("decision", choices=["approve", "reject"])
    d.add_argument("comment", nargs="?", default="")
    st = sub.add_parser("status")
    st.add_argument("claim")
    try:
        asyncio.run(_run(p.parse_args()))
    except KeyboardInterrupt:
        sys.exit(0)


if __name__ == "__main__":
    main()
