"""Minimal controller: starts the process, triggers every user action, reads state."""
import asyncio
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy,
    RpcLockConflictError, StartFlowOptions,
)

from .flow import (
    FULFILMENT_REFERENCE, OUTCOME, AnswerResult, BuyerCancellation, OutcomeRecord,
    PurchaseOrderFlow, PurchaseOrderRequest, SupplierAnswer,
)


@dataclass(frozen=True)
class PurchaseOrderState:
    """What suppliers and buyers read. outcome is None while still waiting."""
    outcome: OutcomeRecord | None
    fulfilment_reference: str | None

    @property
    def is_waiting_for_answer(self) -> bool:
        return self.outcome is None


class PurchaseOrderController:
    def __init__(self, client: AsyncClient, flow: PurchaseOrderFlow) -> None:
        self._client = client
        self._flow = flow

    @staticmethod
    def flow_id(purchase_order_id: str) -> str:
        return f"purchase-order-{purchase_order_id}"

    async def place_purchase_order(self, request: PurchaseOrderRequest) -> str:
        """Start the process. Safe to repeat for the same purchase order."""
        options = StartFlowOptions(
            request_id=f"place-{request.purchase_order_id}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        return await self._client.start_flow(
            self._flow, self.flow_id(request.purchase_order_id), request, options)

    async def confirm(self, purchase_order_id: str, note: str) -> AnswerResult:
        return await self._act(purchase_order_id, lambda fid: self._client.invoke_rpc(
            self._flow.confirm_purchase_order, fid, SupplierAnswer(note)))

    async def decline(self, purchase_order_id: str, note: str) -> AnswerResult:
        return await self._act(purchase_order_id, lambda fid: self._client.invoke_rpc(
            self._flow.decline_purchase_order, fid, SupplierAnswer(note)))

    async def cancel(self, purchase_order_id: str, buyer_id: str, note: str = "") -> AnswerResult:
        return await self._act(purchase_order_id, lambda fid: self._client.invoke_rpc(
            self._flow.cancel_purchase_order, fid, BuyerCancellation(buyer_id, note)))

    async def _act(
        self, purchase_order_id: str, call: Callable[[str], Awaitable[AnswerResult]]
    ) -> AnswerResult:
        """Run an answer RPC. Lock contention is retried with bounded backoff. If the
        Flow has already closed, the answer is late: report the retained outcome."""
        flow_id = self.flow_id(purchase_order_id)
        for attempt in range(8):
            try:
                return await call(flow_id)
            except RpcLockConflictError:
                await asyncio.sleep(0.05 * 2 ** attempt)
            except FlowNotActiveOrNotFoundError:
                state = await self.get_state(purchase_order_id)
                if state is None:
                    raise
                return AnswerResult(accepted=False, outcome=state.outcome)
        raise TimeoutError(f"purchase order {purchase_order_id} is busy; retry")

    async def get_state(self, purchase_order_id: str) -> PurchaseOrderState | None:
        """Readable while waiting and after close. None if the purchase order is unknown."""
        try:
            values = await self._client.get_attributes(
                self.flow_id(purchase_order_id), OUTCOME, FULFILMENT_REFERENCE)
        except FlowNotFoundError:
            return None
        return PurchaseOrderState(values.get(OUTCOME), values.get(FULFILMENT_REFERENCE))

    async def wait_for_close(self, purchase_order_id: str, timeout: timedelta) -> str | None:
        """Wait for the process to finish; returns the outcome string."""
        result = await self._client.wait_for_flow(self.flow_id(purchase_order_id), timeout)
        return result.single_output(str)
