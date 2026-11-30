import argparse
import json
import os
import signal
import sys
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict
from datetime import timedelta
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from uuid import uuid4

from dex import (
    AttributeMatch,
    BlobCache,
    BlobCacheConfig,
    Client,
    ClientOptions,
    DexServiceError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowTimeoutHandlerOptions,
    FlowTimeoutPolicy,
    IdReusePolicy,
    LongPollTimeoutError,
    PullWorkerOptions,
    Registry,
    RequestTimeoutError,
    StartFlowOptions,
    WaitForAttributeOptions,
    Worker,
    WorkerOptions,
    open_blob_cache,
)

from .flow import (
    APPLICATION,
    APPLICATION_LIMIT,
    REVISION,
    STATE,
    Application,
    ApplicationState,
    SlotReply,
    VisaApplicationFlow,
    application_flow_id,
)
from .services import Services


class Controller:
    def __init__(self, client: Client, flow: VisaApplicationFlow) -> None:
        self.client = client
        self.flow = flow

    def start(self, application: Application) -> str:
        if not application.application_number.strip() or not application.traveler.strip():
            raise ValueError("Application number and traveler are required.")
        payload = json.dumps(asdict(application), sort_keys=True).encode()
        options = StartFlowOptions(
            timeout=APPLICATION_LIMIT,
            timeout_policy=FlowTimeoutPolicy.HANDLER,
            timeout_handler_options=FlowTimeoutHandlerOptions(lock_attributes=(STATE.lock(),)),
            id_reuse_policy=IdReusePolicy.DISALLOW,
            request_id=sha256(payload).hexdigest(),
            ignore_already_started=True,
        ).with_attribute(APPLICATION, application).with_attribute(
            STATE, ApplicationState(application.application_number)
        ).with_attribute(REVISION, 1)
        return self.client.start_flow(
            self.flow, application_flow_id(application.application_number), application, options
        )

    def get(self, application_number: str) -> ApplicationState:
        return self.client.get_attributes(application_flow_id(application_number), STATE)[STATE]

    def choose_slot(self, application_number: str, slot: str) -> SlotReply:
        try:
            return self.client.invoke_rpc(
                self.flow.select_pickup_slot, application_flow_id(application_number), slot
            )
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            state = self.get(application_number)
            if state.status == "completed" and state.pickup_slot == slot.strip():
                return SlotReply(True)
            return SlotReply(False, "This application is outside the pickup selection window.")

    def watch(self, application_number: str) -> Iterator[ApplicationState]:
        flow_id = application_flow_id(application_number)
        state = self.get(application_number)
        yield state
        while True:
            try:
                self.client.wait_for_attribute_match(
                    flow_id,
                    REVISION,
                    AttributeMatch.greater_than(state.revision),
                    WaitForAttributeOptions(request_timeout=timedelta(seconds=30)),
                )
            except (LongPollTimeoutError, RequestTimeoutError):
                continue
            except (FlowClosingError, FlowNotActiveOrNotFoundError):
                current = self.get(application_number)
                if current.revision > state.revision:
                    yield current
                return
            state = self.get(application_number)
            yield state


def run_worker(registry: Registry, cache: BlobCache, address: str) -> None:
    worker = Worker(
        registry,
        cache,
        WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(max_concurrent_tasks=8, app_worker_id=f"visa-{uuid4()}"),
        ),
    )
    stop = Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    with ThreadPoolExecutor(max_workers=1) as executor:
        task = executor.submit(worker.start)
        try:
            worker.wait_pull_registered(timeout=20)
            print(f"Visa worker ready on {address} (PID {os.getpid()})", file=sys.stderr)
            while not task.done() and not stop.wait(0.25):
                pass
        finally:
            worker.close()
        task.result()


def print_json(value: object) -> None:
    print(json.dumps(value), flush=True)


def dispatch(args: argparse.Namespace, flow: VisaApplicationFlow, cache: BlobCache) -> int:
    registry = Registry([flow])
    if args.command == "worker":
        run_worker(registry, cache, args.server)
        return 0

    client = Client(registry, cache, ClientOptions(server_address=args.server))
    try:
        controller = Controller(client, flow)
        if args.command == "start":
            application = Application(args.application_number, args.traveler, args.document)
            run_id = controller.start(application)
            print_json({
                "flow_id": application_flow_id(args.application_number),
                "run_id": run_id,
            })
        elif args.command == "get":
            print_json(asdict(controller.get(args.application_number)))
        elif args.command == "watch":
            for snapshot in controller.watch(args.application_number):
                print_json(asdict(snapshot))
        else:
            reply = controller.choose_slot(args.application_number, args.slot)
            print_json(asdict(reply))
            return 0 if reply.accepted else 1
        return 0
    finally:
        client.close()


def main() -> int:
    parser = argparse.ArgumentParser(description="Operate the Dex visa application workflow.")
    parser.add_argument("--server", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the Dex Worker.")
    start = commands.add_parser("start", help="Start or replay an application.")
    start.add_argument("application_number")
    start.add_argument("traveler")
    start.add_argument("--document", action="append", default=[])
    for command in ("get", "watch", "choose-slot"):
        action = commands.add_parser(command)
        action.add_argument("application_number")
        if command == "choose-slot":
            action.add_argument("slot")
    args = parser.parse_args()

    try:
        services_url = os.environ.get("DEX_TEST_SERVICES_URL")
        if not services_url:
            raise ValueError("Set DEX_TEST_SERVICES_URL to the supplied services base URL.")
        poll_seconds = int(os.environ.get("DEX_VISA_POLL_SECONDS", "60"))
        if poll_seconds < 1:
            raise ValueError("DEX_VISA_POLL_SECONDS must be a positive whole number.")
        flow = VisaApplicationFlow(Services(services_url), timedelta(seconds=poll_seconds))
        cache_root = Path(os.environ.get("DEX_VISA_CACHE_DIR", ".dex-visa-cache"))
        cache_root.mkdir(parents=True, exist_ok=True)
        with TemporaryDirectory(prefix="cache-", dir=cache_root) as directory:
            cache = open_blob_cache(BlobCacheConfig(directory, 128 << 20))
            try:
                return dispatch(args, flow, cache)
            finally:
                cache.close()
    except (DexServiceError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
