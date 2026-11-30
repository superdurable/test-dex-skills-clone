"""Minimal controller: run the Worker, trigger every user action, read state.

  python controller.py --address HOST:PORT worker                 # run the process (Worker)
  python controller.py ... open LOT_ID "Title"                    # seller lists a lot
  python controller.py ... bid LOT_ID BIDDER AMOUNT_USD           # bidder
  python controller.py ... close LOT_ID "closing note"            # seller ends auction
  python controller.py ... status LOT_ID                          # open/ended and how
  python controller.py ... bids LOT_ID [BEFORE_SEQ]               # one page, newest first
  python controller.py ... demo                                   # end-to-end walkthrough
"""
import argparse
import asyncio
import json
import random
import sys
import uuid
from dataclasses import asdict, dataclass

import grpc
from dex import DexServiceError, FlowAlreadyStartedError, StartFlowOptions

from auction.app import LOT_FLOW, running
from auction.flow import (CHUNK_SIZE, CHUNKS, LOT, BidRequest, CloseRequest, LotInput,
                          LotState, Bid)


@dataclass(frozen=True)
class BidsPage:
    bids: list[Bid]                 # newest first, at most 50
    next_before_seq: int | None     # pass as BEFORE_SEQ for the next (older) page; None = no older bids kept


async def open_lot(client, lot_id: str, title: str, idle_seconds: int | None = None) -> None:
    inp = LotInput(title) if idle_seconds is None else LotInput(title, idle_seconds)
    try:
        await client.start_flow(LOT_FLOW, lot_id, inp, StartFlowOptions(
            request_id=f"open-{lot_id}", ignore_already_started=True,
        ).with_attribute(LOT, LotState()))
    except FlowAlreadyStartedError:
        raise SystemExit(f"lot {lot_id} already exists")


async def _publish_with_backoff(call):
    """A full Channel (1000 pending) commits nothing, so retrying is safe; back off while
    the consumer Step drains it. A valid bid is thus never refused just because of load."""
    delay = 0.05
    for attempt in range(12):
        try:
            return await call()
        except DexServiceError as e:
            if e.code != grpc.StatusCode.RESOURCE_EXHAUSTED or attempt == 11:
                raise
            await asyncio.sleep(delay + random.random() * delay)
            delay = min(delay * 2, 2.0)


async def place_bid(client, lot_id: str, bidder: str, amount_usd: float):
    return await _publish_with_backoff(
        lambda: client.invoke_rpc(LOT_FLOW.place_bid, lot_id, BidRequest(bidder, amount_usd)))


async def close_lot(client, lot_id: str, note: str):
    return await _publish_with_backoff(
        lambda: client.invoke_rpc(LOT_FLOW.close_auction, lot_id, CloseRequest(note)))


async def lot_status(client, lot_id: str) -> LotState:
    return (await client.get_attributes(lot_id, LOT)).get(LOT, LotState())


async def bids_page(client, lot_id: str, before_seq: int | None = None) -> BidsPage:
    """Newest first, 50 per page. Cursor = exclusive upper bid sequence."""
    lot = await lot_status(client, lot_id)
    top = (lot.total_bids + 1) if before_seq is None else before_seq
    top = min(top, lot.total_bids + 1)
    low = max(top - CHUNK_SIZE, lot.first_retained_seq)         # inclusive
    if top <= low:
        return BidsPage([], None)
    idxs = sorted({(s - 1) // CHUNK_SIZE for s in range(low, top)}, reverse=True)
    vals = await client.get_attributes(lot_id, *[CHUNKS.instance(str(i)) for i in idxs])
    found = {}
    for i in idxs:
        c = vals.get(CHUNKS.instance(str(i)))
        for b in (c.bids if c else []):
            if low <= b.seq < top:
                found[b.seq] = b
    page = [found[s] for s in sorted(found, reverse=True)]
    return BidsPage(page, low if low > lot.first_retained_seq else None)


async def demo(client) -> None:
    lot = f"lot-{uuid.uuid4().hex[:8]}"
    await open_lot(client, lot, "Antique clock")
    print("invalid:", await place_bid(client, lot, "", 5))
    print("invalid:", await place_bid(client, lot, "ann", 0))
    receipts = await asyncio.gather(*[place_bid(client, lot, f"b{i}", 10 + i) for i in range(120)])
    print("concurrent accepted:", sum(r.accepted for r in receipts))
    for _ in range(100):
        if (await lot_status(client, lot)).total_bids == 120:
            break
        await asyncio.sleep(0.2)
    print("status:", await lot_status(client, lot))
    p1 = await bids_page(client, lot)
    print("page1:", len(p1.bids), p1.bids[0].seq, p1.bids[-1].seq)
    p3 = await bids_page(client, lot, p1.next_before_seq)
    p3 = await bids_page(client, lot, p3.next_before_seq)
    print("page3:", len(p3.bids), p3.next_before_seq)
    print("close:", await close_lot(client, lot, "sold offline"))
    for _ in range(100):
        if (await lot_status(client, lot)).state == "ended":
            break
        await asyncio.sleep(0.2)
    print("status:", await lot_status(client, lot))
    print("after end:", await place_bid(client, lot, "late", 99))


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--address", default="127.0.0.1:8801")
    ap.add_argument("--cache-dir", default=".local-dex/cache")
    ap.add_argument("cmd")
    ap.add_argument("args", nargs="*")
    a = ap.parse_args()
    async with running(a.address, a.cache_dir, with_worker=a.cmd in ("worker", "demo")) as client:
        if a.cmd == "worker":
            print("worker ready", flush=True)
            await asyncio.Event().wait()
        elif a.cmd == "open":
            await open_lot(client, a.args[0], a.args[1])
            print("opened", a.args[0])
        elif a.cmd == "bid":
            print(await place_bid(client, a.args[0], a.args[1], float(a.args[2])))
        elif a.cmd == "close":
            print(await close_lot(client, a.args[0], a.args[1] if len(a.args) > 1 else ""))
        elif a.cmd == "status":
            print(json.dumps(asdict(await lot_status(client, a.args[0])), indent=2))
        elif a.cmd == "bids":
            before = int(a.args[1]) if len(a.args) > 1 else None
            page = await bids_page(client, a.args[0], before)
            print(json.dumps(asdict(page), indent=2))
        elif a.cmd == "demo":
            await demo(client)
        else:
            sys.exit(__doc__)


if __name__ == "__main__":
    asyncio.run(main())
