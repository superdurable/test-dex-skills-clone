import argparse
import asyncio
import json
import os
import signal
import sys
from collections.abc import Awaitable, Callable, Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from datetime import UTC, datetime
from pathlib import Path
from random import uniform
from tempfile import TemporaryDirectory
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
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from .flow import (
    AUCTION,
    BID_RETENTION,
    BIDS,
    INACTIVITY,
    AuctionEnd,
    AuctionFlow,
    AuctionState,
    Bid,
    BidRequest,
    BidResult,
    CloseRequest,
    CloseResult,
    bid_slot,
    validate_bid,
)

PAGE_SIZE = 50
TASK_QUEUE = "dex-auction"
FLOW = AuctionFlow()
REGISTRY = Registry([FLOW], allow_async_handlers=True)
ResultT = TypeVar("ResultT")


@dataclass(frozen=True)
class AuctionView:
    status: Literal["open", "ended"]
    latest_sequence: int
    inactive_at: datetime | None
    end: AuctionEnd | None


@dataclass(frozen=True)
class BidPage:
    bids: list[Bid]
    next_before: int | None


async def retry_rpc(invoke: Callable[[], Awaitable[ResultT]]) -> ResultT:
    delay = 0.01
    ambiguous_failures = 0
    while True:
        try:
            return await invoke()
        except RpcLockConflictError:
            # Dex bounds the lock queue. A full queue is retried, never declined.
            pass
        except DexServiceError as error:
            if error.code not in (grpc.StatusCode.UNAVAILABLE, grpc.StatusCode.DEADLINE_EXCEEDED):
                raise
            ambiguous_failures += 1
            if ambiguous_failures >= 3:
                raise
        await asyncio.sleep(uniform(delay / 2, delay))
        delay = min(delay * 2, 0.5)


class AuctionController:
    def __init__(self, client: AsyncClient) -> None:
        self.client = client

    async def start(self, auction_id: str) -> str:
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            ignore_already_started=True,
            request_id="start:" + auction_id,
            task_queue=TASK_QUEUE,
        ).with_attribute(AUCTION, AuctionState(datetime.now(UTC) + INACTIVITY))
        return await self.client.start_flow(FLOW, auction_id, None, options)

    async def bid(
        self, auction_id: str, request: BidRequest, request_id: str | None = None
    ) -> BidResult:
        # Validate before entering the lock queue, including when the lot has ended.
        try:
            validate_bid(request)
        except ValueError as error:
            return BidResult(False, str(error))

        options = RPCInvokeOptions(request_id=f"bid:{request_id or uuid4()}")
        try:
            return await retry_rpc(
                lambda: self.client.invoke_rpc(FLOW.place_bid, auction_id, request, options=options)
            )
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            status = await self.status(auction_id)
            if status.end is None:
                raise
            return BidResult(False, "Auction has ended.")

    async def close(
        self, auction_id: str, note: str, request_id: str | None = None
    ) -> CloseResult:
        if not note.strip():
            return CloseResult(False, "Closing note is required.")

        options = RPCInvokeOptions(request_id=f"close:{request_id or uuid4()}")
        request = CloseRequest(note)
        try:
            return await retry_rpc(
                lambda: self.client.invoke_rpc(
                    FLOW.close_auction, auction_id, request, options=options
                )
            )
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            status = await self.status(auction_id)
            if status.end is None:
                raise
            return CloseResult(False, "Auction has ended.", status.end)

    async def status(self, auction_id: str) -> AuctionView:
        state = await self._state(auction_id)
        if state.end is not None:
            return AuctionView("ended", state.latest_sequence, None, state.end)
        return AuctionView("open", state.latest_sequence, state.inactive_at, None)

    async def bids(self, auction_id: str, before: int | None = None) -> BidPage:
        if before is not None and before < 1:
            raise ValueError("The before cursor must be a positive sequence number.")

        while True:
            state = await self._state(auction_id)
            newest = state.latest_sequence
            if before is not None:
                newest = min(newest, before - 1)
            oldest = max(1, state.latest_sequence - BID_RETENTION + 1)
            if newest < oldest:
                return BidPage([], None)

            sequences = range(newest, max(oldest - 1, newest - PAGE_SIZE), -1)
            slots = [BIDS.instance(bid_slot(sequence)) for sequence in sequences]
            snapshot = await self.client.get_attributes(auction_id, AUCTION, *slots)
            oldest = max(1, snapshot[AUCTION].latest_sequence - BID_RETENTION + 1)
            # A reused slot may contain a later bid. Only return the requested sequences.
            bids = [
                bid
                for sequence, slot in zip(sequences, slots, strict=True)
                if (bid := snapshot.get(slot)) is not None and bid.sequence == sequence
            ]
            if before is None and len(bids) < len(slots):
                # The head changed enough to displace part of this first page.
                continue
            next_before = bids[-1].sequence if bids and bids[-1].sequence > oldest else None
            return BidPage(bids, next_before)

    async def _state(self, auction_id: str) -> AuctionState:
        values = await self.client.get_attributes(auction_id, AUCTION)
        return values[AUCTION]


