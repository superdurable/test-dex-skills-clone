"""End-to-end check against a real `dexcli dev` server (127.0.0.1:8801). Run: python tests_e2e.py"""
import asyncio
import time
from uuid import uuid4

from dex import DexServiceError, AsyncWorker, StepExecutionId, TimerId, WorkerOptions, open_blob_cache, BlobCacheConfig
import app
import flow as f


async def until(coro_fn, pred, timeout=30):
    end = time.monotonic() + timeout
    while True:
        v = await coro_fn()
        if pred(v):
            return v
        assert time.monotonic() < end, f"timeout, last={v}"
        await asyncio.sleep(0.3)


async def skip_current(client, rx, step, n):
    for _ in range(40):  # the next wait may not be committed yet
        try:
            await client.skip_timer(app.flow_id_for(rx), StepExecutionId(step, n), TimerId(condition_index=0))
            return
        except DexServiceError:
            await asyncio.sleep(0.25)
    raise AssertionError("timer never became skippable")


async def main():
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache-test", 1 << 28))
    worker = AsyncWorker(app.REGISTRY, cache, WorkerOptions(server_address=app.SERVER_ADDRESS))
    wt = asyncio.create_task(worker.start())
    await worker.wait_pull_registered(timeout=30)
    client = app.open_client()
    c = app.Controller(client)
    u = uuid4().hex[:8]
    try:
        # 1. unreadable time: first reminder immediately, flagged, then every 3 days
        rx = f"bad-{u}"
        await c.start_reminders(rx, "+1555", "next tuesday-ish")
        s = await until(lambda: c.get_state(rx), lambda s: s["reminders_sent"] >= 1)
        assert s["first_reminder_time_unreadable"] and s["status"] == "ACTIVE", s
        await skip_current(client, rx, "AwaitReminder", 2)
        s = await until(lambda: c.get_state(rx), lambda s: s["reminders_sent"] >= 2)
        # 2. stop ends it, with reason; second end does not overwrite
        a = await c.record_stop_reply(rx)
        assert a.ended_now and a.end_reason == f.STOPPED
        a = await c.record_refill(rx)
        assert not a.ended_now and a.end_reason == f.STOPPED
        r = await client.wait_for_flow(app.flow_id_for(rx))
        s = await c.get_state(rx)
        assert s["end_reason"] == f.STOPPED and s["reminders_sent"] == 2, s

        # 3. future readable time: nothing sent until due; refill ends it
        rx = f"ok-{u}"
        await c.start_reminders(rx, "+1555", "2099-12-01 09:00 Europe/Berlin")
        await asyncio.sleep(2)
        s = await c.get_state(rx)
        assert s["reminders_sent"] == 0 and not s["first_reminder_time_unreadable"], s
        assert s["first_reminder_utc"].startswith("2099-12-01T08:00"), s
        await skip_current(client, rx, "AwaitReminder", 1)
        await until(lambda: c.get_state(rx), lambda s: s["reminders_sent"] == 1)
        a = await c.record_refill(rx)
        assert a.end_reason == f.REFILLED
        await client.wait_for_flow(app.flow_id_for(rx))
        s = await c.get_state(rx)
        assert s["end_reason"] == f.REFILLED and s["reminders_sent"] == 1, s
        # duplicate start is harmless
        await c.start_reminders(rx, "+1555", "2099-12-01 09:00 Europe/Berlin")
        print("E2E OK")
    finally:
        await client.close()
        await worker.close()
        await wt


for bad in ["", "2026-12-01 09:00", "2026-12-01 09:00 Mars/Base", "2026-13-40 09:00 Europe/Berlin",
            "2026-03-29 02:30 Europe/Berlin", None]:
    assert f.parse_first_reminder(bad) is None, bad
assert f.parse_first_reminder("2026-12-01 09:00 Europe/Berlin").hour == 8
assert f.parse_first_reminder("2026-10-25 02:30 Europe/Berlin").hour == 0  # ambiguous: first occurrence
asyncio.run(main())
