import asyncio, sys, uuid
from auction.controller import AuctionController

async def main(addr):
    c = AuctionController(addr, ".test-cache"); await c.start()
    try:
        lot = "lot-" + uuid.uuid4().hex
        await c.open_lot(lot); await c.open_lot(lot)
        print(await c.place_bid(lot, "", 5), await c.place_bid(lot, "a", 0), await c.place_bid(lot, "a", "x"))
        rs = await asyncio.gather(*[c.place_bid(lot, f"b{i}", i + 1) for i in range(300)])
        assert all(r.accepted for r in rs), [r for r in rs if not r.accepted][:3]
        for _ in range(100):
            v = await c.get_lot(lot)
            if v.total_bids_accepted == 300: break
            await asyncio.sleep(0.2)
        print(v)
        p = await c.get_bids(lot, 0); print(len(p.bids), p.bids[0].seq, p.has_older)
        p = await c.get_bids(lot, 5); print(len(p.bids), p.bids[0].seq, p.has_older)
        print(await c.end_auction(lot, "sold offline"))
        await asyncio.sleep(1)
        print(await c.get_lot(lot), await c.place_bid(lot, "z", 9), await c.end_auction(lot))
    finally:
        await c.stop()
asyncio.run(main(sys.argv[1]))
