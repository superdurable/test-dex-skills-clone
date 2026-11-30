"""Demo of the failure path with a warehouse whose add_units never works.
Shortens the 1 hour retry window to 5s ONLY here, to keep the demo quick."""
import asyncio
from datetime import timedelta
import transfers.flow as f
f.STAGE_RETRY_LIMIT = timedelta(seconds=5)
from transfers.controller import TransferController
from transfers.warehouse import WarehouseApi, WarehouseUnavailable


class Down(WarehouseApi):
    log: list = []
    def add_units(self, reference, *a):
        raise WarehouseUnavailable()
    def remove_units(self, reference, *a):
        Down.log.append(("remove", reference))
    def reverse_remove_units(self, reference, original_reference, *a):
        Down.log.append(("undo-remove", reference))


async def main():
    c = TransferController("127.0.0.1:8801", Down())
    await c.open()
    try:
        r = f.TransferRequest("fail-demo-1", "widget", "WH-A", "WH-B", 5)
        await c.start_transfer(r)
        print(await c.wait_until_finished(r.transfer_id, timedelta(seconds=60)))
        print(Down.log)
    finally:
        await c.close()

asyncio.run(main())
