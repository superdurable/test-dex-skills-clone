"""Demo: python -m ambulance_dispatch [server_address]  (needs `dexcli dev` running)."""

import asyncio
import sys
import tempfile

from .app import running_application
from .controller import DispatchController
from .services import Services


async def main(address: str) -> None:
    services = Services()
    with tempfile.TemporaryDirectory() as cache_dir:
        async with running_application(address, services, cache_dir) as (client, flow):
            controller = DispatchController(client, flow)
            await controller.start_incident("INC-1", "1 Main Street")
            result = await controller.wait_until_finished("INC-1")
            print(result.status, await controller.read_state("INC-1"))


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"))
