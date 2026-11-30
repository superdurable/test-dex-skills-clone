"""Command-line controller and pull Worker for the ambulance dispatch Flow."""

import argparse
import asyncio
import json
import os
import signal
from dataclasses import asdict
from datetime import timedelta
from pathlib import Path

from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCache,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowAlreadyStartedError,
    FlowStatus,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from dispatch_flow import (
    DISPATCH_RECEIPTS,
    INCIDENT,
    LOCATION,
    SELECTED_CREWS,
    AmbulanceDispatchFlow,
    DispatchServices,
    Incident,
    stable_key,
)

ROOT = Path(__file__).resolve().parent


def flow_id_for(incident_number: str) -> str:
    return "incident-" + stable_key(incident_number)


async def start_incident(
    client: AsyncClient, flow: AmbulanceDispatchFlow, incident: Incident,
) -> dict[str, str]:
    flow_id = flow_id_for(incident.incident_number)
    options = StartFlowOptions(
        id_reuse_policy=IdReusePolicy.DISALLOW,
        ignore_already_started=True,
        request_id="start-" + stable_key(incident.incident_number, incident.address),
    ).with_attribute(INCIDENT, incident)
    run_id = await client.start_flow(flow, flow_id, incident, options)
    return {"incident_number": incident.incident_number, "flow_id": flow_id, "run_id": run_id}


async def read_incident(client: AsyncClient, incident_number: str) -> dict:
    flow_id = flow_id_for(incident_number)
    info = await client.describe_flow(flow_id)
    receipt_keys = (DISPATCH_RECEIPTS.instance("first"), DISPATCH_RECEIPTS.instance("second"))
    values = await client.get_attributes(flow_id, INCIDENT, LOCATION, SELECTED_CREWS, *receipt_keys)
    incident = values[INCIDENT]
    location = values.get(LOCATION)
    selected = values.get(SELECTED_CREWS, [])
    dispatched = []
    for offer, key in zip(selected, receipt_keys):
        receipt = values.get(key)
        if receipt is not None:
            dispatched.append({**asdict(offer), **asdict(receipt)})

    state = {
        **asdict(incident),
        "flow_id": info.flow_id,
        "run_id": info.run_id,
        "status": info.status.value,
        "location": asdict(location) if location is not None else None,
        "selected_crews": [asdict(offer) for offer in selected],
        "dispatched_crews": dispatched,
    }
    if info.status is FlowStatus.FAILED:
        result = await client.wait_for_flow(flow_id, timedelta(seconds=5))
        state["error"] = result.error_message
    return state


async def run_worker(registry: Registry, cache: BlobCache, server: str) -> None:
    definition = ROOT / ".dex" / "definitions" / "AmbulanceDispatchFlow.json"
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=server,
            pull=PullWorkerOptions(max_concurrent_tasks=32),
            flow_definition_paths=(str(definition),) if definition.is_file() else (),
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
        print(f"Ambulance dispatch Worker ready on {server}", flush=True)
        await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        stop_task.cancel()
        try:
            await worker.close()
        finally:
            await worker_task


async def run_command(args: argparse.Namespace, service_url: str) -> int:
    flow = AmbulanceDispatchFlow(DispatchServices(service_url))
    registry = Registry([flow], allow_async_handlers=True)
    cache_path = ROOT / ".dex" / f"{args.command}-cache"
    cache = open_blob_cache(BlobCacheConfig(str(cache_path), 1 << 26))
    try:
        if args.command == "worker":
            await run_worker(registry, cache, args.server)
            return 0

        client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
        try:
            if args.command == "start":
                state = await start_incident(client, flow, Incident(args.incident_number, args.address))
            else:
                if args.command == "wait":
                    await client.wait_for_flow(
                        flow_id_for(args.incident_number), timedelta(seconds=args.timeout)
                    )
                state = await read_incident(client, args.incident_number)
            print(json.dumps(state, indent=2))
            return int(args.command == "wait" and state["status"] != "completed")
        finally:
            await client.close()
    finally:
        cache.close()


def nonblank(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("must contain a non-whitespace character")
    return value


def positive_seconds(value: str) -> int:
    seconds = int(value)
    if seconds < 1:
        raise argparse.ArgumentTypeError("must be at least one second")
    return seconds


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the Dex pull Worker")
    start = commands.add_parser("start", help="Open an incident and start automatic dispatch")
    start.add_argument("incident_number", type=nonblank)
    start.add_argument("address", type=nonblank)
    status = commands.add_parser("status", help="Read current or final incident state")
    status.add_argument("incident_number", type=nonblank)
    wait = commands.add_parser("wait", help="Wait for a terminal result and print incident state")
    wait.add_argument("incident_number", type=nonblank)
    wait.add_argument("--timeout", type=positive_seconds, default=60, help="wait budget in seconds")
    args = parser.parse_args()
    service_url = os.getenv("DEX_TEST_SERVICES_URL", "")
    if args.command == "worker" and not service_url:
        parser.error("Set DEX_TEST_SERVICES_URL before running the Worker.")
    try:
        return asyncio.run(run_command(args, service_url))
    except FlowAlreadyStartedError:
        parser.exit(1, "This incident number is already registered with a different address.\n")
    except (DexServiceError, TimeoutError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    raise SystemExit(main())
