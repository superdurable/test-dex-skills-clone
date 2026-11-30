"""End-to-end check against a running `dexcli dev`: concurrency cap, queue cap, session end."""

import asyncio
import os
import time

from marking.controller import MarkingController, SubmitOutcome
from marking.session_flow import SheetScan


class GatedScoringService:
    """Fixed-result scorer that holds sheets until released and records peak concurrency."""

    def __init__(self) -> None:
        self.release = asyncio.Event()
        self.active: dict[str, int] = {}
        self.peak: dict[str, int] = {}

    async def score_sheet(self, scan_ref: str, idempotency_key: str) -> int:
        session = scan_ref.split("/")[2]
        self.active[session] = self.active.get(session, 0) + 1
        self.peak[session] = max(self.peak.get(session, 0), self.active[session])
        try:
            await self.release.wait()
            if "unscorable" in scan_ref:
                raise RuntimeError("scoring service rejected the scan")
            return 75
        finally:
            self.active[session] -= 1


async def until(check, what: str, seconds: float = 60.0):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = await check()
        if value:
            return value
        await asyncio.sleep(0.3)
    raise AssertionError(f"timed out waiting for {what}")


def sheets(session: str, prefix: str, count: int) -> list[SheetScan]:
    return [SheetScan(f"{prefix}{i}", f"scan://{session}/{prefix}{i}") for i in range(count)]


async def main() -> None:
    scoring = GatedScoringService()
    app = MarkingController(scoring, os.environ.get("DEX_SERVER", "localhost:8801"))
    await app.start()
    try:
        session = f"S-{int(time.time())}"
        await app.start_session(session, sheets(session, "a", 25) + [SheetScan("bad", f"unscorable://{session}/bad")])

        async def ten_grading():
            view = await app.get_session(session)
            return view if view.counts.grading == 10 and view.counts.waiting == 16 else None

        view = await until(ten_grading, "10 grading / 16 waiting")
        print("after first batch:", view)

        full = await app.submit_sheets(session, sheets(session, "b", 2000))
        print("burst of 2000:", full.outcome, len(full.accepted_sheet_ids), len(full.send_again_later_sheet_ids))
        assert full.outcome is SubmitOutcome.SEND_AGAIN_LATER
        assert len(full.accepted_sheet_ids) == 1984 and len(full.send_again_later_sheet_ids) == 16
        view = await app.get_session(session)
        assert view.counts.waiting == 2000 and view.counts.grading == 10, view

        scoring.release.set()
        await until(lambda: _ended(app, session), "session end", 900)
        view = await app.get_session(session)
        print("after end:", view, "peak concurrency:", scoring.peak[session])
        assert view.ended and view.counts.waiting == 0 and view.counts.grading == 0
        assert view.counts.graded == 25 + 1984 and view.counts.failed == 1
        assert 1 < scoring.peak[session] <= 10

        late = await app.submit_sheets(session, sheets(session, "c", 1))
        print("after end submit:", late.outcome)
        assert late.outcome is SubmitOutcome.SESSION_ENDED
        print("grading lookup:", await app.get_grading(app.grading_number(session, "a0")))
        print("failed lookup:", await app.get_grading(app.grading_number(session, "bad")))
        print("OK")
    finally:
        await app.stop()


async def _ended(app: MarkingController, session: str) -> bool:
    return (await app.get_session(session)).ended


if __name__ == "__main__":
    asyncio.run(main())
