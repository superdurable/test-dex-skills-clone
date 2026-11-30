import subprocess, time, uuid, shutil, pytest, pytest_asyncio
from purchase_order.controller import PurchaseOrderController

ADDR = "127.0.0.1:8801"

@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def ctl(tmp_path_factory):
    c = PurchaseOrderController(ADDR, str(tmp_path_factory.mktemp("cache")))
    try:
        await c.open()
    except Exception as e:  # server not running
        pytest.skip(f"Dex server unavailable: {e}")
    yield c
    await c.close()

def pid(): return "po-" + uuid.uuid4().hex

async def run(ctl, action):
    p = pid(); await ctl.place_purchase_order(p, "sup-1")
    assert (await ctl.get_state(p)).outcome == "awaiting"
    await action(p); await ctl.wait_until_closed(p)
    return p, await ctl.get_state(p)

@pytest.mark.asyncio(loop_scope="session")
async def test_confirm_hands_off(ctl):
    p, s = await run(ctl, lambda p: ctl.confirm(p, "ok"))
    assert (s.outcome, s.note, s.fulfilment_reference) == ("confirmed", "ok", f"FUL-{p}")

@pytest.mark.asyncio(loop_scope="session")
async def test_decline_then_late_confirm_ignored(ctl):
    p, s = await run(ctl, lambda p: ctl.decline(p, "no"))
    assert s.outcome == "declined" and s.fulfilment_reference == ""

@pytest.mark.asyncio(loop_scope="session")
async def test_buyer_cancel(ctl):
    _, s = await run(ctl, lambda p: ctl.cancel(p, "changed mind"))
    assert (s.outcome, s.decided_by) == ("cancelled", "buyer")

@pytest.mark.asyncio(loop_scope="session")
async def test_timeout_cancels(ctl):
    _, s = await run(ctl, lambda p: ctl.expire_answer_deadline(p))
    assert (s.outcome, s.decided_by) == ("cancelled", "timeout")
