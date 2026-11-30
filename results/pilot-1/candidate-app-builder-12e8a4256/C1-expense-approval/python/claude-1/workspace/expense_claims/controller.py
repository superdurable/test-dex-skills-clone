"""Minimal controller: starts the process (Worker + Client) and exposes every user action."""

import threading
import time
import uuid
from dataclasses import dataclass
from datetime import timedelta
from decimal import Decimal

from dex import (
    Client,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    Registry,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    StepExecutionId,
    WaitForStepCompletionOptions,
    BlobCacheConfig,
    Worker,
    WorkerOptions,
    open_blob_cache,
)

from . import expense_claim_flow as f
from .expense_claim_flow import (
    CLAIM,
    DECISION,
    PAYMENT_NUMBER,
    STATE,
    ClaimDecision,
    DecisionRequest,
    DecisionResult,
    ExpenseClaim,
    ExpenseClaimFlow,
)


class DuplicateClaimError(Exception):
    pass


class ClaimNotFoundError(Exception):
    pass


@dataclass(frozen=True)
class ClaimStatus:
    claim: ExpenseClaim
    state: str  # PENDING_*, APPROVED, REJECTED, PAID
    awaiting_decision_from: str | None  # "manager" / "finance_director" / None
    awaiting_person: str | None  # the manager's id when the manager must decide
    decision: ClaimDecision | None
    payment_number: str | None  # set once paid


class ExpenseClaimController:
    def __init__(self, server_address: str, flow: ExpenseClaimFlow | None = None, cache_dir: str = ".dex-blob-cache"):
        self._flow = flow or ExpenseClaimFlow()
        self._registry = Registry([self._flow])
        self._cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self._worker = Worker(self._registry, self._cache, WorkerOptions(server_address=server_address))
        self._client = Client(self._registry, self._cache, ClientOptions(server_address=server_address))
        self._thread = threading.Thread(target=self._worker.start, name="dex-worker", daemon=True)

    # --- lifecycle -------------------------------------------------------------
    def start(self) -> None:
        self._thread.start()
        self._worker.wait_pull_registered(timeout=30)

    def close(self) -> None:
        self._worker.close()
        self._thread.join(timeout=30)
        self._client.close()
        self._cache.close()

    # --- user actions ----------------------------------------------------------
    def submit_claim(self, claim_number: str, employee: str, manager: str, amount_usd: Decimal, description: str) -> ClaimStatus:
        """Employee submits a claim. Returns once the claim is routed (auto-approved or pending)."""
        amount_cents = int((Decimal(amount_usd) * 100).to_integral_exact())
        if amount_cents <= 0:
            raise ValueError("amount must be positive")
        claim = ExpenseClaim(claim_number, employee, manager, amount_cents, description)
        options = (
            StartFlowOptions(
                id_reuse_policy=IdReusePolicy.DISALLOW,
                request_id=f"submit-{claim_number}-{employee}-{manager}-{amount_cents}-{description}",
                ignore_already_started=True,
            )
            .with_attribute(CLAIM, claim)
        )
        try:
            self._client.start_flow(self._flow, claim_number, claim, options)
        except FlowAlreadyStartedError as error:
            raise DuplicateClaimError(claim_number) from error
        # Confirm the routing decision is committed so the first status read is meaningful.
        self._client.wait_for_step_completion(
            claim_number,
            StepExecutionId("ClassifyClaim"),
            WaitForStepCompletionOptions(request_timeout=timedelta(seconds=30)),
        )
        return self.get_claim_status(claim_number)

    def manager_decide(self, claim_number: str, manager: str, approve: bool, comment: str = "") -> DecisionResult:
        return self._decide(self._flow.decide_as_manager, claim_number, DecisionRequest(manager, approve, comment))

    def finance_director_decide(self, claim_number: str, finance_director: str, approve: bool, comment: str = "") -> DecisionResult:
        return self._decide(
            self._flow.decide_as_finance_director, claim_number, DecisionRequest(finance_director, approve, comment)
        )

    def get_claim_status(self, claim_number: str) -> ClaimStatus:
        """Readable by the employee, the manager and the finance director at any time."""
        try:
            values = self._client.get_attributes(claim_number, CLAIM, STATE, DECISION, PAYMENT_NUMBER)
        except FlowNotFoundError as error:
            raise ClaimNotFoundError(claim_number) from error
        claim = values.get(CLAIM)
        state = values.get(STATE)
        if claim is None or not state:
            raise ClaimNotFoundError(claim_number)
        awaiting = {f.PENDING_MANAGER: "manager", f.PENDING_FINANCE_DIRECTOR: "finance_director"}.get(state)
        return ClaimStatus(
            claim=claim,
            state=state,
            awaiting_decision_from=awaiting,
            awaiting_person=claim.manager if awaiting == "manager" else None,
            decision=values.get(DECISION),
            payment_number=values.get(PAYMENT_NUMBER) or None,
        )

    # --- internals -------------------------------------------------------------
    def _decide(self, rpc_method, claim_number: str, request: DecisionRequest) -> DecisionResult:
        # One request ID for all attempts of this one logical decision.
        options = RPCInvokeOptions(request_id=f"decide-{uuid.uuid4()}")
        for attempt in range(8):
            try:
                return self._client.invoke_rpc(rpc_method, claim_number, request, options=options)
            except RpcLockConflictError:  # the other decider holds the lock right now
                time.sleep(0.05 * 2**attempt)
            except FlowNotActiveOrNotFoundError:
                # Closed (decided and finished/rejected) or unknown claim: this decision did not count.
                return DecisionResult(False, "CLAIM_NOT_OPEN", self._state_or_unknown(claim_number))
        return DecisionResult(False, "BUSY_TRY_AGAIN", self._state_or_unknown(claim_number))

    def _state_or_unknown(self, claim_number: str) -> str:
        try:
            return self.get_claim_status(claim_number).state
        except ClaimNotFoundError:
            return "UNKNOWN"
