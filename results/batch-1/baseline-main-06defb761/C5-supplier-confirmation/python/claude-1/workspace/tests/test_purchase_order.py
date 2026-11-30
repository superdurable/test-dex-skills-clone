import asyncio
from collections.abc import AsyncIterator
from datetime import timedelta
from uuid import uuid4

import pytest
import pytest_asyncio

from purchase_orders.app import running_application
from purchase_orders.controller import PurchaseOrderController
from purchase_orders.services import submit_to_fulfilment
from purchase_orders.flow import PurchaseOrderFlow, PurchaseOrderRequest

import os

SERVER = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
WAIT = timedelta(seconds=30)
SHORT_DEADLINE = timedelta(seconds=3)


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def controller(tmp_path_factory) -> AsyncIterator[PurchaseOrderController]:
    # A short deadline stands in for 48 hours; the process is otherwise identical.
    calls: list[str] = []
    flow = PurchaseOrderFlow(
        answer_deadline=SHORT_DEADLINE,
        submit=lambda po, supplier: (calls.append(po), submit_to_fulfilment(po, supplier))[1],
    )
    async with running_application(SERVER, flow, str(tmp_path_factory.mktemp("cache"))) as c:
        c.fulfilment_calls = calls  # type: ignore[attr-defined]
        yield c


def new_request() -> PurchaseOrderRequest:
    return PurchaseOrderRequest(f"po-{uuid4().hex}", "supplier-1", "buyer-1")


async def test_confirm_hands_to_fulfilment_and_late_answers_change_nothing(controller):
    req = new_request()
    await controller.place_purchase_order(req)
    assert (await controller.get_state(req.purchase_order_id)).is_waiting_for_answer
    assert (await controller.confirm(req.purchase_order_id, "ok")).accepted
    assert await controller.wait_for_close(req.purchase_order_id, WAIT) == "confirmed"
    assert not (await controller.decline(req.purchase_order_id, "late")).accepted
    state = await controller.get_state(req.purchase_order_id)
    assert state.outcome.outcome == "confirmed" and state.fulfilment_reference == "FULFIL-0001"
    assert controller.fulfilment_calls.count(req.purchase_order_id) == 1


async def test_decline_closes(controller):
    req = new_request()
    await controller.place_purchase_order(req)
    assert (await controller.decline(req.purchase_order_id, "no stock")).accepted
    assert await controller.wait_for_close(req.purchase_order_id, WAIT) == "declined"
    assert not (await controller.confirm(req.purchase_order_id, "late")).accepted
    state = await controller.get_state(req.purchase_order_id)
    assert state.outcome.outcome == "declined" and state.fulfilment_reference is None


async def test_timeout_cancels_and_late_confirmation_is_ignored(controller):
    req = new_request()
    await controller.place_purchase_order(req)
    assert await controller.wait_for_close(req.purchase_order_id, WAIT) == "cancelled"
    assert not (await controller.confirm(req.purchase_order_id, "late")).accepted
    state = await controller.get_state(req.purchase_order_id)
    assert state.outcome.outcome == "cancelled" and state.outcome.cancel_reason == "supplier_timeout"
    assert req.purchase_order_id not in controller.fulfilment_calls


async def test_buyer_cancel_is_immediate_and_blocks_answers(controller):
    req = new_request()
    await controller.place_purchase_order(req)
    assert (await controller.cancel(req.purchase_order_id, "buyer-1", "sourced elsewhere")).accepted
    state = await controller.get_state(req.purchase_order_id)
    assert state.outcome.outcome == "cancelled" and state.outcome.cancel_reason == "buyer_cancelled"
    assert not (await controller.confirm(req.purchase_order_id, "late")).accepted
    assert await controller.wait_for_close(req.purchase_order_id, WAIT) == "cancelled"


async def test_buyer_cannot_cancel_after_confirmation(controller):
    req = new_request()
    await controller.place_purchase_order(req)
    await controller.confirm(req.purchase_order_id, "ok")
    assert not (await controller.cancel(req.purchase_order_id, "buyer-1")).accepted
    assert await controller.wait_for_close(req.purchase_order_id, WAIT) == "confirmed"


async def test_concurrent_confirm_and_decline_yield_one_outcome(controller):
    req = new_request()
    await controller.place_purchase_order(req)
    a, b = await asyncio.gather(
        controller.confirm(req.purchase_order_id, "c"), controller.decline(req.purchase_order_id, "d"))
    assert a.accepted != b.accepted
    final = await controller.wait_for_close(req.purchase_order_id, WAIT)
    assert final == (await controller.get_state(req.purchase_order_id)).outcome.outcome
