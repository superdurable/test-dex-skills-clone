import argparse
import asyncio
from contextlib import asynccontextmanager
from dataclasses import asdict
import json
import os
from pathlib import Path
import signal
import sys

import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from digitization import STATE, Collection, CollectionDigitization, DigitizationState, Progress
from domain import ArchiveLinks, Phase, collection_flow_id, stable_id
from service_lane import ArchiveServiceQueue


@asynccontextmanager
async def application(address: str, provider: httpx.AsyncClient | None = None):
    links = ArchiveLinks()
    links.collection = CollectionDigitization(links)
    links.queue = ArchiveServiceQueue(links, provider)
    registry = Registry([links.collection, links.queue], allow_async_handlers=True)
    cache_name = "worker" if provider is not None else "controller"
    cache = open_blob_cache(BlobCacheConfig(f".dex/cache-{cache_name}", 64 << 20))
    try:
        async with AsyncClient(registry, cache, ClientOptions(server_address=address)) as client:
            links.client = client
            yield links, registry, cache
    finally:
        cache.close()


async def run_worker(address: str) -> None:
    base_url = os.environ.get("DEX_TEST_SERVICES_URL", "").strip()
    if not base_url:
        raise ValueError("set DEX_TEST_SERVICES_URL before starting the Worker")

    timeout = httpx.Timeout(21 * 60, connect=10, write=30, pool=10)
    async with httpx.AsyncClient(base_url=base_url.rstrip("/") + "/", timeout=timeout) as provider:
        async with application(address, provider) as (_, registry, cache):
            definitions = (".dex/definitions",) if Path(".dex/definitions").is_dir() else ()
            worker = AsyncWorker(
                registry,
                cache,
                WorkerOptions(
                    server_address=address,
                    pull=PullWorkerOptions(max_concurrent_tasks=12, reserved_rpc_tasks=2),
                    flow_definition_paths=definitions,
                ),
            )
            stop = asyncio.Event()
            loop = asyncio.get_running_loop()
            for signum in (signal.SIGINT, signal.SIGTERM):
                loop.add_signal_handler(signum, stop.set)
            worker_task = asyncio.create_task(worker.start())
            ready_task = asyncio.create_task(worker.wait_pull_registered(timeout=30))
            stop_task = asyncio.create_task(stop.wait())
            try:
                done, _ = await asyncio.wait(
                    (worker_task, ready_task, stop_task), return_when=asyncio.FIRST_COMPLETED
                )
                if worker_task in done:
                    await worker_task
                    raise RuntimeError("Dex Worker stopped before registration")
                if ready_task in done:
                    await ready_task
                    print(f"Worker ready (PID {os.getpid()})", flush=True)
                    done, _ = await asyncio.wait(
                        (worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED
                    )
                    if worker_task in done:
                        await worker_task
                        raise RuntimeError("Dex Worker stopped unexpectedly")
            finally:
                for task in (ready_task, stop_task):
                    task.cancel()
                await asyncio.gather(ready_task, stop_task, return_exceptions=True)
                await worker.close()
                await worker_task


def progress_view(progress: Progress) -> dict:
    return {**asdict(progress), "stopped_early": progress.phase is Phase.STOPPED}


async def status(links: ArchiveLinks, flow_id: str) -> dict:
    values = await links.client.get_attributes(flow_id, STATE)
    state: DigitizationState = values[STATE]
    return {
        **asdict(state.collection),
        "flow_id": flow_id,
        "ended": state.ended,
        "stop_requested": state.stop_requested,
        "ocr": progress_view(state.ocr),
        "color_correction": progress_view(state.color_correction),
    }


async def request_stop(links: ArchiveLinks, flow_id: str) -> dict:
    delay = 0.05
    options = RPCInvokeOptions(request_id="archivist-stop")
    while True:
        try:
            await links.client.invoke_rpc(
                links.collection.request_stop, flow_id, options=options
            )
        except RpcLockConflictError:
            await asyncio.sleep(delay)
            delay = min(delay * 2, 1)
            continue
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            pass
        return await status(links, flow_id)


async def run_command(args: argparse.Namespace) -> None:
    if args.action == "worker":
        await run_worker(args.dex_address)
        return

    async with asyncio.timeout(30), application(args.dex_address) as (links, _, _):
        flow_id = collection_flow_id(args.collection_id)
        if args.action == "start":
            collection = Collection(args.collection_id, args.box_count)
            run_id = await links.client.start_flow(
                links.collection,
                flow_id,
                collection,
                StartFlowOptions(
                    request_id=f"start-{stable_id(collection.collection_id, collection.box_count)}",
                    ignore_already_started=True,
                ).with_attribute(STATE, DigitizationState(collection)),
            )
            result = {"collection_id": collection.collection_id, "flow_id": flow_id, "run_id": run_id}
        elif args.action == "stop":
            result = await request_stop(links, flow_id)
        else:
            result = await status(links, flow_id)
        print(json.dumps(result, indent=2))


def main() -> None:
    parser = argparse.ArgumentParser(description="Run or control city archive digitization.")
    parser.add_argument("--dex-address", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("worker", help="run the Dex Worker")
    for action in ("start", "stop", "status"):
        command = actions.add_parser(action)
        command.add_argument("collection_id")
        if action == "start":
            command.add_argument("box_count", type=int)
    try:
        asyncio.run(run_command(parser.parse_args()))
    except (DexServiceError, ValueError, TimeoutError) as error:
        print(str(error) or "Dex command timed out. Retry with the same collection ID.", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()
