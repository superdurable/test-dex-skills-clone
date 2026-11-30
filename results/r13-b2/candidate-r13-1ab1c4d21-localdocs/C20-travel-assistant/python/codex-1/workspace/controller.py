"""Internal Python controller and JSON command-line entry point."""
import argparse
import asyncio
import hashlib
import json
import os
import signal
import sys
from contextlib import asynccontextmanager
from dataclasses import asdict
from datetime import timedelta
from pathlib import Path
from uuid import uuid4

import httpx
from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError, FlowConfig, IdReusePolicy,
    LongPollTimeoutError, PullWorkerOptions, Registry, RPCInvokeOptions,
    RpcLockConflictError, StartFlowOptions, StepDurability, WorkerOptions, open_blob_cache,
)

from history import History
from records import ActionReply, Decision, Message, Snapshot
from services import TravelServices
from travel_flow import EMPLOYEE, LIVE, Employee, TravelConversation


def conversation_id(employee: str) -> str:
    if not employee or len(employee) > 256 or employee != employee.strip():
        raise ValueError("Supply a stable employee identifier of 1 to 256 characters.")
    return "travel-" + hashlib.sha256(employee.encode()).hexdigest()


class Controller:
    def __init__(self, client: AsyncClient, flow: TravelConversation, history: History):
        self.client = client
        self.flow = flow
        self.history = history

    async def start(self, employee: str) -> str:
        return await self.client.start_flow(
            self.flow, conversation_id(employee), Employee(employee),
            StartFlowOptions(
                id_reuse_policy=IdReusePolicy.DISALLOW,
                ignore_already_started=True,
                request_id="open-travel-conversation",
                config_override=FlowConfig(step_durability=StepDurability.SYNC),
            ).with_attribute(EMPLOYEE, employee),
        )

    async def _action(self, method, employee: str, value, request_id: str) -> ActionReply:
        options = RPCInvokeOptions(request_id=request_id)
        for attempt in range(8):
            try:
                return await self.client.invoke_rpc(method, conversation_id(employee), value, options=options)
            except RpcLockConflictError:
                if attempt == 7:
                    raise
                await asyncio.sleep(min(0.02 * 2 ** attempt, 0.25))
        raise AssertionError("Action retry loop exited unexpectedly.")

    async def send(self, employee: str, text: str, message_id: str | None = None) -> ActionReply:
        message_id = message_id or uuid4().hex
        if len(message_id) > 100:
            raise ValueError("A message ID can have at most 100 characters.")
        return await self._action(
            self.flow.send_message, employee, Message(message_id, text), f"message:{message_id}",
        )

    async def select_model(self, employee: str, model: str) -> ActionReply:
        return await self._action(self.flow.select_model, employee, model, f"model:{uuid4().hex}")

    async def decide(self, employee: str, request_id: str, approved: bool) -> ActionReply:
        if type(approved) is not bool:
            raise ValueError("An explicit approve or deny decision is required.")
        return await self._action(
            self.flow.decide_approval, employee, Decision(request_id, approved), f"approval:{uuid4().hex}",
        )

    async def stop(self, employee: str, turn_id: str) -> ActionReply:
        return await self._action(self.flow.stop_answer, employee, turn_id, f"stop:{uuid4().hex}")

    async def snapshot(self, employee: str) -> Snapshot:
        return await self.client.invoke_rpc(self.flow.get_state, conversation_id(employee))

    async def state(self, employee: str, limit: int = 30, before: int | None = None) -> dict:
        snapshot = await self.snapshot(employee)
        history = await asyncio.to_thread(
            self.history.page, snapshot.run_id, snapshot.archived_turns, limit, before,
        )
        return {"conversation": asdict(snapshot), "history": history}

    async def read_text(self, employee: str, cursor: str = "", timeout: float = 15):
        return await self.client.read_stream(
            conversation_id(employee), LIVE, resume_token=cursor, timeout=timedelta(seconds=timeout),
        )


@asynccontextmanager
async def application(address: str, data_dir: Path):
    """Supply identical definitions to the controller and the pull Worker."""
    data_dir.mkdir(parents=True, exist_ok=True)
    base_url = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
    history = History(data_dir / "travel.sqlite3")
    cache = open_blob_cache(BlobCacheConfig(str(data_dir / "blobs"), 256 * 1024 * 1024))
    try:
        async with httpx.AsyncClient(base_url=base_url, timeout=httpx.Timeout(20, connect=5)) as http:
            flow = TravelConversation(TravelServices(http), history)
            registry = Registry([flow], allow_async_handlers=True)
            client = AsyncClient(registry, cache, ClientOptions(server_address=address))
            try:
                yield Controller(client, flow, history), registry, cache
            finally:
                await client.close()
    finally:
        cache.close()


