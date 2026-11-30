"""CLI: python main.py SERVER_ADDRESS start|stop|state|serve COLLECTION_ID [BOX_COUNT CUSTOMER_ID]

`serve` keeps the Worker running (needed for any progress); the other commands
also run a Worker in-process, so use `serve` in one terminal and the rest in others.
"""
import asyncio
import sys

from archive.controller import run
from archive.flow import DigitizationRequest


async def main(argv: list[str]) -> None:
    server, command, collection = argv[0], argv[1], argv[2]
    controller, close = await run(server)
    try:
        if command == "start":
            print(await controller.start_digitization(
                DigitizationRequest(collection, argv[4], int(argv[3]))))
        elif command == "stop":
            print(await controller.stop_digitization(collection))
        elif command == "state":
            print(await controller.get_state(collection))
        elif command == "serve":
            await asyncio.Event().wait()
    finally:
        await close()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1:]))
