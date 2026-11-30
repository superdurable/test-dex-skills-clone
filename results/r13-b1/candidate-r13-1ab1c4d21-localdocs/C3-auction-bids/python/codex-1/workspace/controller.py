"""Local Worker and command-line controller for the Dex auction."""

import argparse
import asyncio
import json
import os
import random
import signal
from collections.abc import Awaitable, Callable
from dataclasses import asdict, dataclass, is_dataclass
from datetime import datetime
from typing import Literal, TypeVar
from uuid import uuid4

import grpc
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCache,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    PullWorkerOptions,
    Registry,
    RpcLockConflictError,
    RPCInvokeOptions,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from auction_flow import (
    AUCTION,
    BIDS,
    BID_RETENTION,
    INACTIVITY,
    PAGE_SIZE,
    AuctionFlow,
    AuctionState,
    Bid,
    BidReply,
    BidRequest,
    CloseReply,
    Ending,
    bid_slot,
    utc_now,
    validate_bid,
)

FLOW = AuctionFlow()
REGISTRY = Registry([FLOW])
T = TypeVar("T")


@dataclass(frozen=True)
class LotStatus:
    status: Literal["open", "ended"]
    ending: Ending | None
    total_accepted: int
    retained_bids: int
    inactivity_deadline: datetime


@dataclass(frozen=True)
class BidPage:
    bids: list[Bid]
    next_before: int | None


async def retry_mutation(call: Callable[[], Awaitable[T]]) -> T:
    delay = 0.005
    transport_retries = 3
    while True:
        try:
            return await call()
        except RpcLockConflictError:
            pass
        except DexServiceError as error:
            if transport_retries == 0 or error.code not in (
                grpc.StatusCode.UNAVAILABLE,
                grpc.StatusCode.DEADLINE_EXCEEDED,
            ):
                raise
            transport_retries -= 1
        await asyncio.sleep(random.uniform(0, delay))
        delay = min(0.25, delay * 2)


class AuctionController:
    def __init__(self, client: AsyncClient) -> None:
        self.client = client

    async def start(self, lot_id: str, request_id: str | None = None) -> str:
        options = StartFlowOptions(
            request_id=f"start/{request_id or uuid4()}",
            ignore_already_started=True,
        ).with_attribute(AUCTION, AuctionState(utc_now() + INACTIVITY))
        return await retry_mutation(lambda: self.client.start_flow(FLOW, lot_id, None, options))

    async def bid(
        self, lot_id: str, request: BidRequest, request_id: str | None = None
    ) -> BidReply:
        validated = validate_bid(request)
        if isinstance(validated, BidReply):
            return validated
        options = RPCInvokeOptions(request_id=f"bid/{request_id or uuid4()}")
        try:
            return await retry_mutation(
                lambda: self.client.invoke_rpc(FLOW.place_bid, lot_id, request, options=options)
            )
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            ending = (await self.status(lot_id)).ending
            if ending is None:
                raise
            return BidReply(False, f"The auction ended ({ending.reason}).")

    async def close(
        self, lot_id: str, note: str, request_id: str | None = None
    ) -> CloseReply:
        options = RPCInvokeOptions(request_id=f"close/{request_id or uuid4()}")
        try:
            return await retry_mutation(
                lambda: self.client.invoke_rpc(FLOW.close_auction, lot_id, note, options=options)
            )
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            ending = (await self.status(lot_id)).ending
            if ending is None:
                raise
            return CloseReply(False, ending)

    async def status(self, lot_id: str) -> LotStatus:
        state = (await self.client.get_attributes(lot_id, AUCTION))[AUCTION]
        ending = state.ending_at(utc_now())
        return LotStatus(
            status="open" if ending is None else "ended",
            ending=ending,
            total_accepted=state.last_sequence,
            retained_bids=min(state.last_sequence, BID_RETENTION),
            inactivity_deadline=state.inactivity_deadline,
        )

    async def bids(self, lot_id: str, before: int | None = None) -> BidPage:
        if before is not None and before < 1:
            raise ValueError("The bid cursor must be a positive sequence number.")

        state = (await self.client.get_attributes(lot_id, AUCTION))[AUCTION]
        newest = state.last_sequence if before is None else min(state.last_sequence, before - 1)
        oldest = max(1, state.last_sequence - BID_RETENTION + 1, newest - PAGE_SIZE + 1)
        sequences = range(newest, oldest - 1, -1)
        if not sequences:
            return BidPage([], None)

        slots = [BIDS.instance(bid_slot(sequence)) for sequence in sequences]
        snapshot = await self.client.get_attributes(lot_id, AUCTION, *slots)
        bids = []
        for sequence, slot in zip(sequences, slots):
            bid = snapshot.get(slot)
            if bid is not None and bid.sequence == sequence:
                bids.append(bid)

        # New bids between the two reads can evict the oldest requested slots.
        oldest_retained = max(1, snapshot[AUCTION].last_sequence - BID_RETENTION + 1)
        next_before = bids[-1].sequence if bids and bids[-1].sequence > oldest_retained else None
        return BidPage(bids, next_before)


async def serve_worker(server: str, cache: BlobCache) -> None:
    worker = AsyncWorker(
        REGISTRY,
        cache,
        WorkerOptions(server_address=server, pull=PullWorkerOptions(max_concurrent_tasks=16)),
    )
    stopped = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stopped.set)
    worker_task = asyncio.create_task(worker.start())
    stop_task = asyncio.create_task(stopped.wait())
    try:
        await worker.wait_pull_registered(timeout=20)
        print(f"Auction Worker ready on {server}", flush=True)
        await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        stop_task.cancel()
        await worker.close()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(sig)
        await worker_task


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default=os.environ.get("DEX_SERVER", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the auction Worker until interrupted")
    for name in ("start", "bid", "close", "status", "bids"):
        command = commands.add_parser(name)
        command.add_argument("lot_id")
        if name in ("start", "bid", "close"):
            command.add_argument("--request-id")
        if name == "bid":
            command.add_argument("--bidder")
            command.add_argument("--amount", help="decimal USD amount")
        elif name == "close":
            command.add_argument("--note", required=True)
        elif name == "bids":
            command.add_argument("--before", type=int, help="next_before from the preceding page")
    return parser.parse_args()


async def run(args: argparse.Namespace) -> object:
    # The Worker and a controller command can run in separate processes.
    cache = open_blob_cache(BlobCacheConfig(f".dex/cache-{args.command}", 128 << 20))
    try:
        if args.command == "worker":
            await serve_worker(args.server, cache)
            return None
        async with AsyncClient(REGISTRY, cache, ClientOptions(server_address=args.server)) as client:
            controller = AuctionController(client)
            if args.command == "start":
                run_id = await controller.start(args.lot_id, args.request_id)
                return {"lot_id": args.lot_id, "run_id": run_id}
            if args.command == "bid":
                request = BidRequest(args.bidder, args.amount)
                return await controller.bid(args.lot_id, request, args.request_id)
            if args.command == "close":
                return await controller.close(args.lot_id, args.note, args.request_id)
            if args.command == "status":
                return await controller.status(args.lot_id)
            return await controller.bids(args.lot_id, args.before)
    finally:
        cache.close()


def main() -> None:
    args = parse_args()
    try:
        result = asyncio.run(run(args))
    except (DexServiceError, ValueError) as error:
        raise SystemExit(str(error)) from error
    if result is not None:
        payload = asdict(result) if is_dataclass(result) else result
        print(json.dumps(payload, default=datetime.isoformat, indent=2))


if __name__ == "__main__":
    main()
