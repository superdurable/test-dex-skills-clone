"""Minimal controller: starts the Flow, triggers each user action, reads state."""
import asyncio
from dataclasses import dataclass
from datetime import timedelta
from decimal import Decimal

from dex import (
    AsyncClient, FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    IdReusePolicy, RpcLockConflictError, StartFlowOptions,
)

from .flow import CLAIM, CLAIM_STATE, FINANCE_DIRECTOR, ExpenseClaimFlow
from .models import ClaimRequest, ClaimState, DecisionRequest, DecisionResult, Role, initial_state


class ClaimNumberInUseError(Exception):
    """The claim number belongs to a different, already started claim."""


class ClaimNotFoundError(Exception):
    pass


@dataclass(frozen=True)
class ClaimView:
    claim: ClaimRequest
    status: str
    awaiting: str  # who has to decide now: "manager", "finance_director", or ""
    decided_by: str
    comment: str
    payment_number: str  # set once paid

    def state(self) -> ClaimState:
        return ClaimState(self.status, self.awaiting, self.decided_by, self.comment, self.payment_number)


def flow_id_for(claim_number: str) -> str:
    return f"expense-claim-{claim_number}"


def dollars_to_cents(amount_usd: str | Decimal) -> int:
    return int((Decimal(amount_usd) * 100).to_integral_exact())


class ClaimController:
    def __init__(self, client: AsyncClient, flow: ExpenseClaimFlow) -> None:
        self._client = client
        self._flow = flow

    async def submit_claim(self, claim: ClaimRequest) -> str:
        """Start the claim. Safe to repeat for the same claim; returns the Flow ID."""
        options = (
            StartFlowOptions(
                request_id=f"submit-{claim.claim_number}",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
            ).with_attribute(CLAIM, claim).with_attribute(CLAIM_STATE, initial_state(claim))
        )
        flow_id = flow_id_for(claim.claim_number)
        try:
            await self._client.start_flow(self._flow, flow_id, claim, options)
        except FlowAlreadyStartedError as error:
            raise ClaimNumberInUseError(claim.claim_number) from error
        return flow_id

    async def manager_decides(
        self, claim_number: str, manager: str, approve: bool, comment: str = ""
    ) -> DecisionResult:
        return await self._decide(claim_number, DecisionRequest(manager, Role.MANAGER.value, approve, comment))

    async def finance_director_decides(
        self, claim_number: str, approve: bool, comment: str = "", director: str = FINANCE_DIRECTOR
    ) -> DecisionResult:
        return await self._decide(
            claim_number, DecisionRequest(director, Role.FINANCE_DIRECTOR.value, approve, comment))

    async def _decide(self, claim_number: str, request: DecisionRequest) -> DecisionResult:
        flow_id = flow_id_for(claim_number)
        for attempt in range(5):
            try:
                return await self._client.invoke_rpc(self._flow.decide_claim, flow_id, request)
            except RpcLockConflictError:
                # Someone else is deciding at this moment. Retry: we will then see
                # their committed decision and be told ours was not accepted.
                await asyncio.sleep(0.1 * 2**attempt)
            except FlowNotFoundError as error:
                raise ClaimNotFoundError(claim_number) from error
            except FlowNotActiveOrNotFoundError:
                # The run has closed (rejected, or paid): nothing left to decide.
                state = (await self.get_claim(claim_number)).state()
                return DecisionResult(False, "claim is no longer awaiting a decision", state)
        raise TimeoutError("decision could not be recorded; try again")

    async def get_claim(self, claim_number: str) -> "ClaimView":
        try:
            values = await self._client.get_attributes(flow_id_for(claim_number), CLAIM, CLAIM_STATE)
        except FlowNotFoundError as error:
            raise ClaimNotFoundError(claim_number) from error
        claim, state = values[CLAIM], values[CLAIM_STATE]
        return ClaimView(claim, state.status, state.pending_decider, state.decided_by,
                         state.comment, state.payment_number)

    async def wait_until_closed(self, claim_number: str, timeout: timedelta) -> None:
        await self._client.wait_for_flow(flow_id_for(claim_number), timeout)
