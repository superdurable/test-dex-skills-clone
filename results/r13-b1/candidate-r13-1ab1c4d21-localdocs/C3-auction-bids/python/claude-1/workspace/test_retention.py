"""Retention + completion check against a running dexcli dev."""
import asyncio, uuid
from auction.controller import AuctionController

async def main():
    c = AuctionController(); await c.start_service()
    try:
        lot = f"lot-{uuid.uuid4().hex[:8]}"; await c.open_lot(lot)
        res = await asyncio.gather(*[c.place_bid(lot, f"b{i}", 1 + i) for i in range(2300)])
        print("accepted", sum(a for a, _ in res))
        while (await c.get_state(lot)).bids_accepted < 2300: await asyncio.sleep(0.5)
        s = await c.get_state(lot); print(s)
        p = await c.get_bids(lot, 39); print(len(p.bids), p.bids[-1].sequence, p.has_older)
        p = await c.get_bids(lot, 40); print(len(p.bids), p.has_older)
        print(await c.end_auction(lot, "done")); await asyncio.sleep(3)
        print((await c.client.describe_flow(lot)).status, (await c.get_state(lot)))
    finally: await c.stop_service()
asyncio.run(main())
