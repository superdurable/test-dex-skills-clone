"""Minimal controller: starts the app, triggers every user action, reads state.

Usage: python controller.py [SERVER_ADDRESS] [--unsold-demo]
Start a local Dex first with `dexcli dev` and pass the printed Server address.
"""

from __future__ import annotations

import asyncio
import sys
import uuid
from datetime import timedelta

from auction.app import AuctionApp


async def main() -> None:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    address = args[0] if args else "127.0.0.1:8801"
    unsold_demo = "--unsold-demo" in sys.argv
    # The 30-day limit is the default; the demo shortens it so it can be watched.
    app = AuctionApp(address, timedelta(seconds=5) if unsold_demo else timedelta(days=30))
    await app.start()
    try:
        lot = f"lot-{uuid.uuid4().hex[:8]}"
        await app.open_lot(lot, "Antique clock")

        print("invalid:", await app.place_bid(lot, "", "10"))
        print("invalid:", await app.place_bid(lot, "ann", "0"))
        print("invalid:", await app.place_bid(lot, "ann", "-5"))
        print("invalid:", await app.place_bid(lot, "ann", "abc"))

        if unsold_demo:
            print("waiting for the lot to end unsold...")
            for _ in range(30):
                view = await app.get_lot(lot)
                if view.status == "ended":
                    break
                await asyncio.sleep(1)
            print("lot:", await app.get_lot(lot))
            return

        # 3,000 bidders at the same moment: none may be refused.
        receipts = await asyncio.gather(
            *(app.place_bid(lot, f"bidder-{i}", f"{100 + i}.50") for i in range(3000))
        )
        print("accepted:", sum(r.accepted for r in receipts), "of", len(receipts))

        end = await app.end_auction(lot, "Sold to the highest bidder, thank you")
        print("end:", end)
        for _ in range(60):
            view = await app.get_lot(lot)
            if view.status == "ended":
                break
            await asyncio.sleep(0.5)
        print("lot:", view)
        print("late bid:", await app.place_bid(lot, "late", "1"))

        page = await app.get_bids_page(lot)
        pages = 0
        seen = 0
        while True:
            pages += 1
            seen += len(page.bids)
            if pages == 1:
                print("newest page first/last:", page.bids[0], page.bids[-1], len(page.bids))
            if page.next_before_seq is None:
                break
            page = await app.get_bids_page(lot, page.next_before_seq)
        print(f"paged back through {pages} pages, {seen} retained bids; oldest seq {page.bids[-1].seq}")
    finally:
        await app.close()


if __name__ == "__main__":
    asyncio.run(main())
