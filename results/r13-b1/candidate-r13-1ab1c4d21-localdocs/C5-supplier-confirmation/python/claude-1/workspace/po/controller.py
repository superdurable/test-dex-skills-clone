"""Minimal controller: start a PO, answer/cancel it, read state.

CLI:  python -m po.controller start PO-1 [answer_window_seconds]
      python -m po.controller confirm|decline|cancel PO-1 [note]
      python -m po.controller state PO-1
"""
import asyncio
import os
import sys
from dataclasses import asdict, dataclass

from dex import (
    AsyncClient, ClientOptions, FlowAlreadyStartedError, FlowClosingError,
    FlowNotActiveOrNotFoundError, RpcLockConflictError, StartFlowOptions,
)

from .app import PURCHASE_ORDER_FLOW as FLOW, SERVER_ADDRESS, build
from .flow import (
    ANSWER_WINDOW_SECONDS, FULFILMENT_NUMBER, FULFILMENT_STATUS, OUTCOME, OUTCOME_NOTE,
    OUTCOME_REASON, Answer, PurchaseOrderRequest,
)


@dataclass
class PurchaseOrderState:
    purchase_order_number: str
    status: str  # waiting | confirmed | declined | cancelled
    final: bool  # outcome decided
    note: str = ""
    reason: str = ""
    fulfilment_status: str = ""
    fulfilment_number: str = ""


@dataclass
class AnswerResult:
    accepted: bool
    status: str  # outcome after the call (waiting if still undecided)


class PurchaseOrderController:
    def __init__(self, fulfilment_url: str | None = None) -> None:
        registry, self._cache = build()
        self.client = AsyncClient(registry, self._cache, ClientOptions(server_address=SERVER_ADDRESS))
        self.fulfilment_url = fulfilment_url or os.environ["DEX_TEST_SERVICES_URL"]

    async def close(self) -> None:
        await self.client.close()
        self._cache.close()

    async def place(self, po_number: str, answer_window_seconds: int = ANSWER_WINDOW_SECONDS) -> bool:
        """Start the process. Idempotent per PO number: returns False if it already exists."""
        try:
            await self.client.start_flow(
                FLOW, po_number,
                PurchaseOrderRequest(po_number, self.fulfilment_url, answer_window_seconds),
                StartFlowOptions(request_id=f"place-{po_number}", ignore_already_started=True),
            )
            return True
        except FlowAlreadyStartedError:
            return False

    async def state(self, po_number: str) -> PurchaseOrderState:
        v = await self.client.get_attributes(
            po_number, OUTCOME, OUTCOME_NOTE, OUTCOME_REASON, FULFILMENT_STATUS, FULFILMENT_NUMBER)
        outcome = v.get(OUTCOME, "") or ""
        return PurchaseOrderState(
            po_number, outcome or "waiting", bool(outcome), v.get(OUTCOME_NOTE, "") or "",
            v.get(OUTCOME_REASON, "") or "", v.get(FULFILMENT_STATUS, "") or "",
            v.get(FULFILMENT_NUMBER, "") or "")

    async def _answer(self, method, po_number: str, note: str) -> AnswerResult:
        for attempt in range(8):
            try:
                reply = await self.client.invoke_rpc(method, po_number, Answer(note))
                return AnswerResult(reply.accepted, "waiting" if reply.accepted else reply.outcome)
            except RpcLockConflictError:
                await asyncio.sleep(0.1 * (attempt + 1))
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                # Run closed: too late. The outcome stays readable.
                return AnswerResult(False, (await self.state(po_number)).status)
        raise RuntimeError("purchase order busy, try again")

    async def confirm(self, po_number: str, note: str = "") -> AnswerResult:
        return await self._answer(FLOW.confirm_purchase_order, po_number, note)

    async def decline(self, po_number: str, note: str = "") -> AnswerResult:
        return await self._answer(FLOW.decline_purchase_order, po_number, note)

    async def cancel(self, po_number: str, note: str = "") -> AnswerResult:
        return await self._answer(FLOW.cancel_purchase_order, po_number, note)

    async def wait_final(self, po_number: str, timeout: float = 30) -> PurchaseOrderState:
        end = asyncio.get_running_loop().time() + timeout
        while True:
            s = await self.state(po_number)
            if s.final or asyncio.get_running_loop().time() > end:
                return s
            await asyncio.sleep(0.2)


async def _cli(argv: list[str]) -> None:
    c = PurchaseOrderController()
    try:
        cmd, po = argv[0], argv[1]
        rest = argv[2:]
        if cmd == "start":
            print(await c.place(po, int(rest[0]) if rest else ANSWER_WINDOW_SECONDS))
        elif cmd in ("confirm", "decline", "cancel"):
            print(asdict(await getattr(c, cmd)(po, rest[0] if rest else "")))
        elif cmd == "state":
            print(asdict(await c.state(po)))
        else:
            raise SystemExit(__doc__)
    finally:
        await c.close()


if __name__ == "__main__":
    asyncio.run(_cli(sys.argv[1:]))
