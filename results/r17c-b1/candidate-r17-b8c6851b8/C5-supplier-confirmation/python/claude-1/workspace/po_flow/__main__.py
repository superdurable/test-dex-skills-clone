"""Demo: python -m po_flow  (needs a Dex server at DEX_SERVER_ADDRESS)."""
import asyncio
import json
import sys

from .controller import Controller


async def main() -> None:
    po = sys.argv[1] if len(sys.argv) > 1 else "PO-DEMO"
    async with Controller() as c:
        await c.place(po)
        print(json.dumps(await c.state(po)))
        print(json.dumps(await c.confirm(po, "ok")))
        await asyncio.sleep(3)
        print(json.dumps(await c.state(po)))
        print(json.dumps(await c.decline(po, "late")))


asyncio.run(main())
