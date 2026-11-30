"""Run the Worker (the process code). Usage: python worker_main.py"""
import asyncio

from fieldwork_app.wiring import running_app


async def main() -> None:
    async with running_app():
        await asyncio.Event().wait()


if __name__ == "__main__":
    asyncio.run(main())
