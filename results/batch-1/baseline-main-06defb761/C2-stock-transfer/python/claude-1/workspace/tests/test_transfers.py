"""Integration tests against a real `dexcli dev` (see conftest for address)."""

import asyncio
import os
from datetime import timedelta
from uuid import uuid4

import pytest

from transfers.app import running_transfers
from transfers.flow import TransferPolicy, TransferRequest
from transfers.warehouse import FixedWarehouseService, StockChange, WarehouseUnavailable

ADDRESS = os.environ.get("DEX_SERVER", "127.0.0.1:18801")
FAST = TransferPolicy(
    attempt_timeout=timedelta(seconds=5),
    stage_retry_window=timedelta(seconds=6),
    reversal_attempt_timeout=timedelta(seconds=5),
    reversal_retry_window=timedelta(seconds=8),
    first_retry=timedelta(seconds=1),
    longest_retry=timedelta(seconds=1),
)


class FakeWarehouse(FixedWarehouseService):
    """Idempotent by reference; can be told to be down or to time out after applying."""

    def __init__(self, stock: int = 100) -> None:
        self.stock = {"S": stock, "D": 0}
        self.ledger: dict[str, set[str]] = {"S": set(), "D": set()}
        self.applied: dict[str, tuple[str, int]] = {}
        self.calls: list[str] = []
        self.down_for: dict[str, int] = {}  # operation name -> failing calls left (999 = forever)
        self.timeout_after_apply_once: set[str] = set()
        self.reversed: set[str] = set()

    def _maybe_down(self, op: str) -> None:
        if self.down_for.get(op, 0) > 0:
            self.down_for[op] -= 1
            raise WarehouseUnavailable(op)

    async def get_stock(self, warehouse, product):
        self.calls.append("get_stock")
        self._maybe_down("get_stock")
        return self.stock[warehouse]

    async def write_ledger_note(self, warehouse, reference, text):
        self.calls.append(reference)
        self._maybe_down(reference)
        if reference not in self.reversed:
            self.ledger[warehouse].add(reference)
        if reference in self.timeout_after_apply_once:
            self.timeout_after_apply_once.discard(reference)
            raise WarehouseUnavailable("timeout after apply")

    async def change_stock(self, warehouse, product, delta, reference):
        self.calls.append(reference)
        self._maybe_down(reference)
        if reference not in self.applied and reference not in self.reversed:
            self.applied[reference] = (warehouse, delta)
            self.stock[warehouse] += delta
        if reference in self.timeout_after_apply_once:
            self.timeout_after_apply_once.discard(reference)
            raise WarehouseUnavailable("timeout after apply")
        return StockChange(applied=True)

    async def reverse_operation(self, warehouse, original_reference, reference):
        self.calls.append(reference)
        self._maybe_down(reference)
        if reference in self.reversed:
            return
        self.reversed.add(reference)
        self.reversed.add(original_reference)  # never applies later either
        self.ledger[warehouse].discard(original_reference)
        if original_reference in self.applied:
            wh, delta = self.applied.pop(original_reference)
            self.stock[wh] -= delta


def request(quantity: int = 10) -> TransferRequest:
    return TransferRequest(f"t{uuid4().hex[:8]}", "widget", "S", "D", quantity, "note")


async def settled(controller, transfer_id, timeout=60):
    for _ in range(timeout * 4):
        state = await controller.get_transfer_state(transfer_id)
        if state and state.status != "in_progress":
            return state
        await asyncio.sleep(0.25)
    raise AssertionError("transfer did not settle")


@pytest.fixture
async def fake():
    return FakeWarehouse()


async def run(fake, req):
    async with running_transfers(ADDRESS, fake, FAST) as controller:
        assert await controller.get_transfer_state(req.transfer_id) is None
        await controller.start_transfer(req)
        await controller.start_transfer(req)  # repeated start is one transfer
        return await settled(controller, req.transfer_id)


async def test_completes_even_with_timeout_after_apply():
    fake = FakeWarehouse()
    req = request()
    fake.timeout_after_apply_once = {f"{req.transfer_id}:remove_units", f"{req.transfer_id}:add_units"}
    state = await run(fake, req)
    assert state.status == "completed"
    assert fake.stock == {"S": 90, "D": 10}  # applied once despite retries
    assert len(state.stages_done) == 4


async def test_refused_changes_nothing():
    fake = FakeWarehouse(stock=5)
    state = await run(fake, request(10))
    assert state.status == "refused"
    assert fake.stock == {"S": 5, "D": 0} and not fake.ledger["S"]


async def test_outage_at_last_stage_reverses_everything():
    fake = FakeWarehouse()
    req = request()
    fake.down_for[f"{req.transfer_id}:add_units"] = 999
    state = await run(fake, req)
    assert state.status == "failed"
    assert fake.stock == {"S": 100, "D": 0}
    assert not fake.ledger["S"] and not fake.ledger["D"]


async def test_outage_after_unseen_apply_still_reversed():
    fake = FakeWarehouse()
    req = request()
    # remove applies but its answer is always lost, then the system stays down
    fake.timeout_after_apply_once = {f"{req.transfer_id}:remove_units"}
    fake.down_for[f"{req.transfer_id}:remove_units"] = 0
    orig = fake.change_stock

    async def lossy(warehouse, product, delta, reference):
        await orig(warehouse, product, delta, reference)
        if reference.endswith("remove_units"):
            raise WarehouseUnavailable("lost answer")
        return StockChange(applied=True)

    fake.change_stock = lossy
    state = await run(fake, req)
    assert state.status == "failed"
    assert fake.stock == {"S": 100, "D": 0} and not fake.ledger["S"]


async def test_reversal_retries_through_outage():
    fake = FakeWarehouse()
    req = request()
    fake.down_for[f"{req.transfer_id}:add_units"] = 999
    fake.down_for[f"{req.transfer_id}:dispatch_note:reverse"] = 2
    state = await run(fake, req)
    assert state.status == "failed"
    assert fake.stock == {"S": 100, "D": 0} and not fake.ledger["S"]


async def test_check_unavailable_fails_without_changes():
    fake = FakeWarehouse()
    fake.down_for["get_stock"] = 999
    state = await run(fake, request())
    assert state.status == "failed"
    assert fake.stock == {"S": 100, "D": 0}
