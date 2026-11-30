"""Command-line entry point for the Dex worker and dispatcher operations."""

import argparse
import asyncio
import json
import logging
import os
import signal
import sys
from dataclasses import asdict
from datetime import timedelta
from pathlib import Path
from urllib.parse import urlsplit

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowAlreadyStartedError,
    FlowNotFoundError,
    FlowStatus,
    IdReusePolicy,
    LongPollTimeoutError,
    PullWorkerOptions,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from incident_dispatch import (
    CREW_COUNT,
    INCIDENT,
    LOCATION,
    ORDERS,
    OUTCOMES,
    STATUS,
    Incident,
    IncidentDispatch,
    Services,
    stable_id,
)


def incident_flow_id(incident_number: str) -> str:
    return "incident-" + stable_id(incident_number)


async def start_incident(
    client: AsyncClient, flow: IncidentDispatch, incident: Incident,
) -> dict:
    flow_id = incident_flow_id(incident.incident_number)
    options = StartFlowOptions(
        id_reuse_policy=IdReusePolicy.DISALLOW,
        request_id=stable_id(incident.incident_number, incident.address),
        ignore_already_started=True,
    ).with_attribute(INCIDENT, incident).with_attribute(STATUS, "locating")
    run_id = await client.start_flow(flow, flow_id, incident, options)
    return {"incident_number": incident.incident_number, "flow_id": flow_id, "run_id": run_id}


async def read_incident(client: AsyncClient, incident_number: str) -> dict:
    flow_id = incident_flow_id(incident_number)
    slots = {str(i): OUTCOMES.instance(str(i)) for i in range(1, CREW_COUNT + 1)}
    values = await client.get_attributes(flow_id, INCIDENT, STATUS, LOCATION, ORDERS, *slots.values())
    incident = values[INCIDENT]
    location = values.get(LOCATION)
    status = values[STATUS]
    selected = []
    dispatched = []
    unconfirmed = []
    for order in values.get(ORDERS, []):
        crew = asdict(order.crew)
        crew["reference"] = order.reference
        selected.append(crew)
        outcome = values.get(slots[order.slot])
        if outcome is not None:
            if outcome.receipt is None:
                unconfirmed.append(crew)
            else:
                dispatched.append({**crew, "dispatch_number": outcome.receipt.dispatch_number})
    return {
        "flow_id": flow_id,
        "incident_number": incident.incident_number,
        "address": incident.address,
        "status": status,
        "location": asdict(location) if location is not None else None,
        "selected_crews": selected,
        "dispatched_crews": dispatched,
        "unconfirmed_crews": unconfirmed,
    }


async def serve_worker(worker: AsyncWorker) -> None:
    stop = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, stop.set)
    task = asyncio.create_task(worker.start())
    stopping = asyncio.create_task(stop.wait())
    ready = asyncio.create_task(worker.wait_pull_registered(timeout=30))
    try:
        done, _ = await asyncio.wait((task, stopping, ready), return_when=asyncio.FIRST_COMPLETED)
        if ready in done:
            ready.result()
            print(f"Worker ready (PID {os.getpid()})", flush=True)
            await asyncio.wait((task, stopping), return_when=asyncio.FIRST_COMPLETED)
    finally:
        ready.cancel()
        stopping.cancel()
        await asyncio.gather(ready, stopping, return_exceptions=True)
        await worker.close()
        await task
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(sig)


async def run(args: argparse.Namespace) -> int:
    server_address = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    services_url = os.environ.get("DEX_TEST_SERVICES_URL", "")
    if args.command == "worker":
        parsed = urlsplit(services_url)
        if parsed.scheme not in {"http", "https"} or not parsed.hostname:
            raise ValueError("Set DEX_TEST_SERVICES_URL to the services' HTTP base URL")

    flow = IncidentDispatch(Services(services_url))
    registry = Registry([flow], allow_async_handlers=True)
    cache_root = Path(__file__).resolve().parent / ".dex-cache"
    mode = "worker" if args.command == "worker" else "controller"
    cache = open_blob_cache(BlobCacheConfig(str(cache_root / mode), 1 << 26))
    try:
        if args.command == "worker":
            worker = AsyncWorker(
                registry, cache,
                WorkerOptions(
                    server_address=server_address,
                    pull=PullWorkerOptions(max_concurrent_tasks=32, reserved_rpc_tasks=0),
                ),
            )
            await serve_worker(worker)
            return 0

        client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
        try:
            if args.command == "start":
                incident = Incident(args.incident_number, args.address)
                async with asyncio.timeout(15):
                    output = await start_incident(client, flow, incident)
                print(json.dumps(output, indent=2))
                return 0

            exit_code = 0
            terminal = {}
            if args.command == "wait":
                flow_id = incident_flow_id(args.incident_number)
                try:
                    async with asyncio.timeout(args.timeout + 5):
                        result = await client.wait_for_flow(flow_id, timedelta(seconds=args.timeout))
                    terminal["flow_status"] = result.status.name.lower()
                    if result.status is not FlowStatus.COMPLETED:
                        terminal["failure"] = result.error_message
                        exit_code = 1
                except LongPollTimeoutError:
                    exit_code = 2
            async with asyncio.timeout(15):
                output = await read_incident(client, args.incident_number)
            print(json.dumps({**output, **terminal}, indent=2))
            return exit_code
        finally:
            await client.close()
    finally:
        cache.close()


def nonblank(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("value must contain non-whitespace characters")
    return value


def main() -> int:
    logging.basicConfig(level=logging.WARNING)
    logging.getLogger("incident_dispatch").setLevel(logging.INFO)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the Dex worker")
    start = commands.add_parser("start", help="start dispatch for an incident")
    start.add_argument("incident_number", type=nonblank)
    start.add_argument("address", type=nonblank)
    state = commands.add_parser("state", help="read committed incident state")
    state.add_argument("incident_number", type=nonblank)
    wait = commands.add_parser("wait", help="wait for a terminal result and read state")
    wait.add_argument("incident_number", type=nonblank)
    wait.add_argument("--timeout", type=int, default=900, metavar="SECONDS")
    args = parser.parse_args()
    if args.command == "wait" and args.timeout <= 0:
        parser.error("--timeout must be positive")
    try:
        return asyncio.run(run(args))
    except FlowAlreadyStartedError:
        print("This incident number already exists with different start input.", file=sys.stderr)
    except FlowNotFoundError:
        print("No retained run for this incident number.", file=sys.stderr)
    except TimeoutError:
        print("Dex operation timed out. Retry with the same input.", file=sys.stderr)
    except DexServiceError as error:
        print(f"Dex operation failed. {error}", file=sys.stderr)
    except ValueError as error:
        print(str(error), file=sys.stderr)
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
