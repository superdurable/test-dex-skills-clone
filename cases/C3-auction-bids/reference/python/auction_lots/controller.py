"""A minimal controller: open a lot, bid, end it, and read its status and bid pages."""

from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass

from dex import (
    AsyncClient,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowStatus,
    FlowAlreadyStartedError,
    Registry,
    WorkerInvocationError,
    open_blob_cache,
)

from auction_lots.auction_lot_flow import (
    BID_CHUNKS,
    CURRENT_CHUNK,
    LOT_STATE,
    LotOutcome,
    AuctionLotFlow,
    BidRequest,
    EndRequest,
    Lot,
    RecordedBid,
    archived_chunk_key,
)


@dataclass(frozen=True)
class BidPage:
    bids: list[RecordedBid]
    # Empty when there is no older kept page.
    next_page_token: str


@dataclass(frozen=True)
class BidResult:
    accepted: bool
    reason: str = ""


def lot_flow_id(lot_id: str) -> str:
    return f"auction-lot-{lot_id}"


class AuctionLotController:
    def __init__(self, client: AsyncClient, flow: AuctionLotFlow) -> None:
        self.client = client
        self.flow = flow

    async def open_lot(self, lot: Lot) -> str:
        """Opens one auction per lot; opening the same lot again starts nothing new."""
        flow_id = lot_flow_id(lot.lot_id)
        try:
            await self.client.start_flow(self.flow, flow_id, lot)
        except FlowAlreadyStartedError:
            pass
        return flow_id

    async def place_bid(self, lot_id: str, bid: BidRequest) -> BidResult:
        """Returns the refusal reason for an invalid bid."""
        delay = 0.05
        while True:
            try:
                await self.client.invoke_rpc(self.flow.place_bid, lot_flow_id(lot_id), bid)
                return BidResult(accepted=True)
            except WorkerInvocationError as error:
                return BidResult(accepted=False, reason=str(error))
            except DexServiceError as error:
                if error.code.name != "RESOURCE_EXHAUSTED" or "limits.maxChannelMessages" not in error.detail:
                    raise
                await asyncio.sleep(delay)
                delay = min(1.0, delay * 2)

    async def end_auction(self, lot_id: str, note: str) -> None:
        await self.client.invoke_rpc(self.flow.end_auction, lot_flow_id(lot_id), EndRequest(note=note))

    async def read_status(self, lot_id: str) -> tuple[str | None, str | None]:
        flow_id = lot_flow_id(lot_id)
        status = (await self.client.describe_flow(flow_id)).status
        if status == FlowStatus.RUNNING:
            return "open", None
        if status != FlowStatus.COMPLETED:
            return status.name.lower(), None
        result = await self.client.wait_for_flow(flow_id)
        outcome = result.completions[0].decode(LotOutcome)
        return outcome.outcome, outcome.note if outcome.outcome == "ended-by-seller" else None

    async def read_bid_page(self, lot_id: str, page_token: str = "") -> BidPage:
        """Reads one page newest first; "" is the newest page. A dropped page reads as empty."""
        key = page_token or CURRENT_CHUNK
        chunk_read = BID_CHUNKS.instance(key)
        values = await self.client.get_attributes(lot_flow_id(lot_id), LOT_STATE, chunk_read)
        state = values.get(LOT_STATE)
        chunk = values.get(chunk_read)
        if state is None or chunk is None:
            return BidPage(bids=[], next_page_token="")
        chunk_index = state.current_chunk_index if key == CURRENT_CHUNK else int(key)
        older_index = chunk_index - 1
        next_token = archived_chunk_key(older_index) if older_index >= state.oldest_kept_chunk else ""
        return BidPage(bids=list(reversed(chunk.bids)), next_page_token=next_token)


def new_auction_lot_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801"),
) -> AuctionLotController:
    flow = AuctionLotFlow()
    cache = open_blob_cache(BlobCacheConfig(directory=".dex-blob-cache/auction-lots", max_bytes=1 << 28))
    client = AsyncClient(Registry([flow]), cache, ClientOptions(server_address=server_address))
    return AuctionLotController(client, flow)
