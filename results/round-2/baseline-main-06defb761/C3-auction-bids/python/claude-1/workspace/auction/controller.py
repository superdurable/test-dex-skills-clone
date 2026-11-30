"""Minimal controller: starts the lot and exposes every user action and read."""

from __future__ import annotations

import asyncio
import sys
import tempfile
from decimal import Decimal

from dex import FlowNotActiveOrNotFoundError, IdReusePolicy, StartFlowOptions

from auction.app import Application, start_application
from auction.flow import (
    STATUS, AuctionLot, AuctionStatus, BidReceipt, BidRequest, BidsPage,
    BidsPageRequest, EndReceipt, EndRequest,
)


class AuctionController:
    def __init__(self, app: Application, lot_id: str) -> None:
        self.app, self.lot_id = app, lot_id
        self.flow_id = f"auction-lot-{lot_id}"

    async def start_auction(self) -> None:
        await self.app.client.start_flow(
            self.app.flow, self.flow_id, AuctionLot(self.lot_id),
            StartFlowOptions(request_id=f"start-{self.flow_id}",
                             ignore_already_started=True,
                             id_reuse_policy=IdReusePolicy.DISALLOW),
        )

    async def place_bid(self, bidder: str | None, amount_usd: str | int | float | Decimal | None) -> BidReceipt:
        """Refuses invalid bids with a reason; never refuses a valid one for concurrency."""
        try:
            return await self.app.client.invoke_rpc(
                self.app.flow.place_bid, self.flow_id,
                BidRequest(bidder, None if amount_usd is None else str(amount_usd)),
            )
        except FlowNotActiveOrNotFoundError:
            return BidReceipt(False, "the auction has ended")

    async def end_auction(self, closing_note: str = "") -> EndReceipt:
        try:
            return await self.app.client.invoke_rpc(
                self.app.flow.end_auction, self.flow_id, EndRequest(closing_note))
        except FlowNotActiveOrNotFoundError:
            return EndReceipt(False, "the auction has already ended")

    async def get_bids_page(self, before_sequence: int | None = None) -> BidsPage:
        """Newest first, 50 per page; pass `next_cursor` back for older bids."""
        return await self.app.client.invoke_rpc(
            self.app.flow.get_bids_page, self.flow_id, BidsPageRequest(before_sequence))

    async def get_status(self) -> AuctionStatus:
        values = await self.app.client.get_attributes(self.flow_id, STATUS)
        return values.get(STATUS) or AuctionStatus()


async def demo(server_address: str) -> None:
    with tempfile.TemporaryDirectory() as cache_dir:
        app = await start_application(server_address, cache_dir)
        try:
            c = AuctionController(app, "demo")
            await c.start_auction()
            print(await c.place_bid("", "10"))
            print(await c.place_bid("ann", "-1"))
            print(await asyncio.gather(*[c.place_bid(f"b{i}", 10 + i) for i in range(5)]))
            print(await c.end_auction("thanks all"))
            await asyncio.wait_for(
                app.client.wait_for_flow(c.flow_id, __import__("datetime").timedelta(seconds=30)), 40)
            print(await c.get_status())
            print(await c.get_bids_page())
        finally:
            await app.close()


if __name__ == "__main__":
    asyncio.run(demo(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"))
