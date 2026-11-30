"""Demo: python main.py [server_address]  (needs `dexcli dev` running)."""
import asyncio
import sys
from datetime import timedelta
from uuid import uuid4

from transfers.controller import TransferController
from transfers.flow import TransferRequest


async def main(address: str) -> None:
    c = TransferController(address)
    await c.open()
    try:
        run = uuid4().hex[:8]
        ok = TransferRequest(f"t-{run}-ok", "widget", "WH-A", "WH-B", 10, "restock")
        big = TransferRequest(f"t-{run}-big", "widget", "WH-A", "WH-B", 1000)  # stub stock is 100
        for r in (ok, big):
            await c.start_transfer(r)
            print(r.transfer_id, "->", await c.wait_until_finished(r.transfer_id, timedelta(seconds=30)))
    finally:
        await c.close()


asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"))
