"""Minimal controller: starts the process, triggers every user action, reads its state.

Run the demo against a local Dex:   dexcli dev    (in another terminal)
                                    python controller.py
"""

import threading
import time
from dataclasses import dataclass
from datetime import timedelta
from decimal import ROUND_HALF_UP, Decimal

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    Registry,
    RpcLockConflictError,
    Worker,
    WorkerOptions,
    open_blob_cache,
)

from expense_claim_flow import (
    CLAIM,
    ClaimRequest,
    ClaimState,
    ClaimStatus,
    DecisionRequest,
    DecisionResult,
    DecisionSource,
    ExpenseClaimFlow,
    claim_flow_id,
    start_options,
)
from services import pay_through_payroll


@dataclass(frozen=True)
class ClaimView:
    """What employees, managers and the finance director see."""

    claim: ClaimState

    @property
    def awaiting(self) -> str | None:
        """Who has to decide now, or None."""
        return {
            ClaimStatus.PENDING_MANAGER: "manager",
            ClaimStatus.PENDING_FINANCE_DIRECTOR: "finance_director",
        }.get(self.claim.status)


class ClaimController:
    def __init__(self, server_address: str = "127.0.0.1:8801",
                 manager_deadline: timedelta = timedelta(days=3)) -> None:
        self._flow = ExpenseClaimFlow(pay_through_payroll, manager_deadline)
        self._registry = Registry([self._flow])
        self._cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
        self._worker = Worker(self._registry, self._cache, WorkerOptions(server_address=server_address))
        self._client = Client(self._registry, self._cache, ClientOptions(server_address=server_address))
        self._worker_thread = threading.Thread(target=self._worker.start, daemon=True)

    def start(self) -> None:
        self._worker_thread.start()
        self._worker.wait_pull_registered(timeout=30)

    def close(self) -> None:
        self._worker.close()
        self._worker_thread.join(timeout=30)
        self._client.close()
        self._cache.close()

    # --- user actions -------------------------------------------------------

    def submit_claim(self, claim_number: str, employee: str, manager: str,
                     amount_usd: Decimal | str, description: str) -> str:
        """Employee submits a claim. Safe to repeat for the same claim number."""
        cents = int((Decimal(amount_usd) * 100).quantize(Decimal(1), rounding=ROUND_HALF_UP))
        if cents <= 0:
            raise ValueError("amount must be positive")
        request = ClaimRequest(claim_number, employee, manager, cents, description)
        return self._client.start_flow(
            self._flow, claim_flow_id(claim_number), request, start_options(request)
        )

    def manager_decides(self, claim_number: str, manager: str, approve: bool, comment: str = "") -> DecisionResult:
        return self._decide(claim_number, DecisionRequest(DecisionSource.MANAGER, manager, approve, comment))

    def finance_director_decides(self, claim_number: str, director: str, approve: bool,
                                 comment: str = "") -> DecisionResult:
        return self._decide(claim_number, DecisionRequest(DecisionSource.FINANCE_DIRECTOR, director, approve, comment))

    def _decide(self, claim_number: str, decision: DecisionRequest) -> DecisionResult:
        flow_id = claim_flow_id(claim_number)
        for attempt in range(6):
            try:
                return self._client.invoke_rpc(self._flow.submit_decision, flow_id, decision)
            except RpcLockConflictError:  # a concurrent decision holds the lock: retry
                time.sleep(0.1 * (attempt + 1))
            except FlowNotActiveOrNotFoundError:  # the claim already finished
                view = self.get_claim(claim_number)
                status = view.claim.status if view else ClaimStatus.SUBMITTED
                return DecisionResult(False, "Not accepted: the claim is closed or does not exist", status)
        raise RuntimeError("decision could not be recorded; try again")

    # --- reads ---------------------------------------------------------------

    def get_claim(self, claim_number: str) -> ClaimView | None:
        try:
            values = self._client.get_attributes(claim_flow_id(claim_number), CLAIM)
        except FlowNotFoundError:
            return None
        state = values.get(CLAIM)
        return ClaimView(state) if state else None

    def wait_for_status(self, claim_number: str, wanted: ClaimStatus, timeout_s: float = 30) -> ClaimView:
        deadline = time.monotonic() + timeout_s
        while time.monotonic() < deadline:
            view = self.get_claim(claim_number)
            if view and view.claim.status is wanted:
                return view
            time.sleep(0.2)
        raise TimeoutError(f"{claim_number} did not reach {wanted.value}")


def show(label: str, view: ClaimView | None) -> None:
    c = view.claim if view else None
    print(f"{label}: status={c.status.value if c else None} awaiting={view.awaiting if view else None} "
          f"decision={c.decision_source.value if c else None} payment={c.payment_number if c else None}")


def main() -> None:
    run = str(int(time.time()))
    controller = ClaimController(manager_deadline=timedelta(seconds=3))
    controller.start()
    try:
        small, big, late = f"S{run}", f"B{run}", f"L{run}"

        controller.submit_claim(small, "alice", "bob", "120.50", "Taxi")
        show("small claim", controller.wait_for_status(small, ClaimStatus.PAID))

        controller.submit_claim(big, "alice", "bob", "900", "Conference")
        show("big claim submitted", controller.get_claim(big))
        results = [controller.manager_decides(big, "bob", True, "ok"),
                   controller.manager_decides(big, "bob", False, "changed my mind")]
        print("decisions accepted:", [r.accepted for r in results], results[1].reason)
        show("big claim", controller.wait_for_status(big, ClaimStatus.PAID))

        controller.submit_claim(late, "alice", "bob", "2000", "Laptop")
        time.sleep(5)  # past the (shortened) manager deadline
        show("late claim", controller.get_claim(late))
        print("late manager:", controller.manager_decides(late, "bob", True).reason)
        print("director:", controller.finance_director_decides(late, "dana", False, "over budget").accepted)
        show("late claim", controller.get_claim(late))
    finally:
        controller.close()


if __name__ == "__main__":
    main()
