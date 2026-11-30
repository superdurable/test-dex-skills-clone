"""Installable local controller and Worker entry point."""

import argparse
import asyncio
import json
import os
import signal
import tempfile
from collections.abc import Callable
from dataclasses import asdict, dataclass
from datetime import timedelta
from random import uniform
from typing import TypeVar
from uuid import uuid4

from grpc import StatusCode

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    Context,
    DexServiceError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    FlowStatus,
    IdReusePolicy,
    LongPollTimeoutError,
    PullWorkerOptions,
    RPCInvokeOptions,
    RPCResult,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from auction.process import (
    BID_COUNT,
    BIDS,
    BIDS_KEPT,
    PAGE_SIZE,
    Admission,
    BidInput,
    Closure,
    LotAuction,
    RecordedBid,
    validate_bid,
    validate_note,
)

FLOW = LotAuction()
REGISTRY = Registry([FLOW], allow_async_handlers=True)
CLOSE_WAIT = timedelta(seconds=30)
RETRYABLE_CODES = {
    StatusCode.UNAVAILABLE,
    StatusCode.DEADLINE_EXCEEDED,
    StatusCode.ABORTED,
}
InputT = TypeVar("InputT")


@dataclass(frozen=True)
class BidPage:
    bids: list[RecordedBid]
    next_before: int | None


@dataclass(frozen=True)
class AuctionStatus:
    state: str
    closure: Closure | None = None
    execution_status: str | None = None


@dataclass(frozen=True)
class CloseResult:
    admission: Admission
    status: AuctionStatus | None = None


class AuctionController:
    def __init__(self, client: AsyncClient) -> None:
        self.client = client

    async def start(self, auction_id: str) -> str:
        """Start the auction, or return its existing run ID."""
        return await self.client.start_flow(
            FLOW,
            auction_id,
            None,
            StartFlowOptions(
                id_reuse_policy=IdReusePolicy.DISALLOW,
                request_id="open:" + auction_id,
                ignore_already_started=True,
            ),
        )

    async def place_bid(
        self,
        auction_id: str,
        bidder: str | None,
        amount_usd: str | None,
        request_id: str | None = None,
    ) -> Admission:
        try:
            bid = validate_bid(BidInput(bidder, amount_usd))
        except ValueError as error:
            return Admission(False, str(error))
        return await self._publish(
            FLOW.place_bid, auction_id, BidInput(bid.bidder, bid.amount_usd),
            "bid:" + (request_id or uuid4().hex),
        )

    async def end(
        self,
        auction_id: str,
        note: str,
        request_id: str | None = None,
    ) -> CloseResult:
        try:
            note = validate_note(note)
        except ValueError as error:
            return CloseResult(Admission(False, str(error)))
        admission = await self._publish(
            FLOW.request_close, auction_id, note, "close:" + (request_id or uuid4().hex)
        )
        if not admission.accepted:
            return CloseResult(admission)
        try:
            return CloseResult(admission, await self._terminal_status(auction_id))
        except LongPollTimeoutError:
            # The closing request is already durable and will finish asynchronously.
            return CloseResult(admission, AuctionStatus("closing"))

    async def status(self, auction_id: str) -> AuctionStatus:
        info = await self.client.describe_flow(auction_id)
        if info.status is FlowStatus.RUNNING:
            return AuctionStatus("open")
        return await self._terminal_status(auction_id)

    async def _terminal_status(self, auction_id: str) -> AuctionStatus:
        result = await self.client.wait_for_flow(auction_id, CLOSE_WAIT)
        if result.status is FlowStatus.COMPLETED:
            return AuctionStatus("ended", result.single_output(Closure))
        return AuctionStatus("ended", execution_status=result.status.value)

    async def bids(self, auction_id: str, before: int | None = None) -> BidPage:
        """Return up to 50 bids strictly older than the exclusive cursor."""
        if before is not None and before < 1:
            raise ValueError("The before cursor must be a positive sequence number.")
        head = (await self.client.get_attributes(auction_id, BID_COUNT)).get(BID_COUNT, 0)
        newest = head if before is None else min(head, before - 1)
        oldest = max(1, head - BIDS_KEPT + 1, newest - PAGE_SIZE + 1)
        if newest < oldest:
            return BidPage([], None)

        keys = [BIDS.instance(str(sequence)) for sequence in range(newest, oldest - 1, -1)]
        snapshot = await self.client.get_attributes(auction_id, BID_COUNT, *keys)
        retained_from = max(1, snapshot[BID_COUNT] - BIDS_KEPT + 1)
        bids = [snapshot[key] for key in keys if key in snapshot]
        next_before = bids[-1].sequence if bids and bids[-1].sequence > retained_from else None
        return BidPage(bids, next_before)

    async def _publish(
        self,
        method: Callable[[Context, InputT], RPCResult[Admission]],
        auction_id: str,
        value: InputT,
        request_id: str,
    ) -> Admission:
        options = RPCInvokeOptions(request_id=request_id)
        unknown_outcome = None
        transient_failures = 0
        retry_delay = 0.05
        while True:
            try:
                return await self.client.invoke_rpc(method, auction_id, value, options=options)
            except (FlowClosingError, FlowNotActiveOrNotFoundError) as error:
                if unknown_outcome is not None:
                    raise unknown_outcome from error
                if isinstance(error, FlowClosingError):
                    return Admission(False, "This auction is ending.")
                try:
                    info = await self.client.describe_flow(auction_id)
                except FlowNotFoundError:
                    return Admission(False, "This auction does not exist.")
                return Admission(False, f"This auction is no longer open ({info.status.value}).")
            except DexServiceError as error:
                if error.code != StatusCode.RESOURCE_EXHAUSTED:
                    error.add_note(f"Dex request ID {request_id}")
                    transient_failures += 1
                    if error.code not in RETRYABLE_CODES or transient_failures == 9:
                        raise
                    unknown_outcome = error
                # Backpressure delays admission. Let the consumer free up space.
                await asyncio.sleep(uniform(retry_delay / 2, retry_delay))
                retry_delay = min(retry_delay * 2, 1)


