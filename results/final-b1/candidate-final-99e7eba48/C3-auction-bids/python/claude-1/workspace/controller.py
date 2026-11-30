"""Minimal controller: starts the process and drives every user action.

Run a local Dex first:  dexcli dev      (gRPC on 127.0.0.1:8801)
Then:                   .venv/bin/python controller.py [lot-id]
"""

import asyncio
import sys
from uuid import uuid4

from auction.app import AuctionApplication, AuctionService


async def show(service: AuctionService, lot: str, page: int = 0) -> None:
    status = await service.get_status(lot)
    p = await service.get_bids_page(lot, page)
    print(f"status={status}")
    print(f"page {p.page}: {[(b.seq, b.bidder, b.amount) for b in p.bids[:3]]}... "
          f"({len(p.bids)} bids, older={p.has_older}, total={p.total_bids})")


async def main() -> None:
    lot = sys.argv[1] if len(sys.argv) > 1 else f"demo-{uuid4().hex[:8]}"
    async with AuctionApplication() as service:
        await service.open_lot(lot)
        print(await service.place_bid(lot, "", "10"))          # invalid: no bidder
        print(await service.place_bid(lot, "ann", "0"))        # invalid: not positive
        receipts = await asyncio.gather(                       # concurrent bidders
            *[service.place_bid(lot, f"bidder{i}", f"{10 + i}.00") for i in range(120)]
        )
        print("accepted:", sum(r.accepted for r in receipts))
        await asyncio.sleep(2)
        await show(service, lot, 0)
        await show(service, lot, 2)
        print(await service.end_lot(lot, "Sold to the highest bidder"))
        await asyncio.sleep(2)
        print(await service.place_bid(lot, "late", "999"))     # refused: ended
        await show(service, lot, 0)

        # An unsold lot: the 30-day Timer is fired through the Client.
        quiet = lot + "-quiet"
        await service.open_lot(quiet)
        await service.expire_for_inactivity(quiet)
        await asyncio.sleep(2)
        print(await service.get_status(quiet))


asyncio.run(main())
