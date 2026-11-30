"""Run the reminder Worker or operate a reminder Flow from the command line."""

import argparse
import asyncio
import json
import os
import signal
from dataclasses import asdict, dataclass
from datetime import datetime, timedelta
from hashlib import sha256
from pathlib import Path

import grpc
import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowClosingError,
    FlowConfig,
    FlowNotActiveOrNotFoundError,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    StepDurability,
    WorkerOptions,
    open_blob_cache,
)

from refill_flow import (
    FIRST_REMINDER_AT,
    NEXT_REMINDER_AT,
    REMINDERS_SENT,
    STOP_REASON,
    UNREADABLE_FIRST_TIME,
    PrescriptionFill,
    PrescriptionRefillFlow,
)


@dataclass(frozen=True)
class ReminderState:
    fill_id: str
    first_reminder_at: datetime | None
    unreadable_first_time: bool | None
    next_reminder_at: datetime | None
    reminders_sent: int
    stop_reason: str | None


def refill_flow_id(fill_id: str) -> str:
    return f"refill-{fill_id}"


class ReminderController:
    def __init__(self, client: AsyncClient, flow: PrescriptionRefillFlow) -> None:
        self.client = client
        self.flow = flow

    async def start(self, fill: PrescriptionFill) -> str:
        if not fill.fill_id.strip() or not fill.phone_number.strip():
            raise ValueError("fill ID and phone number must be non-empty")
        # Repeating an identical start is safe. A conflicting start for the
        # same fill ID is rejected by Dex while the original run is retained.
        payload = json.dumps(asdict(fill), sort_keys=True).encode("utf-8")
        return await self.client.start_flow(
            self.flow,
            refill_flow_id(fill.fill_id),
            fill,
            StartFlowOptions(
                request_id=f"start-{sha256(payload).hexdigest()}",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
                config_override=FlowConfig(step_durability=StepDurability.SYNC),
            ),
        )

    async def refill(self, fill_id: str) -> str:
        return await self._end(fill_id, "refill")

    async def stop(self, fill_id: str) -> str:
        return await self._end(fill_id, "stop")

    async def _end(self, fill_id: str, action: str) -> str:
        handler = self.flow.record_refill if action == "refill" else self.flow.record_sms_stop
        options = RPCInvokeOptions(request_id=f"end-{action}")
        backoff = 0.05
        async with asyncio.timeout(30):
            while True:
                try:
                    return await self.client.invoke_rpc(
                        handler, refill_flow_id(fill_id), options=options
                    )
                except (FlowNotActiveOrNotFoundError, FlowClosingError):
                    state = await self.status(fill_id)
                    if state.stop_reason:
                        return state.stop_reason
                    raise
                except RpcLockConflictError:
                    pass
                except DexServiceError as error:
                    if error.code not in (
                        grpc.StatusCode.UNAVAILABLE,
                        grpc.StatusCode.DEADLINE_EXCEEDED,
                    ):
                        raise
                await asyncio.sleep(backoff)
                backoff = min(1, backoff * 2)

    async def status(self, fill_id: str) -> ReminderState:
        attributes = await self.client.get_attributes(
            refill_flow_id(fill_id),
            FIRST_REMINDER_AT,
            UNREADABLE_FIRST_TIME,
            NEXT_REMINDER_AT,
            REMINDERS_SENT,
            STOP_REASON,
        )
        reason = attributes.get(STOP_REASON)
        return ReminderState(
            fill_id=fill_id,
            first_reminder_at=attributes.get(FIRST_REMINDER_AT),
            unreadable_first_time=attributes.get(UNREADABLE_FIRST_TIME),
            next_reminder_at=None if reason else attributes.get(NEXT_REMINDER_AT),
            reminders_sent=attributes.get(REMINDERS_SENT, 0),
            stop_reason=reason,
        )


async def run_worker(server: str, cache_dir: Path, gateway_url: str) -> None:
    async with httpx.AsyncClient(
        base_url=gateway_url, timeout=10.0, trust_env=False
    ) as gateway:
        flow = PrescriptionRefillFlow(gateway)
        registry = Registry([flow], allow_async_handlers=True)
        cache = open_blob_cache(BlobCacheConfig(str(cache_dir), 64 << 20))
        try:
            worker = AsyncWorker(
                registry,
                cache,
                WorkerOptions(
                    server_address=server,
                    pull=PullWorkerOptions(max_concurrent_tasks=16, reserved_rpc_tasks=2),
                ),
            )
            shutdown = asyncio.Event()
            loop = asyncio.get_running_loop()
            for signum in (signal.SIGINT, signal.SIGTERM):
                loop.add_signal_handler(signum, shutdown.set)
            worker_task = asyncio.create_task(worker.start())
            shutdown_task = asyncio.create_task(shutdown.wait())
            try:
                await worker.wait_pull_registered(timeout=20)
                print(json.dumps({"worker": "ready", "server": server, "pid": os.getpid()}), flush=True)
                await asyncio.wait(
                    (worker_task, shutdown_task), return_when=asyncio.FIRST_COMPLETED
                )
            finally:
                shutdown_task.cancel()
                await asyncio.gather(shutdown_task, return_exceptions=True)
                for signum in (signal.SIGINT, signal.SIGTERM):
                    loop.remove_signal_handler(signum)
                await worker.close()
                await worker_task
        finally:
            cache.close()


async def run_command(args: argparse.Namespace) -> None:
    cache_dir = Path(".dex") / f"{args.command}-cache"
    cache_dir.parent.mkdir(exist_ok=True)
    if args.command == "worker":
        gateway_url = os.environ.get("DEX_TEST_SERVICES_URL", "").strip()
        if not gateway_url:
            raise ValueError("set DEX_TEST_SERVICES_URL before starting the Worker")
        await run_worker(args.server, cache_dir, gateway_url)
        return

    flow = PrescriptionRefillFlow()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(str(cache_dir), 64 << 20))
    try:
        async with AsyncClient(registry, cache, ClientOptions(server_address=args.server)) as client:
            controller = ReminderController(client, flow)
            async with asyncio.timeout(35):
                if args.command == "start":
                    run_id = await controller.start(
                        PrescriptionFill(args.fill_id, args.phone_number, args.first_reminder)
                    )
                    result = {"flow_id": refill_flow_id(args.fill_id), "run_id": run_id}
                elif args.command == "status":
                    result = asdict(await controller.status(args.fill_id))
                else:
                    end = controller.refill if args.command == "refill" else controller.stop
                    result = {"fill_id": args.fill_id, "stop_reason": await end(args.fill_id)}
            print(json.dumps(
                result,
                default=lambda value: value.isoformat(),
                sort_keys=True,
            ))
    finally:
        cache.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default=os.getenv("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the reminder Worker")
    start = commands.add_parser("start", help="record a prescription fill")
    start.add_argument("fill_id")
    start.add_argument("phone_number")
    start.add_argument("first_reminder", help="local date, time and IANA zone, in quotes")
    for action, help_text in (
        ("refill", "record a refill"),
        ("stop", "record a patient's SMS STOP reply"),
        ("status", "read committed reminder state"),
    ):
        commands.add_parser(action, help=help_text).add_argument("fill_id")
    args = parser.parse_args()
    try:
        asyncio.run(run_command(args))
    except (DexServiceError, ValueError, TimeoutError) as error:
        parser.exit(1, f"{args.command}: {error or 'operation timed out'}\n")


if __name__ == "__main__":
    main()
