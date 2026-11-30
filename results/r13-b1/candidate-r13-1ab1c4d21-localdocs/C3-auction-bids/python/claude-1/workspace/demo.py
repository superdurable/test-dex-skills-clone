"""End-to-end demo against a running `dexcli dev` (DEX_ADDRESS, default 127.0.0.1:48801)."""
import asyncio
import uuid

from auction.controller import AuctionController


async def main() -> None:
    c = AuctionController()
    await c.start_service()
    try:
        lot = f"lot-{uuid.uuid4().hex[:8]}"
        await c.open_lot(lot, "Vase")
        print("invalid:", await c.place_bid(lot, "", 5), await c.place_bid(lot, "ann", 0),
              await c.place_bid(lot, "ann", -3))
        res = await asyncio.gather(*[c.place_bid(lot, f"b{i}", 10 + i) for i in range(260)])
        print("concurrent accepted:", sum(1 for a, _ in res if a), "of", len(res))
        await asyncio.sleep(3)
        print("state:", await c.get_state(lot))
        p0 = await c.get_bids(lot, 0)
        print("page0:", len(p0.bids), p0.bids[0].sequence, p0.bids[-1].sequence, p0.has_older)
        p5 = await c.get_bids(lot, 5)
        print("page5:", len(p5.bids), p5.bids[0].sequence, p5.bids[-1].sequence, p5.has_older)
        print("end:", await c.end_auction(lot, "sold to the best bidder"))
        print("late bid:", await c.place_bid(lot, "late", 99))
        await asyncio.sleep(2)
        print("state:", await c.get_state(lot))
        p = await c.get_bids(lot, 0)
        print("after end page0:", p and (len(p.bids), p.total_bids_accepted))
    finally:
        await c.stop_service()


asyncio.run(main())
