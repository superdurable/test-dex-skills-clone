"""Run the scenarios against a local `dexcli dev` server.

    dexcli dev            # in another terminal; note the server address it prints
    uv run python -I -m adoption.demo 127.0.0.1:8801
"""

from __future__ import annotations

import asyncio
import sys
import tempfile
import uuid
from datetime import timedelta

from .adoption_application_flow import (
    AWAITING_COUNSELOR, AdoptionApplication,
)
from .app import run_adoption_app
from .controller import AdoptionController

WAIT = timedelta(seconds=45)


async def main(address: str) -> None:
    run = uuid.uuid4().hex[:6]
    async with run_adoption_app(address, tempfile.mkdtemp(prefix="blob-")) as app:
        c = AdoptionController(app.flows, app.client)

        async def submit(suffix: str) -> str:
            number = f"{run}-{suffix}" if suffix else run
            await c.submit_application(AdoptionApplication(number, "Ada", "Biscuit the dog"))
            return number

        # 1. visit passes, counselor approves
        n = await submit("OK")
        await c.wait_for_status(n, AWAITING_COUNSELOR, WAIT)
        print("approve ->", await c.approve(n, "great home"))
        print(await c.wait_until_closed(n, WAIT))
        print("late withdraw ->", await c.withdraw(n))  # no change

        # 2. visit fails -> declined
        n = await submit("FAIL")
        print(await c.wait_until_closed(n, WAIT))

        # 3. withdraw while the visit is still going -> visit stopped
        n = await submit("SLOW")
        print("withdraw ->", await c.withdraw(n, "changed my mind"))
        state = await c.wait_until_closed(n, WAIT)
        print(state)
        print(await c.get_visit_state(state.stopped_visit_number or state.visit_number))

        # 4. withdraw while awaiting the counselor
        n = await submit("OK2")
        await c.wait_for_status(n, AWAITING_COUNSELOR, WAIT)
        print("withdraw ->", await c.withdraw(n))
        print(await c.wait_until_closed(n, WAIT))


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"))
