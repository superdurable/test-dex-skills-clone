"""Smoke test: python -m po_flow.smoke"""
import asyncio
from dex import StepExecutionId, TimerId
from .controller import Controller, flow_id


async def main() -> None:
    async with Controller() as c:
        await c.place("S-DEC-2"); await c.decline("S-DEC-2", "no stock"); await asyncio.sleep(1)
        print("decline", await c.state("S-DEC-2"), await c.confirm("S-DEC-2"))
        await c.place("S-BOTH-2")
        print(await asyncio.gather(c.confirm("S-BOTH-2", "yes"), c.decline("S-BOTH-2", "no")))
        await asyncio.sleep(3); print("both", await c.state("S-BOTH-2"))
        await c.place("S-CAN-2"); await c.cancel("S-CAN-2", "changed"); await asyncio.sleep(1)
        print("cancel", await c.state("S-CAN-2"))
        await c.place("S-TO-2"); await asyncio.sleep(1)
        try:
            await c.client.skip_timer(flow_id("S-TO-2"), StepExecutionId("AwaitAnswer", 1) if False else StepExecutionId("AwaitAnswer"), TimerId.by_condition_index(0))
        except Exception as e:
            print("skip err", repr(e))
        await asyncio.sleep(1); print("timeout", await c.state("S-TO-2"), await c.confirm("S-TO-2"))

asyncio.run(main())
