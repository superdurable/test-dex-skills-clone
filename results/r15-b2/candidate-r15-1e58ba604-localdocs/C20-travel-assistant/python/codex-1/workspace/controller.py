import argparse
import asyncio
import hashlib
import json
import os
import signal
from contextlib import asynccontextmanager
from dataclasses import asdict
from datetime import timedelta
from tempfile import TemporaryDirectory
from uuid import uuid4

import httpx
from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError,
    FlowConfig, IdReusePolicy, LongPollTimeoutError, PullWorkerOptions, Registry,
    RequestTimeoutError, RpcLockConflictError, RPCInvokeOptions, StartFlowOptions,
    StepDurability, WorkerOptions, open_blob_cache,
)

from transcript import Transcript, state_directory
from travel_flow import EMPLOYEE, LIVE, TravelConversation
from travel_services import TravelServices
from travel_types import Approval, Message, Snapshot


def flow_id_for(employee: str) -> str:
    if not employee.strip() or len(employee) > 200:
        raise ValueError("Employee must be a nonempty identifier of at most 200 characters")
    return "travel-" + hashlib.sha256(employee.encode()).hexdigest()


class TravelController:
    def __init__(self, client: AsyncClient, flow: TravelConversation, history: Transcript):
        self.client = client
        self.flow = flow
        self.history = history

    async def start(self, employee: str) -> dict:
        flow_id = flow_id_for(employee)
        run_id = await self.client.start_flow(
            self.flow, flow_id, None,
            StartFlowOptions(
                id_reuse_policy=IdReusePolicy.DISALLOW, ignore_already_started=True,
                request_id=flow_id,
                config_override=FlowConfig(
                    step_durability=StepDurability.SYNC,
                    history_window_events=10000,
                    delete_expired_history_objects=True,
                ),
            ).with_attribute(EMPLOYEE, employee),
        )
        return {"flow_id": flow_id, "run_id": run_id}

    async def _mutate(self, rpc, employee: str, value, request_id: str | None = None):
        options = RPCInvokeOptions(request_id=request_id or str(uuid4()))
        for attempt in range(12):
            try:
                return await self.client.invoke_rpc(rpc, flow_id_for(employee), value, options=options)
            except RpcLockConflictError:
                if attempt == 11:
                    raise
                await asyncio.sleep(min(0.01 * 2**attempt, 0.25))

    async def send(self, employee: str, text: str, message_id: str | None = None) -> str:
        message_id = message_id or str(uuid4())
        return await self._mutate(
            self.flow.send_message, employee, Message(message_id, text), f"message:{message_id}",
        )

    async def set_model(self, employee: str, model: str) -> str:
        return await self._mutate(self.flow.set_model, employee, model)

    async def approve(self, employee: str, request_id: str, approved: bool = True) -> bool:
        return await self._mutate(
            self.flow.decide_approval, employee, Approval(request_id, approved),
        )

    async def stop(self, employee: str, turn_id: str) -> bool:
        return await self._mutate(self.flow.stop_answer, employee, turn_id)

    async def snapshot(self, employee: str) -> Snapshot:
        return await self.client.invoke_rpc(self.flow.get_snapshot, flow_id_for(employee))

    async def state(self, employee: str, after: int = 0, limit: int = 50) -> dict:
        if after < 0 or not 1 <= limit <= 100:
            raise ValueError("History needs a nonnegative cursor and a limit of 1 to 100")
        view = await self.snapshot(employee)
        page = await asyncio.to_thread(
            self.history.read, view.run_id, after, view.saved_count, limit,
        )
        if view.active:
            for seq, entry in enumerate(view.active.entries, start=view.saved_count + 1):
                if seq > after and len(page) < limit:
                    page.append({"seq": seq, "turn_id": view.active.id, **asdict(entry)})
        total = view.saved_count + (len(view.active.entries) if view.active else 0)
        return {
            **asdict(view), "history": page, "history_count": total,
            "next_after": page[-1]["seq"] if page else after,
            "has_more": bool(page and page[-1]["seq"] < total),
        }

    async def stream(self, employee: str, resume_token: str = "", timeout: float = 5) -> dict | None:
        if not 0 < timeout <= 30:
            raise ValueError("Stream timeout must be between 0 and 30 seconds")
        try:
            item = await self.client.read_stream(
                flow_id_for(employee), LIVE, resume_token, timedelta(seconds=timeout),
            )
        except (LongPollTimeoutError, RequestTimeoutError):
            return None
        return {"resume_token": item.resume_token, **asdict(item.value)}


