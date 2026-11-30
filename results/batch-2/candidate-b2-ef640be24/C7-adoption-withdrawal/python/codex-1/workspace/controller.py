"""Minimal command-line controller and worker for the shelter Flows."""
import argparse
import asyncio
import json
import tempfile
from dataclasses import asdict
from datetime import timedelta

from dex import (AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
    FlowClosingError, FlowNotActiveOrNotFoundError, IdReusePolicy, PullWorkerOptions,
    Registry, StartFlowOptions, WorkerOptions, open_blob_cache)
from shelter import (AdoptionApplication, Application, ApplicationState, HomeVisit,
                     STATE, VISIT_STATE, Visit, visit_options)


def arguments():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default="127.0.0.1:8801")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker")
    start = commands.add_parser("start")
    start.add_argument("application_number")
    start.add_argument("applicant")
    start.add_argument("animal")
    start.add_argument("visit_number")
    start.add_argument("--visit-result", choices=["pass", "fail", "pending"], default="pending")
    for name in ("state", "withdraw", "approve", "decline", "visit-state", "visit-stop"):
        cmd = commands.add_parser(name)
        cmd.add_argument("number")
    visit = commands.add_parser("visit-start")
    visit.add_argument("visit_number")
    visit.add_argument("--result", choices=["pass", "fail", "pending"], default="pending")
    return parser.parse_args()


async def main():
    args = arguments()
    cache_dir = tempfile.TemporaryDirectory(prefix="shelter-dex-")
    cache = open_blob_cache(BlobCacheConfig(cache_dir.name, 1 << 28))
    visit_flow = HomeVisit()
    application_flow = AdoptionApplication(None, visit_flow)
    registry = Registry([visit_flow, application_flow], allow_async_handlers=True)
    client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
    application_flow.start.client = client
    application_flow.observe.client = client
    application_flow.stop.client = client
    try:
        if args.command == "worker":
            worker = AsyncWorker(registry, cache, WorkerOptions(server_address=args.server,
                pull=PullWorkerOptions(max_concurrent_tasks=16)))
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print("Worker ready", flush=True)
                await task
            finally:
                await worker.close()
                await task
        elif args.command == "start":
            app = Application(args.application_number, args.applicant, args.animal,
                              args.visit_number, args.visit_result)
            state = ApplicationState(app.application_number, app.applicant, app.animal, app.visit_number)
            options = StartFlowOptions(id_reuse_policy=IdReusePolicy.DISALLOW,
                request_id=f"application:{app.application_number}", ignore_already_started=True).with_attribute(STATE, state)
            await client.start_flow(application_flow, app.application_number, app, options)
            print(app.application_number)
        elif args.command == "visit-start":
            visit = Visit(args.visit_number, args.result)
            await client.start_flow(visit_flow, visit.visit_number, visit, visit_options(visit))
            print(visit.visit_number)
        elif args.command == "state":
            values = await client.get_attributes(args.number, STATE)
            value = values.get(STATE)
            print(json.dumps(asdict(value) if value else None))
        elif args.command == "visit-state":
            values = await client.get_attributes(args.number, VISIT_STATE)
            info = await client.describe_flow(args.number)
            print(json.dumps({"result": values.get(VISIT_STATE), "flow_status": info.status.value}))
        elif args.command == "visit-stop":
            await client.stop_flow(args.number)
            print("stopped")
        else:
            method = application_flow.withdraw_application if args.command == "withdraw" else application_flow.decide_application
            try:
                accepted = await client.invoke_rpc(method, args.number, None if args.command == "withdraw" else args.command == "approve")
                print("not awaiting a counselor decision" if accepted is False else "accepted")
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                print("application already closed; state is unchanged")
    finally:
        await client.close()
        cache.close()
        cache_dir.cleanup()


if __name__ == "__main__":
    asyncio.run(main())
