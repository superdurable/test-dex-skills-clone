import argparse
import asyncio
from dataclasses import asdict
from datetime import timedelta
from hashlib import sha256
import json
import os
import signal
import sys

import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowAlreadyStartedError,
    IdReusePolicy,
    LongPollTimeoutError,
    PullWorkerOptions,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from .flow import (
    AmbulanceDispatch,
    DISPATCHED,
    DISPATCH_SLOTS,
    INCIDENT,
    ISSUE,
    LOCATION,
    PHASE,
    SELECTED_CREWS,
    Incident,
)


def incident_flow_id(incident_number: str) -> str:
    return "ambulance-" + sha256(incident_number.encode()).hexdigest()


async def start_incident(client: AsyncClient, flow: AmbulanceDispatch, incident: Incident) -> dict:
    flow_id = incident_flow_id(incident.incident_number)
    address_digest = sha256(incident.address.encode()).hexdigest()
    options = StartFlowOptions(
        id_reuse_policy=IdReusePolicy.DISALLOW,
        ignore_already_started=True,
        request_id=f"start-{address_digest}",
    ).with_attribute(INCIDENT, incident).with_attribute(PHASE, "queued")
    run_id = await client.start_flow(flow, flow_id, incident, options)
    return {"incident_number": incident.incident_number, "flow_id": flow_id, "run_id": run_id}


async def read_incident(client: AsyncClient, incident_number: str) -> dict:
    flow_id = incident_flow_id(incident_number)
    info = await client.describe_flow(flow_id)
    receipt_keys = tuple(DISPATCHED.instance(slot) for slot in DISPATCH_SLOTS)
    state = await client.get_attributes(
        flow_id, INCIDENT, PHASE, LOCATION, SELECTED_CREWS, ISSUE, *receipt_keys, run_id=info.run_id
    )
    incident = state[INCIDENT]
    location = state.get(LOCATION)
    return {
        **asdict(incident),
        "flow_id": flow_id,
        "run_id": info.run_id,
        "status": info.status.value,
        "phase": state[PHASE],
        "location": asdict(location) if location is not None else None,
        "selected_crews": [asdict(crew) for crew in state.get(SELECTED_CREWS, [])],
        "dispatched_crews": [asdict(state[key]) for key in receipt_keys if key in state],
        "issue": state.get(ISSUE),
    }


async def serve_worker(args: argparse.Namespace) -> None:
    base_url = os.environ.get("DEX_TEST_SERVICES_URL")
    if not base_url:
        raise ValueError("Set DEX_TEST_SERVICES_URL before starting the worker.")
    cache = open_blob_cache(BlobCacheConfig(args.cache_dir, 64 << 20))
    try:
        # These requests are withdrawn by closing their HTTP/1.1 connections.
        async with httpx.AsyncClient(base_url=base_url, headers={"Connection": "close"}) as http:
            flow = AmbulanceDispatch(http)
            registry = Registry([flow], allow_async_handlers=True)
            worker = AsyncWorker(
                registry,
                cache,
                WorkerOptions(
                    server_address=args.server,
                    pull=PullWorkerOptions(max_concurrent_tasks=32),
                ),
            )
            loop = asyncio.get_running_loop()
            stopping = asyncio.Event()
            for sig in (signal.SIGINT, signal.SIGTERM):
                loop.add_signal_handler(sig, stopping.set)
            worker_task = asyncio.create_task(worker.start())
            stop_task = asyncio.create_task(stopping.wait())
            try:
                await worker.wait_pull_registered(timeout=30)
                print(f"Worker ready on {args.server} (PID {os.getpid()})", flush=True)
                await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
            finally:
                stop_task.cancel()
                await worker.close()
                await worker_task
    finally:
        cache.close()


async def run(args: argparse.Namespace) -> int:
    if args.command == "worker":
        await serve_worker(args)
        return 0

    flow = AmbulanceDispatch()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(args.cache_dir, 64 << 20))
    try:
        client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
        try:
            if args.command == "start":
                try:
                    result = await start_incident(client, flow, Incident(args.incident_number, args.address))
                except FlowAlreadyStartedError:
                    print("That incident number already has a dispatch run.", file=sys.stderr)
                    return 1
            elif args.command == "wait":
                terminal = await client.wait_for_flow(
                    incident_flow_id(args.incident_number), timeout=timedelta(seconds=args.timeout)
                )
                result = await read_incident(client, args.incident_number)
                result["flow_error"] = terminal.error_message
            else:
                result = await read_incident(client, args.incident_number)
            print(json.dumps(result, indent=2))
            return 0
        finally:
            await client.close()
    finally:
        cache.close()


def nonblank(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("must contain text")
    return value


def positive_seconds(value: str) -> int:
    seconds = int(value)
    if seconds < 1:
        raise argparse.ArgumentTypeError("must be at least one second")
    return seconds


def main() -> int:
    parser = argparse.ArgumentParser(description="Start and inspect Dex ambulance dispatch incidents.")
    parser.add_argument("--server", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument("--cache-dir", default=os.getenv("DEX_BLOB_CACHE_DIR", ".dex-cache"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the SDK worker")
    start = commands.add_parser("start", help="Submit an incident")
    start.add_argument("incident_number", type=nonblank)
    start.add_argument("address", type=nonblank)
    status = commands.add_parser("status", help="Read the current incident state")
    status.add_argument("incident_number", type=nonblank)
    wait = commands.add_parser("wait", help="Wait for the incident and read its final state")
    wait.add_argument("incident_number", type=nonblank)
    wait.add_argument("--timeout", default=60, type=positive_seconds)
    try:
        return asyncio.run(run(parser.parse_args()))
    except LongPollTimeoutError:
        print("The wait expired. The incident may still be running.", file=sys.stderr)
        return 2
    except (DexServiceError, TimeoutError, ValueError) as error:
        print(str(error), file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main())
