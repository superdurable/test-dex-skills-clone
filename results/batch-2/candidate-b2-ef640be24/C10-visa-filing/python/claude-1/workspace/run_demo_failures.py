"""Failure paths against a local `dexcli dev` server: python run_demo_failures.py HOST:PORT [TAG].

Submission failure: the portal refuses every try.
Expiry: the Flow timeout is a durable Timer that this client cannot skip, so this
script starts the Flow with a 5-second timeout through StartFlowOptions only to
exercise the handler. The process code keeps its real 14 days.
"""

import asyncio
import dataclasses
import sys
from datetime import timedelta

from visa_app.controller import VisaController
from visa_app.process import ApplicationRequest, flow_id_for, start_options
from visa_app.services import PortalError, StubConsulatePortal, StubNotifier

SERVER = sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"
TAG = sys.argv[2] if len(sys.argv) > 2 else "fail"


class RefusingPortal(StubConsulatePortal):
    calls = 0

    async def submit_application(self, reference, traveler, documents):
        type(self).calls += 1
        if "-nosub" in reference:
            raise PortalError("refused")
        return await super().submit_application(reference, traveler, documents)


async def main() -> None:
    portal, notifier = RefusingPortal(), StubNotifier()
    c = VisaController(SERVER, portal, notifier, poll_interval=timedelta(seconds=1))
    await c.open()
    try:
        req = ApplicationRequest(f"{TAG}-nosub", "A. Traveler", ["passport.pdf"])
        await c.start_application(req)
        await c.client.wait_for_flow(flow_id_for(req.application_number), timedelta(seconds=120))
        print("submission failed:", await c.get_state(req.application_number),
              "portal tries:", RefusingPortal.calls)

        req = ApplicationRequest(f"{TAG}-exp", "A. Traveler", ["passport.pdf"])
        opts = dataclasses.replace(start_options(req), timeout=timedelta(seconds=5))
        await c.client.start_flow(c.flow, flow_id_for(req.application_number), req, opts)
        await c.client.wait_for_flow(flow_id_for(req.application_number), timedelta(seconds=60))
        print("expired:", await c.get_state(req.application_number))
        print("withdrawn:", portal.withdrawn)
        print("notifications:", notifier.sent)
    finally:
        await c.close()


asyncio.run(main())