async def run_worker(address: str) -> None:
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(signum, stop.set)
    with tempfile.TemporaryDirectory(prefix=".dex-auction-worker-", dir=".") as cache_dir:
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 26))
        worker = AsyncWorker(
            REGISTRY,
            cache,
            WorkerOptions(
                server_address=address,
                pull=PullWorkerOptions(max_concurrent_tasks=32, min_open_slots=8),
            ),
        )
        worker_task = asyncio.create_task(worker.start())
        stop_task = asyncio.create_task(stop.wait())
        try:
            await worker.wait_pull_registered(timeout=30)
            print(f"Auction Worker ready at {address}", flush=True)
            await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
        finally:
            stop_task.cancel()
            try:
                await worker.close()
                await worker_task
            finally:
                cache.close()


async def run_command(args: argparse.Namespace) -> dict:
    with tempfile.TemporaryDirectory(prefix=".dex-auction-client-", dir=".") as cache_dir:
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 26))
        client = AsyncClient(REGISTRY, cache, ClientOptions(server_address=args.server))
        controller = AuctionController(client)
        try:
            if args.command == "start":
                return {"run_id": await controller.start(args.auction_id)}
            if args.command == "bid":
                return asdict(await controller.place_bid(
                    args.auction_id, args.bidder, args.amount, args.request_id
                ))
            if args.command == "end":
                return asdict(await controller.end(args.auction_id, args.note, args.request_id))
            if args.command == "status":
                return asdict(await controller.status(args.auction_id))
            return asdict(await controller.bids(args.auction_id, args.before))
        finally:
            await client.close()
            cache.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Local Dex lot auction")
    parser.add_argument("--server", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the auction Worker")
    commands.add_parser("start", help="Open an auction").add_argument("auction_id")

    bid = commands.add_parser("bid", help="Place a bid")
    bid.add_argument("auction_id")
    bid.add_argument("--bidder")
    bid.add_argument("--amount", help="Exact USD decimal amount")
    bid.add_argument("--request-id", help="Reuse this ID when retrying the same bid")

    end = commands.add_parser("end", help="End an auction with a seller's note")
    end.add_argument("auction_id")
    end.add_argument("--note", required=True)
    end.add_argument("--request-id", help="Reuse this ID when retrying the same close")

    commands.add_parser("status", help="Read auction status").add_argument("auction_id")
    bids = commands.add_parser("bids", help="Read one page of up to 50 bids")
    bids.add_argument("auction_id")
    bids.add_argument("--before", type=int)

    args = parser.parse_args()
    try:
        if args.command == "worker":
            asyncio.run(run_worker(args.server))
            return
        result = asyncio.run(run_command(args))
    except (DexServiceError, ValueError) as error:
        detail = "\n".join((str(error), *getattr(error, "__notes__", ())))
        parser.exit(1, detail + "\n")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    main()
