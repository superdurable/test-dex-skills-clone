"""Local command-line controller and Python client for the auction Flow."""

import argparse
import asyncio
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager, contextmanager
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta
import json
from pathlib import Path
import signal
from tempfile import TemporaryDirectory
from uuid import UUID, uuid4

import grpc
from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError,
    FlowClosingError, FlowConfig, FlowNotActiveOrNotFoundError, FlowStatus,
    IdReusePolicy, PullWorkerOptions, Registry, RequestTimeoutError,
    RPCInvokeOptions, StartFlowOptions, StepDurability, WorkerOptions,
    open_blob_cache,
)

from auction import (
    CLOSED, LEDGER, PAGE_SIZE, PAGES, RECEIPTS, RETAINED_BIDS, Auction, Bid, BidRequest,
    CloseRequest, Ending, chunk, oldest_retained,
)

AUCTION = Auction()
REGISTRY = Registry([AUCTION])
MAX_FIELD_BYTES = 4096


@dataclass(frozen=True)
class Decision:
    status: str
    ticket: str
    sequence: int | None = None
    detail: str | None = None
    after_sequence: int | None = None
    ending: Ending | None = None


@dataclass(frozen=True)
class BidPage:
    bids: list[Bid]
    next_before: int | None


@dataclass(frozen=True)
class AuctionStatus:
    status: str
    ending: Ending | None = None
    detail: str | None = None


class AuctionController:
    def __init__(self, client: AsyncClient):
        self.client = client

    async def start(self, lot: str) -> str:
        return await self.client.start_flow(
            AUCTION, lot, False,
            StartFlowOptions(
                id_reuse_policy=IdReusePolicy.DISALLOW,
                request_id="open-auction",
                ignore_already_started=True,
                config_override=FlowConfig(step_durability=StepDurability.SYNC),
            ),
        )

    async def place_bid(
        self, lot: str, bidder: str | None, amount_usd: str | None, *, wait: float = 30,
    ) -> Decision:
        return await self._submit(
            lot, AUCTION.submit_bid,
            BidRequest(uuid4().hex, bounded(bidder), bounded(amount_usd)), wait,
        )

    async def close(self, lot: str, note: str, *, wait: float = 30) -> Decision:
        bounded(note)
        return await self._submit(
            lot, AUCTION.close_by_seller, CloseRequest(uuid4().hex, note), wait,
        )

    async def _submit(
        self, lot: str, rpc: Callable, request: BidRequest | CloseRequest, wait: float,
    ) -> Decision:
        options = RPCInvokeOptions(request_id=request.ticket)
        delay = 0.05
        while True:
            try:
                admission = await self.client.invoke_rpc(rpc, lot, request, options=options)
                break
            except FlowNotActiveOrNotFoundError:
                await self.client.describe_flow(lot)
                return Decision("refused", request.ticket, detail=CLOSED)
            except FlowClosingError:
                return Decision("refused", request.ticket, detail=CLOSED)
            except DexServiceError as error:
                if error.code == grpc.StatusCode.RESOURCE_EXHAUSTED:
                    await asyncio.sleep(delay)
                    delay = min(1.0, delay * 2)
                    continue
                if isinstance(error, RequestTimeoutError) or error.code in (
                    grpc.StatusCode.UNAVAILABLE, grpc.StatusCode.DEADLINE_EXCEEDED,
                    grpc.StatusCode.CANCELLED, grpc.StatusCode.UNKNOWN,
                ):
                    return Decision("unconfirmed", request.ticket, detail=(
                        "Submission outcome is unknown. Check the ticket before repeating the action."
                    ))
                raise

        if admission.refusal:
            return Decision("refused", request.ticket, detail=admission.refusal)
        if wait == 0:
            return Decision("queued", request.ticket, after_sequence=admission.after_sequence)
        try:
            async with asyncio.timeout(wait):
                delay = 0.025
                while True:
                    result = await self.receipt(lot, request.ticket, admission.after_sequence)
                    if result.status != "pending":
                        return result
                    await asyncio.sleep(delay)
                    delay = min(0.5, delay * 2)
        except TimeoutError:
            return Decision("queued", request.ticket, after_sequence=admission.after_sequence)

    async def receipt(
        self, lot: str, ticket: str, after_sequence: int | None = None,
    ) -> Decision:
        ticket = UUID(ticket).hex
        key = RECEIPTS.instance(ticket)
        values = await self.client.get_attributes(lot, key)
        if key in values:
            return Decision("accepted", ticket, sequence=values[key])
        status = await self.status(lot)
        if status.status == "open":
            return Decision("pending", ticket, after_sequence=after_sequence)
        if status.ending and status.ending.ticket == ticket:
            return Decision("closed", ticket, ending=status.ending)

        # Re-read after observing closure: the closing commit can record bids too.
        values = await self.client.get_attributes(lot, LEDGER, key)
        if key in values:
            return Decision("accepted", ticket, sequence=values[key])
        state = values.get(LEDGER)
        last = state.last_sequence if state else 0
        if last <= RETAINED_BIDS or (
            after_sequence is not None and oldest_retained(last) <= after_sequence + 1
        ):
            detail = CLOSED if status.status == "ended" else status.detail
            return Decision("refused", ticket, detail=detail)
        return Decision("unconfirmed", ticket, detail="The ticket may be outside bid retention.")

    async def status(self, lot: str) -> AuctionStatus:
        info = await self.client.describe_flow(lot)
        if info.status == FlowStatus.RUNNING:
            return AuctionStatus("open")
        result = await self.client.wait_for_flow(lot, timedelta(seconds=5))
        if result.status == FlowStatus.COMPLETED:
            return AuctionStatus("ended", result.single_output(Ending))
        return AuctionStatus(result.status.value, detail=result.error_message)

    async def bids(self, lot: str, before: int | None = None) -> BidPage:
        if before is not None and before < 1:
            raise ValueError("The cursor must be a positive sequence number.")
        initial = (await self.client.get_attributes(lot, LEDGER)).get(LEDGER)
        if initial is None:
            return BidPage([], None)

        end = min(initial.last_sequence, before - 1) if before else initial.last_sequence
        if end < oldest_retained(initial.last_sequence):
            return BidPage([], None)
        first = max(oldest_retained(initial.last_sequence), end - PAGE_SIZE + 1)
        chunks = [PAGES.instance(str(key)) for key in range(chunk(end), chunk(first) - 1, -1)]
        values = await self.client.get_attributes(lot, LEDGER, *chunks)
        oldest = oldest_retained(values[LEDGER].last_sequence)
        bids = [
            bid
            for key in chunks
            for bid in reversed(values.get(key, []))
            if max(first, oldest) <= bid.sequence <= end
        ]
        return BidPage(bids, bids[-1].sequence if bids and bids[-1].sequence > oldest else None)


