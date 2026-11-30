"""Minimal controller: starts the process, triggers every user action, reads state.

Usage: python controller.py SERVER_ADDRESS   (address printed by `dexcli dev`)
"""

from __future__ import annotations

import asyncio
import sys
from uuid import uuid4

from auction.app import running_auction_house
from auction.service import AuctionService


async def show(service: AuctionService, lot: str, label: str) -> None:
    view = await service.get_lot(lot)
    print(f"[{label}] state={view.state} note={view.closing_note!r}")


async def main(server_address: str) -> None:
    async with running_auction_house(server_address) as service:
        lot = f"lot-{uuid4().hex}"
        await service.open_lot(lot)
        await show(service, lot, "opened")

        print("invalid:", await service.place_bid(lot, "", 10))
        print("invalid:", await service.place_bid(lot, "ann", 0))
        print("invalid:", await service.place_bid(lot, "ann", -5))

        # Many bidders at the same moment, 2,130 bids: none may be refused or lost.
        results = await asyncio.gather(
            *[service.place_bid(lot, f"bidder-{i % 40}", 1 + i) for i in range(2130)]
        )
        print("accepted:", sum(r.accepted for r in results), "of", len(results))

        for _ in range(150):  # bids are recorded by the lot shortly after acceptance
            if await service.recorded_count(lot) == 2130:
                break
            await asyncio.sleep(0.2)
        print("recorded:", await service.recorded_count(lot))

        pages, cursor = [], None
        while True:
            page = await service.get_bids(lot, cursor)
            pages.append(page)
            cursor = page.next_cursor
            if cursor is None:
                break
        print("pages:", len(pages), "first page numbers:", pages[0].bids[0].number, "..", pages[0].bids[-1].number)
        total = sum(len(p.bids) for p in pages)
        print("bids readable:", total, "oldest number:", pages[-1].bids[-1].number)

        print("end:", await service.end_auction(lot, "Sold to the highest bidder."))
        print("end again:", await service.end_auction(lot, "again"))
        print("bid after end:", await service.place_bid(lot, "late", 5))
        for _ in range(50):
            if (await service.get_lot(lot)).state != "open":
                break
            await asyncio.sleep(0.2)
        await show(service, lot, "after end")
        print("bids after end, newest:", (await service.get_bids(lot)).bids[0])

        # A lot nobody bids on: skip the 30-day Timer (the duration itself stays 30 days).
        quiet = f"lot-{uuid4().hex}"
        await service.open_lot(quiet)
        await service.skip_idle_timer(quiet)
        for _ in range(50):
            if (await service.get_lot(quiet)).state != "open":
                break
            await asyncio.sleep(0.2)
        await show(service, quiet, "30 days idle")
        print("bid on unsold:", await service.place_bid(quiet, "ann", 5))


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))
