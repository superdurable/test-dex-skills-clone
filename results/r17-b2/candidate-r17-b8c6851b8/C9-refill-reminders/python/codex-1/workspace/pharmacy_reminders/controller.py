"""CLI and Python controller for prescription reminder Flows."""

import argparse
import asyncio
from dataclasses import asdict, dataclass
from datetime import datetime
from hashlib import sha256
import json
import os
import signal

import httpx
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCache,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from .flow import END_REASON, PROGRESS, EndReason, PrescriptionFill, PrescriptionReminderFlow

COMMAND_TIMEOUT_SECONDS = 40
END_TIMEOUT_SECONDS = 30


@dataclass(frozen=True)
class PrescriptionState:
    fill_id: str
    status: str
    end_reason: EndReason | None
    first_reminder_unreadable: bool | None
    next_reminder_at: datetime | None
    reminders_sent: int
    delivery_confirmation_pending: bool


class ReminderController:
    def __init__(self, client: AsyncClient, flow: PrescriptionReminderFlow) -> None:
        self.client = client
        self.flow = flow

    async def fill(self, fill_id: str, phone_number: str, first_reminder: str) -> str:
        flow_id = self.flow_id(fill_id)
        if not phone_number.strip():
            raise ValueError("Phone number is required")
        request = PrescriptionFill(phone_number, first_reminder)
        fingerprint = sha256(json.dumps(asdict(request), sort_keys=True).encode()).hexdigest()
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            request_id=f"fill-{fingerprint}",
            ignore_already_started=True,
        )
        return await self.client.start_flow(self.flow, flow_id, request, options)

    async def refill(self, fill_id: str) -> EndReason:
        return await self._end(fill_id, EndReason.REFILLED)

    async def stop(self, fill_id: str) -> EndReason:
        return await self._end(fill_id, EndReason.STOP)

    async def state(self, fill_id: str) -> PrescriptionState:
        values = await self.client.get_attributes(self.flow_id(fill_id), PROGRESS, END_REASON)
        reason = values.get(END_REASON)
        progress = values.get(PROGRESS)
        status = "ended" if reason else "active" if progress else "starting"
        return PrescriptionState(
            fill_id=fill_id,
            status=status,
            end_reason=reason,
            first_reminder_unreadable=progress.first_reminder_unreadable if progress else None,
            next_reminder_at=progress.next_reminder_at if progress and not reason else None,
            reminders_sent=progress.reminders_sent if progress else 0,
            delivery_confirmation_pending=bool(progress and progress.delivery_confirmation_pending),
        )

    async def _end(self, fill_id: str, reason: EndReason) -> EndReason:
        flow_id = self.flow_id(fill_id)
        options = RPCInvokeOptions(request_id=f"end-{reason.value}")
        delay = 0.05
        try:
            async with asyncio.timeout(END_TIMEOUT_SECONDS):
                while True:
                    try:
                        return await self.client.invoke_rpc(
                            self.flow.end_reminders, flow_id, reason, options=options
                        )
                    except RpcLockConflictError:
                        await asyncio.sleep(delay)
                        delay = min(delay * 2, 0.25)
        except (FlowNotActiveOrNotFoundError, FlowClosingError, TimeoutError):
            existing = (await self.state(fill_id)).end_reason
            if existing is None:
                raise
            return existing

    @staticmethod
    def flow_id(fill_id: str) -> str:
        if not fill_id.strip():
            raise ValueError("Fill ID is required")
        return f"prescription-reminders-{sha256(fill_id.encode()).hexdigest()}"


async def run_worker(registry: Registry, cache: BlobCache, address: str) -> None:
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(max_concurrent_tasks=16, reserved_rpc_tasks=4),
        ),
    )
    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, shutdown.set)
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("Reminder Worker ready", flush=True)
        stop_task = asyncio.create_task(shutdown.wait())
        try:
            await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
        finally:
            stop_task.cancel()
    finally:
        await worker.close()
        await worker_task
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.remove_signal_handler(sig)


async def run(args: argparse.Namespace) -> None:
    sms_url = os.environ.get("DEX_TEST_SERVICES_URL", "")
    if args.action == "worker" and not sms_url:
        raise ValueError("DEX_TEST_SERVICES_URL is required to run the Worker")
    async with httpx.AsyncClient(base_url=sms_url, trust_env=False) as sms:
        flow = PrescriptionReminderFlow(sms)
        registry = Registry([flow], allow_async_handlers=True)
        cache = open_blob_cache(BlobCacheConfig(args.cache_dir, 64 << 20))
        try:
            if args.action == "worker":
                await run_worker(registry, cache, args.dex_address)
                return

            client = AsyncClient(registry, cache, ClientOptions(server_address=args.dex_address))
            try:
                async with asyncio.timeout(COMMAND_TIMEOUT_SECONDS):
                    controller = ReminderController(client, flow)
                    if args.action == "fill":
                        run_id = await controller.fill(args.fill_id, args.phone_number, args.first_reminder)
                        result = {
                            "fill_id": args.fill_id,
                            "flow_id": controller.flow_id(args.fill_id),
                            "run_id": run_id,
                        }
                    elif args.action == "state":
                        result = asdict(await controller.state(args.fill_id))
                    else:
                        end = controller.refill if args.action == "refill" else controller.stop
                        result = {"fill_id": args.fill_id, "end_reason": await end(args.fill_id)}
                    print(json.dumps(result, default=datetime.isoformat))
            finally:
                await client.close()
        finally:
            cache.close()


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dex-address", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument("--cache-dir", default=os.environ.get("DEX_BLOB_CACHE_DIR", ".dex-blob-cache"))
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("worker", help="Serve the Dex Flow and RPCs")
    fill = commands.add_parser("fill", help="Start reminders for a prescription fill")
    fill.add_argument("fill_id")
    fill.add_argument("phone_number")
    fill.add_argument("first_reminder", help='Local time, e.g. "2026-12-01 09:00 Europe/Berlin"')
    for action in ("refill", "stop", "state"):
        commands.add_parser(action).add_argument("fill_id")
    try:
        asyncio.run(run(parser.parse_args()))
    except (DexServiceError, ValueError, TimeoutError) as error:
        parser.exit(1, f"{error or type(error).__name__}\n")


if __name__ == "__main__":
    main()
