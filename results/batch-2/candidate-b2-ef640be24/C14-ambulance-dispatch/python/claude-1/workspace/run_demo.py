"""Run one incident end to end against a local Dex server: python run_demo.py HOST:PORT"""
import asyncio
import sys

from dispatch_app.controller import DispatchController


async def main(server: str) -> None:
    controller = DispatchController(server)
    await controller.start()
    try:
        await controller.report_incident("2026-000124", "Domplein 1, Utrecht")
        await controller.report_incident("2026-000124", "Domplein 1, Utrecht")  # repeat is harmless
        result = await controller.wait_until_finished("2026-000124")
        print("flow:", result.status)
        print(await controller.get_incident("2026-000124"))
        print("dispatch calls:", controller.dispatching.calls)
        print("dispatched once each:", controller.dispatching.dispatched)
        print("withdrawn:", sorted(controller.rostering.withdrawn))
    finally:
        await controller.close()


asyncio.run(main(sys.argv[1]))