@asynccontextmanager
async def application():
    directory = state_directory()
    transcript = Transcript(directory / "transcript.sqlite3")
    address = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    async with httpx.AsyncClient(
        base_url=os.environ.get("DEX_TEST_SERVICES_URL", ""), timeout=20,
    ) as http:
        flow = TravelConversation(TravelServices(http), transcript)
        registry = Registry([flow], allow_async_handlers=True)
        with TemporaryDirectory(prefix="cache-", dir=directory) as cache_directory:
            cache = open_blob_cache(BlobCacheConfig(cache_directory, 64 * 1024 * 1024))
            client = AsyncClient(registry, cache, ClientOptions(server_address=address))
            try:
                yield TravelController(client, flow, transcript), registry, cache, address
            finally:
                await client.close()
                cache.close()


async def run_worker(transcript, registry, cache, address) -> None:
    if not os.environ.get("DEX_TEST_SERVICES_URL"):
        raise ValueError("Set DEX_TEST_SERVICES_URL to the provided service base URL")
    await asyncio.to_thread(transcript.initialize)
    worker = AsyncWorker(
        registry, cache, WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(max_concurrent_tasks=16, reserved_rpc_tasks=4),
        ),
    )
    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    for signum in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(signum, shutdown.set)
    running = asyncio.create_task(worker.start())
    wait_to_stop = asyncio.create_task(shutdown.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("Travel worker ready", flush=True)
        await asyncio.wait((running, wait_to_stop), return_when=asyncio.FIRST_COMPLETED)
    finally:
        wait_to_stop.cancel()
        await worker.close()
        await running


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Durable company travel assistant")
    actions = parser.add_subparsers(dest="action", required=True)
    actions.add_parser("worker")
    for name in ("start", "send", "model", "approve", "reject", "stop", "state", "stream"):
        sub = actions.add_parser(name)
        sub.add_argument("employee")
        if name == "send":
            sub.add_argument("text")
            sub.add_argument("--message-id")
        elif name == "model":
            sub.add_argument("name", choices=("fast", "careful"))
        elif name in ("approve", "reject"):
            sub.add_argument("request_id")
        elif name == "stop":
            sub.add_argument("turn_id")
        elif name == "state":
            sub.add_argument("--after", type=int, default=0)
            sub.add_argument("--limit", type=int, default=50)
        elif name == "stream":
            sub.add_argument("--resume-token", default="")
            sub.add_argument("--timeout", type=float, default=5)
    return parser.parse_args()


async def main(args: argparse.Namespace) -> None:
    async with application() as (controller, registry, cache, address):
        if args.action == "worker":
            await run_worker(controller.history, registry, cache, address)
            return
        employee = args.employee
        match args.action:
            case "start":
                result = await controller.start(employee)
            case "send":
                result = {"message_id": await controller.send(employee, args.text, args.message_id)}
            case "model":
                result = {"model": await controller.set_model(employee, args.name)}
            case "approve" | "reject":
                result = {"accepted": await controller.approve(
                    employee, args.request_id, args.action == "approve",
                )}
            case "stop":
                result = {"accepted": await controller.stop(employee, args.turn_id)}
            case "state":
                result = await controller.state(employee, args.after, args.limit)
            case "stream":
                result = await controller.stream(employee, args.resume_token, args.timeout)
        print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    cli_args = arguments()
    try:
        asyncio.run(main(cli_args))
    except (ValueError, DexServiceError) as error:
        raise SystemExit(str(error)) from error
