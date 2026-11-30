"""Minimal controller: starts claims, triggers every user action, reads state.

Run the Dex server first (`dexcli dev`), then `python controller.py` for a demo.
"""

import asyncio
import tempfile
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    IdReusePolicy, RpcLockConflictError, StartFlowOptions,
)

from expense_claims.app import ExpenseClaimApp
from expense_claims.flow import (
    CLAIM, DECIDER_FINANCE_DIRECTOR, DECIDER_MANAGER, DECISION, PAYMENT_NUMBER,
    PENDING_FINANCE_DIRECTOR, PENDING_MANAGER, STATUS, ClaimDecision,
    ClaimSubmission, DecisionOutcome,
)

FINANCE_DIRECTOR_ID = "finance-director"  # trusted configuration


class DuplicateClaimError(Exception):
    pass


class UnknownClaimError(Exception):
    pass


@dataclass(frozen=True)
class ClaimState:
    claim_number: str
    status: str  # SUBMITTED, PENDING_MANAGER, PENDING_FINANCE_DIRECTOR, APPROVED, REJECTED, PAID
    awaiting_decision_from: str | None
    decided_by: str | None
    decision_comment: str | None
    payment_number: str | None


def flow_id_for(claim_number: str) -> str:
    return f"expense-claim-{claim_number}"


class ExpenseClaimController:
    def __init__(self, app: ExpenseClaimApp):
        self.app = app

    async def submit_claim(self, claim: ClaimSubmission) -> None:
        options = StartFlowOptions(
            request_id=f"submit-{claim.claim_number}",
            ignore_already_started=True,  # a retry of the same submission is a no-op
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        try:
            await self.app.client.start_flow(
                self.app.flow, flow_id_for(claim.claim_number), claim, options
            )
        except FlowAlreadyStartedError as error:
            raise DuplicateClaimError(claim.claim_number) from error

    async def manager_decide(
        self, claim_number: str, manager_id: str, approve: bool, comment: str | None = None
    ) -> DecisionOutcome:
        return await self._decide(
            claim_number, ClaimDecision(DECIDER_MANAGER, manager_id, approve, comment)
        )

    async def finance_director_decide(
        self, claim_number: str, director_id: str, approve: bool, comment: str | None = None
    ) -> DecisionOutcome:
        if director_id != FINANCE_DIRECTOR_ID:
            raise PermissionError("not the finance director")
        return await self._decide(
            claim_number, ClaimDecision(DECIDER_FINANCE_DIRECTOR, director_id, approve, comment)
        )

    async def retry_reimbursement(self, claim_number: str) -> None:
        await self.app.client.invoke_rpc(
            self.app.flow.retry_reimbursement, flow_id_for(claim_number)
        )

    async def _decide(self, claim_number: str, decision: ClaimDecision) -> DecisionOutcome:
        delay = 0.05
        for attempt in range(6):
            try:
                result = await self.app.client.invoke_rpc(
                    self.app.flow.decide_claim, flow_id_for(claim_number), decision
                )
                return result
            except RpcLockConflictError:
                if attempt == 5:
                    raise
                await asyncio.sleep(delay)
                delay *= 2
            except FlowNotFoundError as error:
                raise UnknownClaimError(claim_number) from error
            except FlowNotActiveOrNotFoundError:
                return DecisionOutcome(False, "claim is closed", "")
        raise AssertionError("unreachable")

    async def get_claim_state(self, claim_number: str) -> ClaimState:
        try:
            values = await self.app.client.get_attributes(
                flow_id_for(claim_number), CLAIM, STATUS, DECISION, PAYMENT_NUMBER
            )
        except FlowNotFoundError as error:
            raise UnknownClaimError(claim_number) from error
        claim = values.get(CLAIM)
        status = values.get(STATUS) or "SUBMITTED"
        decision = values.get(DECISION)
        awaiting = None
        if status == PENDING_MANAGER and claim is not None:
            awaiting = f"manager {claim.manager}"
        elif status == PENDING_FINANCE_DIRECTOR:
            awaiting = "finance director"
        return ClaimState(
            claim_number=claim_number,
            status=status,
            awaiting_decision_from=awaiting,
            decided_by=decision.decided_by if decision else None,
            decision_comment=decision.comment if decision else None,
            payment_number=values.get(PAYMENT_NUMBER),
        )


async def demo() -> None:
    import uuid

    app = ExpenseClaimApp("127.0.0.1:8801", tempfile.mkdtemp(prefix="expense-blobs-"))
    worker_task = asyncio.create_task(app.worker.start())
    controller = ExpenseClaimController(app)
    run = uuid.uuid4().hex[:8]
    try:
        await app.worker.wait_pull_registered(timeout=30)

        async def settle(number: str, want: str) -> ClaimState:
            for _ in range(100):
                state = await controller.get_claim_state(number)
                if state.status == want:
                    return state
                await asyncio.sleep(0.2)
            raise TimeoutError(f"{number} never reached {want}")

        small = f"C-small-{run}"
        await controller.submit_claim(ClaimSubmission(small, "alice", "bob", 12_000, "Taxi"))
        print("small  ->", await settle(small, "PAID"))

        big = f"C-big-{run}"
        await controller.submit_claim(ClaimSubmission(big, "alice", "bob", 90_000, "Conference"))
        print("big    ->", await settle(big, PENDING_MANAGER))
        print("manager approve ->", await controller.manager_decide(big, "bob", True, "ok"))
        print("manager again   ->", await controller.manager_decide(big, "bob", False))
        print("big    ->", await settle(big, "PAID"))

        esc = f"C-esc-{run}"
        await controller.submit_claim(ClaimSubmission(esc, "alice", "bob", 70_000, "Laptop"))
        await settle(esc, PENDING_MANAGER)
        from dex import StepExecutionId, TimerId
        from expense_claims.flow import MANAGER_DEADLINE_TIMER_ID
        await app.client.skip_timer(
            flow_id_for(esc), StepExecutionId("AwaitManagerDecision"), TimerId(MANAGER_DEADLINE_TIMER_ID)
        )
        print("escalated ->", await settle(esc, PENDING_FINANCE_DIRECTOR))
        print("late manager    ->", await controller.manager_decide(esc, "bob", True))
        print("director reject ->", await controller.finance_director_decide(esc, FINANCE_DIRECTOR_ID, False, "no"))
        print("esc    ->", await settle(esc, "REJECTED"))
    finally:
        await app.close()
        await worker_task


if __name__ == "__main__":
    asyncio.run(demo())