@asynccontextmanager
async def serving(controller: Controller, registry: Registry, cache, address: str):
    await asyncio.to_thread(controller.history.prepare)
    worker = AsyncWorker(registry, cache, WorkerOptions(
        server_address=address,
        pull=PullWorkerOptions(max_concurrent_tasks=32, reserved_rpc_tasks=8),
    ))
    task = asyncio.create_task(worker.start())
    registration = asyncio.create_task(worker.wait_pull_registered(timeout=20))
    try:
        done, _ = await asyncio.wait((task, registration), return_when=asyncio.FIRST_COMPLETED)
        if task in done:
            await task
            raise RuntimeError("The Worker exited before registering.")
        await registration
        yield task
    finally:
        if not registration.done():
            registration.cancel()
            await asyncio.gather(registration, return_exceptions=True)
        await worker.close()
        await task


async def run_worker(controller: Controller, registry: Registry, cache, address: str) -> None:
    shutdown = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(sig, shutdown.set)
    async with serving(controller, registry, cache, address) as worker:
        print(f"Travel Worker registered at {address}", file=sys.stderr, flush=True)
        stop = asyncio.create_task(shutdown.wait())
        try:
            done, _ = await asyncio.wait((worker, stop), return_when=asyncio.FIRST_COMPLETED)
            if worker in done:
                await worker
                raise RuntimeError("The Worker exited.")
        finally:
            stop.cancel()
            await asyncio.gather(stop, return_exceptions=True)


def parser() -> argparse.ArgumentParser:
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--address", default=os.getenv("DEX_ADDRESS", "127.0.0.1:8801"))
    cli.add_argument("--data-dir", type=Path, default=Path(os.getenv("TRAVEL_DATA_DIR", ".travel")))
    commands = cli.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the Dex pull Worker")
    for name in ("start", "send", "approve", "deny", "stop", "model", "state", "history", "stream"):
        command = commands.add_parser(name)
        command.add_argument("employee")
        if name == "send":
            command.add_argument("text")
            command.add_argument("--message-id")
        if name in {"approve", "deny"}:
            command.add_argument("request_id")
        if name == "stop":
            command.add_argument("turn_id")
        if name == "model":
            command.add_argument("model", choices=("fast", "careful"))
        if name in {"state", "history"}:
            command.add_argument("--before", type=int)
            command.add_argument("--limit", type=int, default=30)
        if name == "stream":
            command.add_argument("--cursor", default="")
            command.add_argument("--timeout", type=float, default=15)
    return cli


async def main(args: argparse.Namespace) -> int:
    async with application(args.address, args.data_dir) as (controller, registry, cache):
        if args.command == "worker":
            await run_worker(controller, registry, cache, args.address)
            return 0
        employee = args.employee
        if args.command == "start":
            result = {"conversation_id": conversation_id(employee), "run_id": await controller.start(employee)}
        elif args.command == "send":
            result = await controller.send(employee, args.text, args.message_id)
        elif args.command in {"approve", "deny"}:
            result = await controller.decide(employee, args.request_id, args.command == "approve")
        elif args.command == "stop":
            result = await controller.stop(employee, args.turn_id)
        elif args.command == "model":
            result = await controller.select_model(employee, args.model)
        elif args.command in {"state", "history"}:
            result = await controller.state(employee, args.limit, args.before)
            if args.command == "history":
                result = result["history"]
        else:
            try:
                event = await controller.read_text(employee, args.cursor, args.timeout)
                result = {"cursor": event.resume_token, **asdict(event.value)}
            except LongPollTimeoutError:
                result = {"cursor": args.cursor, "timeout": True}
        print(json.dumps(asdict(result) if isinstance(result, ActionReply) else result, ensure_ascii=False))
        return 1 if isinstance(result, ActionReply) and not result.accepted else 0


if __name__ == "__main__":
    try:
        raise SystemExit(asyncio.run(main(parser().parse_args())))
    except (DexServiceError, KeyError, ValueError) as error:
        print(str(error), file=sys.stderr)
        raise SystemExit(2) from error
