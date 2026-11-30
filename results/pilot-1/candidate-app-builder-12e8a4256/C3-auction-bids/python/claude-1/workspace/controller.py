"""Minimal controller: start the app, trigger every user action, read state.

Usage: python controller.py [SERVER_ADDRESS]   (default 127.0.0.1:8801, e.g. from `dexcli dev`)
"""
import asyncio
import sys
from uuid import uuid4

from auction.service import AuctionService


async def main(address: str) -> None:
    app = AuctionService(address)
    await app.start()
    try:
        lot = f"demo-{uuid4().hex[:8]}"
        await app.open_lot(lot, "Antique clock")                                 # start
        print("invalid:", await app.place_bid(lot, "", 500))                     # refused, with reason
        print("invalid:", await app.place_bid(lot, "ann", 0))
        receipts = await asyncio.gather(*(                                       # concurrent bids
            app.place_bid(lot, f"bidder-{i}", 1000 + i) for i in range(120)))
        print("accepted:", sum(r.accepted for r in receipts), "of", len(receipts))
        await asyncio.sleep(3)
        print("status:", await app.get_status(lot))
        page = await app.get_bids(lot)                                           # newest first
        print("page 1:", len(page.bids), "newest seq", page.bids[0].sequence)
        page2 = await app.get_bids(lot, before=page.older_cursor)               # older page
        print("page 2:", len(page2.bids), "newest seq", page2.bids[0].sequence)
        print("end:", await app.end_auction(lot, "Sold to the room"))             # seller ends
        await asyncio.sleep(2)
        print("status:", await app.get_status(lot))
        print("late bid:", await app.place_bid(lot, "late", 99999))

        idle = f"idle-{uuid4().hex[:8]}"                                          # 30-day idle end
        await app.open_lot(idle, "Quiet lot")
        await app.skip_idle_timer(idle)                                           # stands in for 30 days
        await asyncio.sleep(2)
        print("idle status:", await app.get_status(idle))
    finally:
        await app.close()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"))
