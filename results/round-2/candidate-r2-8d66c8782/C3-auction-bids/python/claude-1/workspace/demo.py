"""Runs every user action against a local `dexcli dev` server and prints state."""

import asyncio
import sys
from uuid import uuid4

from auction.app import running_application
from auction.controller import AuctionController


async def main(server: str) -> None:
    async with running_application(server) as client:
        c = AuctionController(client)
        lot = f"lot-{uuid4().hex[:8]}"
        await c.open_lot(lot)
        print("status:", await c.get_status(lot))
        print("refused:", await c.place_bid(lot, "", 5), await c.place_bid(lot, "ann", 0), await c.place_bid(lot, "ann", -3))
        receipts = await asyncio.gather(*(c.place_bid(lot, f"b{i}", 10 + i) for i in range(2300)))
        assert all(r.accepted for r in receipts)
        # wait until all recorded
        for _ in range(200):
            page = await c.get_bids_page(lot)
            if page.bids and page.bids[0].sequence == 2300:
                break
            await asyncio.sleep(0.2)
        pages, token, total = 0, "", 0
        while True:
            page = await c.get_bids_page(lot, token)
            pages += 1; total += len(page.bids)
            token = page.next_page_token
            if not token:
                break
        print("newest:", (await c.get_bids_page(lot)).bids[0], "pages:", pages, "kept:", total)
        print("close:", await c.close_lot(lot, "Sold offline"))
        for _ in range(100):
            if (await c.get_status(lot)).status == "ended":
                break
            await asyncio.sleep(0.2)
        print("status:", await c.get_status(lot))
        print("late bid:", await c.place_bid(lot, "zed", 99))
        # unsold path
        lot2 = f"lot-{uuid4().hex[:8]}"
        await c.open_lot(lot2)
        await c.place_bid(lot2, "ann", 5)
        await asyncio.sleep(1)
        await c.expire_inactivity_window(lot2)  # execution 1 is already consumed by the bid; see waits
        for _ in range(100):
            if (await c.get_status(lot2)).status == "ended":
                break
            await asyncio.sleep(0.2)
        print("unsold:", await c.get_status(lot2), (await c.get_bids_page(lot2)).bids)

asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8080"))
