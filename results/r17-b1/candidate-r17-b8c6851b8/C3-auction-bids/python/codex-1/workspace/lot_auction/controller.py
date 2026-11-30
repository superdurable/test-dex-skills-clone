"""Python controller and local command-line entry point for the auction."""

import argparse
import asyncio
import json
import os
import signal
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import asdict, dataclass
from pathlib import Path
from random import uniform
from tempfile import TemporaryDirectory
from typing import TypeVar
from uuid import uuid4

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    Context,
    DexServiceError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    RPCResult,
    RpcLockConflictError,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from .process import (
    BIDS,
    PAGE_SIZE,
    RETAINED_BIDS,
    STATE,
    AuctionStatus,
    Bid,
    BidDecision,
    BidRequest,
    CloseDecision,
    LotAuction,
    bid_slot,
    parse_bid,
)

Input = TypeVar("Input")
Output = TypeVar("Output")


@dataclass(frozen=True)
class BidPage:
    bids: list[Bid]
    next_before: int | None


class AuctionController:
    def __init__(self, client: AsyncClient, flow: LotAuction) -> None:
        self.client = client
        self.flow = flow

    async def start(self, auction_id: str) -> str:
        return await self.client.start_flow(
            self.flow, auction_id, None,
            StartFlowOptions(
                id_reuse_policy=IdReusePolicy.DISALLOW,
                ignore_already_started=True,
                request_id=f"start:{auction_id}",
            ),
        )

    async def _mutate(
        self,
        handler: Callable[[Context, Input], RPCResult[Output]],
        auction_id: str,
        value: Input,
        request_id: str | None,
    ) -> Output:
        options = RPCInvokeOptions(
            request_id=f"{handler.__name__}:{request_id or uuid4()}"
        )
        delay = 0.01
        while True:
            try:
                return await self.client.invoke_rpc(
                    handler, auction_id, value, options=options
                )
            except RpcLockConflictError:
                await asyncio.sleep(uniform(delay / 2, delay))
                delay = min(1.0, delay * 2)

    async def bid(
        self, auction_id: str, bidder: str | None, amount_usd: str | None,
        *, request_id: str | None = None,
    ) -> BidDecision:
        request = BidRequest(bidder, amount_usd)
        try:
            parse_bid(request)
        except ValueError as error:
            return BidDecision(False, str(error))

        try:
            return await self._mutate(self.flow.place_bid, auction_id, request, request_id)
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            if (await self.status(auction_id)).closure is None:
                raise
            return BidDecision(False, "The auction has ended.")

    async def end(
        self, auction_id: str, note: str, *, request_id: str | None = None
    ) -> CloseDecision:
        try:
            return await self._mutate(self.flow.end_auction, auction_id, note, request_id)
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            closure = (await self.status(auction_id)).closure
            if closure is None:
                raise
            return CloseDecision(False, closure)

    async def status(self, auction_id: str) -> AuctionStatus:
        return await self.client.invoke_rpc(self.flow.get_status, auction_id)

    async def bids(self, auction_id: str, *, before: int | None = None) -> BidPage:
        if before is not None and before < 1:
            raise ValueError("The paging cursor must be a positive bid sequence.")

        head = (await self.client.get_attributes(auction_id, STATE)).get(STATE)
        last_sequence = head.last_sequence if head is not None else 0
        newest = min(last_sequence, before - 1) if before is not None else last_sequence
        if newest == 0:
            return BidPage([], None)

        sequences = range(newest, max(0, newest - PAGE_SIZE), -1)
        slots = [BIDS.instance(bid_slot(sequence)) for sequence in sequences]
        values = await self.client.get_attributes(auction_id, STATE, *slots)
        oldest = max(1, values[STATE].last_sequence - RETAINED_BIDS + 1)
        bids = []
        for sequence, slot in zip(sequences, slots, strict=True):
            if sequence < oldest:
                break
            bid = values[slot]
            if bid.sequence != sequence:
                raise RuntimeError(f"Stored bid sequence does not match {sequence}.")
            bids.append(bid)
        next_before = bids[-1].sequence if bids and bids[-1].sequence > oldest else None
        return BidPage(bids, next_before)


@asynccontextmanager
async def open_controller(
    server: str, cache_dir: Path, *, run_worker: bool = False,
) -> AsyncIterator[AuctionController]:
    flow = LotAuction()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig(str(cache_dir), 64 * 1024 * 1024))
    try:
        client = AsyncClient(registry, cache, ClientOptions(server_address=server))
        try:
            if not run_worker:
                yield AuctionController(client, flow)
                return

            worker = AsyncWorker(
                registry, cache,
                WorkerOptions(
                    server_address=server,
                    pull=PullWorkerOptions(max_concurrent_tasks=32),
                ),
            )
            worker_task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                yield AuctionController(client, flow)
            finally:
                await worker.close()
                await worker_task
        finally:
            await client.close()
    finally:
        cache.close()


async def run(args: argparse.Namespace) -> None:
    if args.action == "worker":
        stopped = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, stopped.set)
        async with open_controller(args.server, args.cache_dir, run_worker=True):
            print("Auction Worker registered.", flush=True)
            await stopped.wait()
        return

    async with open_controller(args.server, args.cache_dir) as auction:
        match args.action:
            case "start":
                print(json.dumps({"run_id": await auction.start(args.auction_id)}))
                return
            case "bid":
                result = await auction.bid(
                    args.auction_id, args.bidder, args.amount_usd, request_id=args.request_id
                )
            case "end":
                result = await auction.end(args.auction_id, args.note, request_id=args.request_id)
            case "status":
                result = await auction.status(args.auction_id)
            case "bids":
                result = await auction.bids(args.auction_id, before=args.before)
        print(json.dumps(asdict(result), default=str))


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default=os.environ.get("DEX_SERVER_ADDRESS"))
    parser.add_argument("--cache-dir", type=Path)
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("worker")
    for name in ("start", "bid", "end", "status", "bids"):
        action = actions.add_parser(name)
        action.add_argument("auction_id")
        if name in ("bid", "end"):
            action.add_argument("--request-id", default=None)
        if name == "bid":
            action.add_argument("bidder")
            action.add_argument("amount_usd")
        if name == "end":
            action.add_argument("note")
        if name == "bids":
            action.add_argument("--before", type=int)
    args = parser.parse_args()
    if not args.server:
        parser.error("Provide --server or set DEX_SERVER_ADDRESS.")
    if args.action in ("bid", "end") and args.request_id is None:
        args.request_id = str(uuid4())
    try:
        if args.cache_dir is not None:
            asyncio.run(run(args))
        else:
            with TemporaryDirectory(prefix=".dex-cache-", dir=".") as directory:
                args.cache_dir = Path(directory)
                asyncio.run(run(args))
    except (ValueError, OSError, DexServiceError) as error:
        suffix = f" Request ID: {args.request_id}" if args.action in ("bid", "end") else ""
        parser.exit(1, f"{error}{suffix}\n")


if __name__ == "__main__":
    main()
