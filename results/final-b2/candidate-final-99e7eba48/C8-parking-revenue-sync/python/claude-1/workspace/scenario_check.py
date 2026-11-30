"""End-to-end check against a local `dexcli dev` server (127.0.0.1:8801)."""
import asyncio, uuid
from controller import Controller
from meter_sync.app import build
from meter_sync.services import TreasuryLedger


async def until(controller, agreement, predicate, what):
    for _ in range(60):
        s = await controller.status(agreement)
        if s and predicate(s):
            return s
        await asyncio.sleep(0.5)
    raise AssertionError(f"timeout waiting for {what}: {s}")


async def main():
    ledger = TreasuryLedger({2})
    flow, worker, client = build(ledger=ledger)
    c = Controller(flow, client)
    task = asyncio.create_task(worker.start())
    await worker.wait_pull_registered(timeout=30)
    a = uuid.uuid4().hex[:8]
    try:
        await c.start(a, 4); await c.start(a, 4)  # repeated start is harmless
        await until(c, a, lambda s: True, "start")
        print(await c.export_now(a)); await until(c, a, lambda s: s.booked == 1, "export 1")
        print(await c.export_now(a))
        s = await until(c, a, lambda s: s.failed_awaiting_decision, "export 2 failure (3 tries)")
        print("failed:", s.failed_awaiting_decision)
        print(await c.skip_next_export(a)); await until(c, a, lambda s: s.skipped == 1, "skip")
        print(await c.export_now(a))
        s = await until(c, a, lambda s: s.booked == 2, "export 4")
        assert not s.finished and s.slots_reached == 4, s
        try:
            await c.export_now(a); raise SystemExit("should reject")
        except Exception as e:
            print("rejected extra command:", type(e).__name__)
        ledger.rejected_exports.clear()
        print(await c.retry_failed_export(a, 2))
        s = await until(c, a, lambda s: s.finished, "finish")
        print(s)
        assert s.booked == 3 and s.skipped == 1 and not s.failed_awaiting_decision
        assert len(ledger.booked) == 3
        print("OK")
    finally:
        await worker.close(); await task

asyncio.run(main())