async def serve_worker(address: str, cache: BlobCache) -> None:
    worker = AsyncWorker(
        REGISTRY,
        cache,
        WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(task_queue=TASK_QUEUE, max_concurrent_tasks=16),
        ),
    )
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)

    worker_task = asyncio.create_task(worker.start())
    stop_task = asyncio.create_task(stop.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print(f"Auction worker ready at {address} (PID {os.getpid()})", flush=True)
        await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        stop_task.cancel()
        try:
            await worker.close()
            await worker_task
        finally:
            for sig in (signal.SIGINT, signal.SIGTERM):
                loop.remove_signal_handler(sig)


@contextmanager
def local_cache(cache_dir: Path) -> Iterator[BlobCache]:
    cache_dir.mkdir(parents=True, exist_ok=True)
    # The native cache locks its directory. Concurrent invocations need separate caches.
    with TemporaryDirectory(prefix="cache-", dir=cache_dir) as directory:
        cache = open_blob_cache(BlobCacheConfig(directory, 64 << 20))
        try:
            yield cache
        finally:
            cache.close()


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Run or control a single-lot Dex auction.")
    parser.add_argument(
        "--server", default=os.environ.get("DEX_FLOW_SERVICE_ADDRESS", "127.0.0.1:8801")
    )
    parser.add_argument("--cache-dir", type=Path, default=Path(".dex-auction/cache"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the auction worker.")
    for name in ("start", "bid", "close", "status", "bids"):
        command = commands.add_parser(name)
        command.add_argument("auction_id")
        if name in ("bid", "close"):
            command.add_argument("--request-id", help="Reuse only when retrying the same action.")
        if name == "bid":
            command.add_argument("--bidder")
            command.add_argument("--amount", help="US dollars as an exact decimal.")
        if name == "close":
            command.add_argument("--note", required=True)
        if name == "bids":
            command.add_argument("--before", type=int, help="The previous page's next_before.")

    return parser.parse_args()


async def run_command(args: argparse.Namespace) -> int:
    with local_cache(args.cache_dir) as cache:
        if args.command == "worker":
            await serve_worker(args.server, cache)
            return 0

        async with AsyncClient(REGISTRY, cache, ClientOptions(server_address=args.server)) as client:
            controller = AuctionController(client)
            if args.command == "start":
                run_id = await controller.start(args.auction_id)
                print(json.dumps({"auction_id": args.auction_id, "run_id": run_id}))
                return 0
            if args.command == "bid":
                result = await controller.bid(
                    args.auction_id, BidRequest(args.bidder, args.amount), args.request_id
                )
            elif args.command == "close":
                result = await controller.close(args.auction_id, args.note, args.request_id)
            elif args.command == "status":
                result = await controller.status(args.auction_id)
            else:
                result = await controller.bids(args.auction_id, before=args.before)

            print(json.dumps(asdict(result), default=datetime.isoformat, ensure_ascii=False))
            if isinstance(result, BidResult) and not result.accepted:
                return 2
            if isinstance(result, CloseResult) and not result.closed:
                return 2
            return 0


def main() -> None:
    try:
        code = asyncio.run(run_command(parse_args()))
    except (DexServiceError, ValueError) as error:
        print(str(error), file=sys.stderr)
        code = 1
    except KeyboardInterrupt:
        code = 130
    sys.exit(code)


if __name__ == "__main__":
    main()
