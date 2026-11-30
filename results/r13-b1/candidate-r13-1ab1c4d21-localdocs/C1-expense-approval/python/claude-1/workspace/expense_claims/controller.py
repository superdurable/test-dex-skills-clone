"""Minimal controller: start a claim, decide it, read its state.

Library use:  c = ClaimController(); c.submit_claim(...)
CLI use:      python -m expense_claims.controller submit|manager|director|status|escalate ...
"""
import argparse
import json
import os
import time
from dataclasses import asdict, dataclass
from datetime import timedelta

from dex import (Client, ClientOptions, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError,
                 FlowNotFoundError, FlowClosingError, DexServiceError, IdReusePolicy, RpcLockConflictError,
                 StartFlowOptions, StepExecutionId, TimerId, open_blob_cache, BlobCacheConfig)

from . import flow as f
from .app import FLOW, SERVER, build_registry


@dataclass
class ClaimState:
    claim_number: str
    employee: str
    manager: str
    amount_usd: float
    description: str
    status: str
    pending_with: str | None  # "manager", "finance_director" or None
    decision: dict | None
    payment_number: str | None
    payment_note: str = ""


class ClaimController:
    def __init__(self, server_address: str = SERVER) -> None:
        self._cache = open_blob_cache(BlobCacheConfig(os.environ.get("DEX_CONTROLLER_BLOB_CACHE", ".dex-blob-cache-controller"), 1 << 28))
        self._client = Client(build_registry(), self._cache, ClientOptions(server_address=server_address))

    def close(self) -> None:
        self._client.close()
        self._cache.close()

    def submit_claim(self, claim_number: str, employee: str, manager: str,
                     amount_usd: float, description: str) -> str:
        """Start the claim process. Repeating the same submission is harmless; a different
        claim under an existing number is rejected (FlowAlreadyStartedError)."""
        if amount_usd <= 0:
            raise ValueError("amount_usd must be positive")
        claim = f.Claim(claim_number, employee, manager, float(amount_usd), description)
        opts = StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW, ignore_already_started=True,
                                request_id=f"submit-{claim_number}-{employee}-{manager}-{amount_usd}-{description}"
                                ).with_attribute(f.CLAIM, claim).with_attribute(f.STATUS, "submitted")
        run_id = self._client.start_flow(FLOW, claim_number, claim, opts)
        # Return once the Flow has decided who must act (first Step commits within moments).
        for _ in range(40):
            if self.get_claim(claim_number).status != "submitted":
                break
            time.sleep(0.25)
        return run_id

    def _decide(self, claim_number: str, role: str, actor: str, approve: bool, comment: str) -> f.DecisionResult:
        req = f.DecisionRequest(role, actor, approve, comment)
        for attempt in range(8):
            try:
                return self._client.invoke_rpc(FLOW.decide_claim, claim_number, req)
            except RpcLockConflictError:
                time.sleep(0.05 * (attempt + 1))  # another decision is being recorded; re-check after it
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                st = self.get_claim(claim_number).status  # raises FlowNotFoundError if unknown
                return f.DecisionResult(False, "not accepted: the claim is already finished", st)
        return f.DecisionResult(False, "not accepted: claim is busy, try again", self.get_claim(claim_number).status)

    def manager_decision(self, claim_number: str, manager: str, approve: bool, comment: str = "") -> f.DecisionResult:
        return self._decide(claim_number, f.MANAGER, manager, approve, comment)

    def finance_director_decision(self, claim_number: str, director: str, approve: bool, comment: str = "") -> f.DecisionResult:
        return self._decide(claim_number, f.FINANCE_DIRECTOR, director, approve, comment)

    def escalate_now(self, claim_number: str) -> None:
        """Operations/test helper: fire the 3-day manager deadline immediately."""
        for _ in range(40):  # the manager wait may not be committed yet right after submission
            try:
                self._client.skip_timer(claim_number, StepExecutionId("AwaitManager"), TimerId(f.MANAGER_TIMER_ID))
                return
            except DexServiceError:
                time.sleep(0.25)
        raise TimeoutError("the manager deadline timer is not pending (claim auto-approved, decided, or escalated)")

    def get_claim(self, claim_number: str) -> ClaimState:
        try:
            v = self._client.get_attributes(claim_number, f.CLAIM, f.STATUS, f.DECISION,
                                            f.PAYMENT_NUMBER, f.PAYMENT_NOTE)
        except FlowNotFoundError:
            raise KeyError(f"unknown claim {claim_number}") from None
        c = v.get(f.CLAIM)
        status = v.get(f.STATUS) or "submitted"
        if c is None:
            raise KeyError(f"unknown claim {claim_number}")
        d = v.get(f.DECISION)
        pending = {f.PENDING_MANAGER: "manager", f.PENDING_FINANCE_DIRECTOR: "finance_director"}.get(status)
        return ClaimState(c.claim_number, c.employee, c.manager, c.amount_usd, c.description, status,
                          pending, asdict(d) if d else None, v.get(f.PAYMENT_NUMBER) or None,
                          v.get(f.PAYMENT_NOTE) or "")


def main() -> None:
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("submit")
    for a in ("claim_number", "employee", "manager"):
        s.add_argument(a)
    s.add_argument("amount_usd", type=float)
    s.add_argument("description")
    for name in ("manager", "director"):
        d = sub.add_parser(name)
        d.add_argument("claim_number"); d.add_argument("actor")
        d.add_argument("decision", choices=["approve", "reject"]); d.add_argument("comment", nargs="?", default="")
    for name in ("status", "escalate"):
        sub.add_parser(name).add_argument("claim_number")
    a = p.parse_args()
    c = ClaimController()
    try:
        if a.cmd == "submit":
            print(c.submit_claim(a.claim_number, a.employee, a.manager, a.amount_usd, a.description))
        elif a.cmd in ("manager", "director"):
            fn = c.manager_decision if a.cmd == "manager" else c.finance_director_decision
            print(json.dumps(asdict(fn(a.claim_number, a.actor, a.decision == "approve", a.comment))))
        elif a.cmd == "escalate":
            c.escalate_now(a.claim_number)
        else:
            print(json.dumps(asdict(c.get_claim(a.claim_number)), indent=2))
    finally:
        c.close()


if __name__ == "__main__":
    main()
