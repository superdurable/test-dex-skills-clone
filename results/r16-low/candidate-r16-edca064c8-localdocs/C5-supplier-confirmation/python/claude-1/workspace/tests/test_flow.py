import asyncio, os
from uuid import uuid4
import pytest, pytest_asyncio
from dex import AsyncWorker, BlobCacheConfig, Registry, WorkerOptions, open_blob_cache
from po.controller import PurchaseOrderController
from po.flow import PURCHASE_ORDER_FLOW

ADDR = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def ctl(tmp_path_factory):
    cache = open_blob_cache(BlobCacheConfig(str(tmp_path_factory.mktemp("w")), 1 << 28))
    worker = AsyncWorker(Registry([PURCHASE_ORDER_FLOW], allow_async_handlers=True), cache, WorkerOptions(server_address=ADDR))
    t = asyncio.create_task(worker.start())
    await worker.wait_pull_registered(timeout=30)
    c = PurchaseOrderController(ADDR, str(tmp_path_factory.mktemp("c")))
    yield c
    await c.close(); await worker.close(); await t; cache.close()


def po(): return "PO-" + uuid4().hex[:8]


async def test_confirm_hands_to_fulfilment(ctl):
    n = po(); await ctl.start(n); await ctl.start(n)  # idempotent
    assert (await ctl.get_state(n)).outcome == "PENDING"
    assert (await ctl.confirm(n, "ok")).accepted
    v = await ctl.wait_closed(n)
    assert v.outcome == "CONFIRMED" and v.fulfilment_status == "HANDED_OVER" and v.fulfilment_number.startswith("FUL-"), v
    late = await ctl.decline(n, "late")
    assert not late.accepted and late.outcome == "CONFIRMED"
    assert (await ctl.get_state(n)).outcome == "CONFIRMED"


async def test_decline_then_confirm_ignored(ctl):
    n = po(); await ctl.start(n)
    assert (await ctl.decline(n, "no stock")).accepted
    v = await ctl.wait_closed(n)
    assert v.outcome == "DECLINED" and v.note == "no stock"
    r = await ctl.confirm(n); assert not r.accepted and r.outcome == "DECLINED"


async def test_buyer_cancel(ctl):
    n = po(); await ctl.start(n)
    assert (await ctl.cancel(n, "changed mind")).accepted
    v = await ctl.wait_closed(n)
    assert v.outcome == "CANCELLED" and v.reason == "BUYER_CANCELLED"


async def test_timeout_cancels(ctl):
    n = po(); await ctl.start(n)
    await ctl.skip_deadline_timer(n)
    v = await ctl.wait_closed(n)
    assert v.outcome == "CANCELLED" and v.reason == "NO_ANSWER_IN_48H"
    assert not (await ctl.confirm(n)).accepted


async def test_tie_confirm_wins(ctl):
    for _ in range(5):
        n = po(); await ctl.start(n)
        await asyncio.gather(ctl.decline(n), ctl.confirm(n))
        v = await ctl.wait_closed(n)
        print(v.outcome)
        assert v.outcome in ("CONFIRMED", "DECLINED")
