"""Minimal controller: starts the Worker, triggers every user action, reads state.

  python controller.py --address HOST:PORT worker
  python controller.py --address HOST:PORT start LOT_ID [--title T]
  python controller.py --address HOST:PORT bid LOT_ID BIDDER AMOUNT
  python controller.py --address HOST:PORT end LOT_ID [--note N]
  python controller.py --address HOST:PORT status LOT_ID
  python controller.py --address HOST:PORT bids LOT_ID [--before SEQ]
"""
from __future__ import annotations

import argparse
import asyncio
import json
import uuid
from dataclasses import asdict, dataclass

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
    Registry, RPCInvokeOptions, RpcLockConflictError, StartFlowOptions, WorkerOptions,
    open_blob_cache,
)
from dex.runtime_errors import DexServiceError

from auction.flow import (
    AUCTION_FLOW, BID_CHUNKS, END_NOTE, END_REASON, ENDED_AT, KEEP_BIDS, PAGE_SIZE,
    STATUS, TOTAL_BIDS, Bid, BidReceipt, BidRequest, EndReceipt, EndRequest, LotInput,
)


@dataclass
class LotState:
    status: str  # "open" | "ended"
    how_ended: str | None  # "ended_by_seller" | "unsold_no_bids_30_days"
    closing_note: str | None
    ended_at: str | None
    total_bids: int


@dataclass
class BidPage:
    bids: list[Bid]  # newest first, at most 50
    next_before: int | None  # pass as `before` to get the next older page


class AuctionController:
    def __init__(self, address: str, cache_dir: str = ".auction-cache") -> None:
        self.registry = Registry([AUCTION_FLOW], allow_async_handlers=True)
        self.cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        self.address = address
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=address))
        self.worker: AsyncWorker | None = None
        self._task: asyncio.Task[None] | None = None

    async def start_worker(self) -> None:
        self.worker = AsyncWorker(self.registry, self.cache, WorkerOptions(server_address=self.address))
        self._task = asyncio.create_task(self.worker.start())
        await self.worker.wait_pull_registered(timeout=30)

    async def close(self) -> None:
        if self.worker:
            await self.worker.close()
            if self._task:
                await self._task
        await self.client.close()
        self.cache.close()

    async def start_lot(self, lot_id: str, title: str = "") -> str:
        return await self.client.start_flow(
            AUCTION_FLOW, lot_id, LotInput(lot_id, title),
            StartFlowOptions(ignore_already_started=True, request_id=f"start-{lot_id}")
            .with_attribute(STATUS, "open"),
        )

    async def place_bid(self, lot_id: str, bidder: str, amount: object) -> BidReceipt:
        """Invalid bids come back as accepted=False with the reason."""
        # One request ID per logical bid, so retrying an unknown outcome cannot double-record.
        options = RPCInvokeOptions(request_id=f"bid-{uuid.uuid4().hex}")
        request = BidRequest(bidder if isinstance(bidder, str) else "", str(amount))
        delay = 0.05
        for attempt in range(8):
            try:
                return await self.client.invoke_rpc(AUCTION_FLOW.place_bid, lot_id, request, options=options)
            except DexServiceError as err:
                # Capacity/transient refusals are retried: a valid bid must not be lost to load.
                code = str(getattr(err, "code", "")).upper()
                transient = isinstance(err, RpcLockConflictError) or "EXHAUSTED" in code or "UNAVAILABLE" in code
                if not transient or attempt == 7:
                    raise
                await asyncio.sleep(delay)
                delay = min(delay * 2, 1.0)
        raise AssertionError("unreachable")

    async def end_auction(self, lot_id: str, note: str = "") -> EndReceipt:
        options = RPCInvokeOptions(request_id=f"end-{uuid.uuid4().hex}")
        for attempt in range(5):
            try:
                return await self.client.invoke_rpc(AUCTION_FLOW.end_auction, lot_id, EndRequest(note), options=options)
            except RpcLockConflictError:
                if attempt == 4:
                    raise
                await asyncio.sleep(0.1 * (attempt + 1))
        raise AssertionError("unreachable")

    async def get_state(self, lot_id: str) -> LotState:
        v = await self.client.get_attributes(lot_id, STATUS, END_REASON, END_NOTE, ENDED_AT, TOTAL_BIDS)
        return LotState(
            status=v.get(STATUS, "open"),
            how_ended=v.get(END_REASON) or None,
            closing_note=v.get(END_NOTE) if v.get(END_REASON) else None,
            ended_at=v.get(ENDED_AT) or None,
            total_bids=v.get(TOTAL_BIDS, 0),
        )

    async def get_bids(self, lot_id: str, before: int | None = None) -> BidPage:
        """Newest-first page of 50. `before` = seq cursor (exclusive); None = newest."""
        total = (await self.client.get_attributes(lot_id, TOTAL_BIDS)).get(TOTAL_BIDS, 0)
        top = total if before is None else min(before - 1, total)  # highest seq to include
        low = max(1, top - PAGE_SIZE + 1, total - KEEP_BIDS + 1)
        if top < low:
            return BidPage([], None)
        keys = sorted({str((s - 1) // PAGE_SIZE) for s in (low, top)} | {str(i) for i in range((low - 1) // PAGE_SIZE, (top - 1) // PAGE_SIZE + 1)})
        values = await self.client.get_attributes(lot_id, *[BID_CHUNKS.instance(k) for k in keys])
        found: list[Bid] = []
        for k in keys:
            chunk = values.get(BID_CHUNKS.instance(k))
            if chunk:
                found.extend(b for b in chunk.bids if low <= b.seq <= top)
        found.sort(key=lambda b: b.seq, reverse=True)
        older_exists = low > 1 and low > total - KEEP_BIDS + 1
        return BidPage(found, low if older_exists else None)


async def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--address", default="127.0.0.1:8801")
    p.add_argument("--cache-dir", default=".auction-cache")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    s = sub.add_parser("start"); s.add_argument("lot_id"); s.add_argument("--title", default="")
    b = sub.add_parser("bid"); b.add_argument("lot_id"); b.add_argument("bidder"); b.add_argument("amount")
    e = sub.add_parser("end"); e.add_argument("lot_id"); e.add_argument("--note", default="")
    st = sub.add_parser("status"); st.add_argument("lot_id")
    bs = sub.add_parser("bids"); bs.add_argument("lot_id"); bs.add_argument("--before", type=int)
    a = p.parse_args()

    c = AuctionController(a.address, a.cache_dir)
    try:
        if a.cmd == "worker":
            await c.start_worker()
            print("worker ready", flush=True)
            await asyncio.Event().wait()
            return
        if a.cmd == "start":
            out = await c.start_lot(a.lot_id, a.title)
        elif a.cmd == "bid":
            out = await c.place_bid(a.lot_id, a.bidder, a.amount)
        elif a.cmd == "end":
            out = await c.end_auction(a.lot_id, a.note)
        elif a.cmd == "status":
            out = await c.get_state(a.lot_id)
        else:
            out = await c.get_bids(a.lot_id, a.before)
        print(json.dumps(out if isinstance(out, str) else asdict(out), indent=2))
    finally:
        await c.close()


if __name__ == "__main__":
    asyncio.run(main())
