"""Drive the process against a local `dexcli dev` server: python run_demo.py HOST:PORT [RUN_TAG]."""

import asyncio
import sys
from datetime import timedelta

from dex import StepExecutionId, TimerId, WaitForStepCompletionOptions

from visa_app.controller import VisaController
from visa_app.process import ApplicationRequest, flow_id_for
from visa_app.services import StubConsulatePortal, StubNotifier

SERVER = sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"
TAG = sys.argv[2] if len(sys.argv) > 2 else "demo"


def request(number: str) -> ApplicationRequest:
    return ApplicationRequest(number, "A. Traveler", ["passport.pdf", "photo.jpg"])


async def closed(c: VisaController, number: str) -> None:
    await c.client.wait_for_flow(flow_id_for(number), timedelta(seconds=60))


async def main() -> None:
    portal = StubConsulatePortal(scripts_by_suffix={
        "refused": ("received", "refused"),
        "overdue": ("received", "in review"),
    })
    notifier = StubNotifier()
    c = VisaController(SERVER, portal, notifier, poll_interval=timedelta(seconds=1))
    await c.open()
    try:
        # 1. approved -> traveler picks a slot. A watcher sees each change.
        ok = f"{TAG}-ok"
        await c.start_application(request(ok))
        await c.start_application(request(ok))  # same start again: accepted once, no error
        seen = []
        async for event in c.watch_check_status(ok):
            seen.append((event.revision, event.status))
            if event.status == "approved":
                break
        print("watched:", seen)
        print("choose slot (blank, valid, again):",
              await c.choose_pickup_slot(ok, " "),
              await c.choose_pickup_slot(ok, "2026-12-01 10:00"))
        await closed(c, ok)
        print("final:", await c.get_state(ok))
        async for late in c.watch_check_status(ok):  # opened later: current status first
            print("late watcher sees:", late)
            break

        # 2. refused
        refused = f"{TAG}-refused"
        await c.start_application(request(refused))
        await closed(c, refused)
        print("refused:", await c.get_state(refused))

        # 3. check overdue: skip the real 3-day Timer
        overdue = f"{TAG}-overdue"
        await c.start_application(request(overdue))
        async for ev in c.watch_check_status(overdue):
            if ev.status == "in review":
                break
        await c.client.skip_timer(flow_id_for(overdue), StepExecutionId("SecurityCheckDeadline"),
                                  TimerId(condition_index=0))
        await closed(c, overdue)
        print("overdue:", await c.get_state(overdue))

        # 4. expiry: leave an approved application waiting for a slot, then fire the 14-day timeout.
        expired = f"{TAG}-expired"
        await c.start_application(request(expired))
        async for ev in c.watch_check_status(expired):
            if ev.status == "approved":
                break
        print(f"waiting for expiry: run `dexcli flow skip-timer` on {flow_id_for(expired)}, then rerun reads")
        print("notifications:", notifier.sent)
    finally:
        await c.close()


asyncio.run(main())