def bounded(value: str | None) -> str | None:
    if value is not None and len(value.encode()) > MAX_FIELD_BYTES:
        raise ValueError(f"Each text field supports up to {MAX_FIELD_BYTES} UTF-8 bytes.")
    return value


@asynccontextmanager
async def connect(server: str, cache_dir: str) -> AsyncIterator[AuctionController]:
    with local_cache(cache_dir) as cache:
        client = AsyncClient(REGISTRY, cache, ClientOptions(server_address=server))
        try:
            yield AuctionController(client)
        finally:
            await client.close()


@contextmanager
def local_cache(directory: str):
    Path(directory).mkdir(parents=True, exist_ok=True)
    # The SDK cache directory belongs to one open cache instance.
    with TemporaryDirectory(dir=directory) as path:
        cache = open_blob_cache(BlobCacheConfig(path, 64 << 20))
        try:
            yield cache
        finally:
            cache.close()


async def serve_worker(server: str, cache_dir: str) -> None:
    with local_cache(cache_dir) as cache:
        worker = AsyncWorker(
            REGISTRY, cache,
            WorkerOptions(
                server_address=server,
                pull=PullWorkerOptions(max_concurrent_tasks=32, reserved_rpc_tasks=8),
            ),
        )
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, stop.set)
        task = asyncio.create_task(worker.start())
        stopping = asyncio.create_task(stop.wait())
        try:
            await worker.wait_pull_registered(timeout=30)
            print(f"Auction Worker registered with {server}", flush=True)
            await asyncio.wait((task, stopping), return_when=asyncio.FIRST_COMPLETED)
        finally:
            stopping.cancel()
            await worker.close()
            await task


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default="127.0.0.1:8801")
    parser.add_argument("--cache-dir", default=".local/client-cache")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker").add_argument("--worker-cache", default=".local/worker-cache")
    for name in ("start", "bid", "close", "status", "bids", "receipt"):
        commands.add_parser(name).add_argument("lot")
    bid = commands.choices["bid"]
    bid.add_argument("bidder", nargs="?")
    bid.add_argument("amount_usd", nargs="?")
    bid.add_argument("--wait", type=float, default=30)
    close = commands.choices["close"]
    close.add_argument("note")
    close.add_argument("--wait", type=float, default=30)
    commands.choices["bids"].add_argument("--before", type=int)
    receipt = commands.choices["receipt"]
    receipt.add_argument("ticket")
    receipt.add_argument("--after-sequence", type=int)
    args = parser.parse_args()
    if getattr(args, "wait", 0) < 0:
        parser.error("--wait must be nonnegative")
    return args


async def main(args: argparse.Namespace) -> None:
    if args.command == "worker":
        await serve_worker(args.server, args.worker_cache)
        return
    async with connect(args.server, args.cache_dir) as controller:
        match args.command:
            case "start":
                print(json.dumps({"lot": args.lot, "run_id": await controller.start(args.lot)}))
                return
            case "bid":
                result = await controller.place_bid(args.lot, args.bidder, args.amount_usd, wait=args.wait)
            case "close":
                result = await controller.close(args.lot, args.note, wait=args.wait)
            case "status":
                result = await controller.status(args.lot)
            case "bids":
                result = await controller.bids(args.lot, args.before)
            case "receipt":
                result = await controller.receipt(args.lot, args.ticket, args.after_sequence)
    print(json.dumps(asdict(result), default=datetime.isoformat))


if __name__ == "__main__":
    try:
        asyncio.run(main(parse_args()))
    except (DexServiceError, ValueError) as error:
        raise SystemExit(str(error)) from None
