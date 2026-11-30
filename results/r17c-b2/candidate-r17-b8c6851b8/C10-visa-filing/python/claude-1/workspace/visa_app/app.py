"""Worker + controller for the visa application process.

Run the worker:  python -m visa_app.app worker
Controller CLI:  python -m visa_app.app start|slot|state|watch ...
Server address from DEX_SERVER_ADDRESS (default 127.0.0.1:8801).
"""
import asyncio
import os
import sys
from dataclasses import asdict, dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, AttributeMatch, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError, FlowTimeoutPolicy, PullWorkerOptions, Registry, RequestTimeoutError,
    StartFlowOptions, WaitForAttributeOptions, WorkerOptions, open_blob_cache,
)

from . import flow as f

FLOW = f.VisaApplicationFlow()
TERMINAL = {f.SUBMISSION_FAILED, f.CHECK_OVERDUE, f.REFUSED, f.COMPLETED, f.EXPIRED}


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


def flow_id(application_number: str) -> str:
    return f"visa-application-{application_number}"


def make_registry() -> Registry:
    return Registry([FLOW], allow_async_handlers=True)


def open_cache(name: str = ".dex-blob-cache"):
    return open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE", name), 1 << 28))


@dataclass
class ApplicationState:
    application_number: str
    status: str
    check_status: str
    case_number: str
    pickup_slot: str


class Controller:
    """User actions and state reads against the running process."""

    def __init__(self, client: AsyncClient) -> None:
        self.client = client

    async def start_application(self, application_number: str, traveler: str, documents: list[str]) -> str:
        opts = (StartFlowOptions(timeout=f.FLOW_DEADLINE, timeout_policy=FlowTimeoutPolicy.HANDLER,
                                 request_id=f"start-{application_number}", ignore_already_started=True)
                .with_attribute(f.APP_NUMBER, application_number)
                .with_attribute(f.TRAVELER, traveler)
                .with_attribute(f.STATUS, f.SUBMITTING))
        try:
            return await self.client.start_flow(
                FLOW, flow_id(application_number),
                f.ApplicationInput(application_number, traveler, documents), opts)
        except FlowAlreadyStartedError:
            return ""  # a different start already owns this application number

    async def choose_pickup_slot(self, application_number: str, slot: str) -> bool:
        """Returns False when the application is not (yet/anymore) awaiting a slot."""
        try:
            return await self.client.invoke_rpc(FLOW.choose_pickup_slot, flow_id(application_number), slot)
        except FlowNotActiveOrNotFoundError:
            return False

    async def get_state(self, application_number: str) -> ApplicationState:
        v = await self.client.get_attributes(
            flow_id(application_number), f.STATUS, f.CHECK_STATUS, f.CASE_NUMBER, f.PICKUP_SLOT)
        return ApplicationState(application_number, v.get(f.STATUS, ""), v.get(f.CHECK_STATUS, ""),
                                v.get(f.CASE_NUMBER, ""), v.get(f.PICKUP_SLOT, ""))

    async def watch_check_status(self, application_number: str):
        """Async generator: yields the current check status, then each change (intermediate ones may be skipped).
        Ends when the application is finished."""
        fid = flow_id(application_number)
        current = None
        while True:
            state = await self.get_state(application_number)
            if state.check_status != current:
                current = state.check_status
                yield state
            if state.status in TERMINAL:
                return
            try:
                await self.client.wait_for_attribute_match(
                    fid, f.CHECK_STATUS, AttributeMatch.not_equal_to(current),
                    WaitForAttributeOptions(request_timeout=timedelta(seconds=30)))
            except RequestTimeoutError:
                pass
            except FlowNotActiveOrNotFoundError:
                state = await self.get_state(application_number)
                if state.check_status != current:
                    yield state
                return


async def run_worker() -> None:
    cache = open_cache()
    worker = AsyncWorker(make_registry(), cache, WorkerOptions(
        server_address=server_address(), pull=PullWorkerOptions(max_concurrent_tasks=16)))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        await task
    finally:
        await worker.close()
        await asyncio.gather(task, return_exceptions=True)
        cache.close()


async def run_cli(argv: list[str]) -> None:
    cache = open_cache()
    client = AsyncClient(make_registry(), cache, ClientOptions(server_address=server_address()))
    c = Controller(client)
    try:
        cmd = argv[0]
        if cmd == "start":      # start <app_no> <traveler> [doc ...]
            print(await c.start_application(argv[1], argv[2], argv[3:]))
        elif cmd == "slot":     # slot <app_no> <slot>
            print(await c.choose_pickup_slot(argv[1], argv[2]))
        elif cmd == "state":
            print(asdict(await c.get_state(argv[1])))
        elif cmd == "watch":
            async for s in c.watch_check_status(argv[1]):
                print(asdict(s), flush=True)
        else:
            raise SystemExit(__doc__)
    finally:
        await client.close()
        cache.close()


def main() -> None:
    if len(sys.argv) < 2:
        raise SystemExit(__doc__)
    if sys.argv[1] == "worker":
        asyncio.run(run_worker())
    else:
        asyncio.run(run_cli(sys.argv[1:]))


if __name__ == "__main__":
    main()
