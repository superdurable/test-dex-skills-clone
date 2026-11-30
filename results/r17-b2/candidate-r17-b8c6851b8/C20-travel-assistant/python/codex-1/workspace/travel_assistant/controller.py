"""Trusted controller and Dex Worker entry point."""

import argparse
import asyncio
from collections.abc import Callable
from contextlib import asynccontextmanager
from dataclasses import asdict, is_dataclass
from datetime import timedelta
import hashlib
import json
import os
from pathlib import Path
import signal
import sys
from uuid import uuid4

import httpx
from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, DexServiceError,
    IdReusePolicy, LongPollTimeoutError, PullWorkerOptions, Registry,
    RPCInvokeOptions, RpcLockConflictError, StartFlowOptions, WorkerOptions, open_blob_cache,
)

from .data import MODELS, Action, Approval, Archive, Live, Message, Page, PageRequest, Snapshot
from .process import EMPLOYEE, LIVE, TravelConversation
from .services import Services


def conversation_id(employee: str) -> str:
    if not employee.strip() or len(employee) > 250:
        raise ValueError("Supply a stable employee ID of 1 to 250 characters.")
    return "travel-" + hashlib.sha256(employee.encode()).hexdigest()


class Controller:
    def __init__(self, client: AsyncClient, flow: TravelConversation):
        self.client = client
        self.flow = flow

    async def start(self, employee: str) -> str:
        flow_id = conversation_id(employee)
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            ignore_already_started=True,
            request_id=flow_id,
        ).with_attribute(EMPLOYEE, employee)
        return await self.client.start_flow(self.flow, flow_id, None, options)

    async def _mutate(
        self, method: Callable, employee: str, payload: object, request_id: str | None,
    ) -> Action:
        flow_id = conversation_id(employee)
        rpc_id = f"{method.__name__}-{request_id}" if request_id else uuid4().hex
        options = RPCInvokeOptions(request_id=rpc_id)
        # Dex servers before 0.1.38 report contention without waiting.
        deadline = asyncio.get_running_loop().time() + 5
        delay = 0.02
        while True:
            try:
                return await self.client.invoke_rpc(method, flow_id, payload, options=options)
            except RpcLockConflictError:
                if asyncio.get_running_loop().time() >= deadline:
                    raise
                await asyncio.sleep(delay)
                delay = min(delay * 2, 0.25)

    async def send(self, employee: str, text: str, *, request_id: str | None = None) -> Action:
        return await self._mutate(self.flow.send, employee, Message(text), request_id)

    async def choose_model(self, employee: str, model: str, *, request_id: str | None = None) -> Action:
        return await self._mutate(self.flow.set_model, employee, model, request_id)

    async def decide(
        self, employee: str, tool_request_id: str, approved: bool, *, request_id: str | None = None,
    ) -> Action:
        return await self._mutate(
            self.flow.decide_approval, employee, Approval(tool_request_id, approved), request_id,
        )

    async def stop(self, employee: str, turn_id: str, *, request_id: str | None = None) -> Action:
        return await self._mutate(self.flow.stop, employee, turn_id, request_id)

    async def state(self, employee: str) -> Snapshot:
        return await self.client.invoke_rpc(self.flow.get_state, conversation_id(employee))

    async def history(self, employee: str, *, before: int = 0, limit: int = 30) -> Page:
        if before < 0 or not 1 <= limit <= 100:
            raise ValueError("Use a nonnegative cursor and a page size from 1 to 100.")
        return await self.client.invoke_rpc(
            self.flow.get_history, conversation_id(employee), PageRequest(before, limit),
        )

    async def read_live(
        self, employee: str, *, after: str = "", timeout: float = 5,
    ) -> tuple[str, Live]:
        if not 1 <= timeout <= 60:
            raise ValueError("Live read timeout must be between 1 and 60 seconds.")
        message = await self.client.read_stream(
            conversation_id(employee), LIVE, after, timedelta(seconds=timeout),
        )
        return message.resume_token, message.value


@asynccontextmanager
async def application(address: str, data_dir: Path, *, worker: bool = False):
    service_url = os.environ.get("DEX_TEST_SERVICES_URL")
    if worker and not service_url:
        raise ValueError("Set DEX_TEST_SERVICES_URL before starting the worker.")
    cache_dir = data_dir / ("worker-cache" if worker else "client-cache")
    cache_dir.mkdir(parents=True, exist_ok=True)
    archive = Archive(data_dir / "transcript.sqlite3")
    if worker:
        await asyncio.to_thread(archive.initialize)
    async with httpx.AsyncClient(base_url=service_url or "", timeout=httpx.Timeout(45, connect=5)) as http:
        flow = TravelConversation(Services(http), archive)
        registry = Registry([flow], allow_async_handlers=True)
        cache = open_blob_cache(BlobCacheConfig(str(cache_dir), 256 * 1024 * 1024))
        client = AsyncClient(registry, cache, ClientOptions(server_address=address))
        try:
            yield Controller(client, flow), registry, cache
        finally:
            try:
                await client.close()
            finally:
                cache.close()


async def serve_worker(address: str, data_dir: Path) -> None:
    async with application(address, data_dir, worker=True) as (_, registry, cache):
        worker = AsyncWorker(registry, cache, WorkerOptions(
            server_address=address,
            pull=PullWorkerOptions(max_concurrent_tasks=16, reserved_rpc_tasks=4),
        ))
        shutdown = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, shutdown.set)
        runner = asyncio.create_task(worker.start())
        ready = asyncio.create_task(worker.wait_pull_registered(timeout=30))
        stopped = asyncio.create_task(shutdown.wait())
        try:
            await asyncio.wait((ready, runner, stopped), return_when=asyncio.FIRST_COMPLETED)
            if runner.done():
                await runner
                return
            if stopped.done():
                return
            await ready
            print(f"Worker ready for {address} (PID {os.getpid()})", file=sys.stderr, flush=True)
            await asyncio.wait((runner, stopped), return_when=asyncio.FIRST_COMPLETED)
        finally:
            ready.cancel()
            stopped.cancel()
            await worker.close()
            await asyncio.gather(ready, stopped, return_exceptions=True)
            await runner
            for sig in (signal.SIGINT, signal.SIGTERM):
                loop.remove_signal_handler(sig)


def arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--address", default=os.environ.get("DEX_ADDRESS", "127.0.0.1:8801"))
    parser.add_argument("--data-dir", type=Path, default=Path(
        os.environ.get("TRAVEL_DATA_DIR", ".travel-data"),
    ))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker")

    def command(name: str, *, mutation: bool = False) -> argparse.ArgumentParser:
        operation = commands.add_parser(name)
        operation.add_argument("employee")
        if mutation:
            operation.add_argument("--request-id")
        return operation

    command("start")
    command("send", mutation=True).add_argument("text")
    command("model", mutation=True).add_argument("model", choices=MODELS)
    command("approve", mutation=True).add_argument("tool_request_id")
    command("decline", mutation=True).add_argument("tool_request_id")
    command("stop", mutation=True).add_argument("turn_id")
    command("state")
    history = command("history")
    history.add_argument("--before", type=int, default=0)
    history.add_argument("--limit", type=int, default=30)
    stream = command("live")
    stream.add_argument("--after", default="")
    stream.add_argument("--timeout", type=float, default=5)
    return parser.parse_args()


async def run(args: argparse.Namespace) -> int:
    if args.command == "worker":
        await serve_worker(args.address, args.data_dir)
        return 0
    async with application(args.address, args.data_dir) as (controller, _, _):
        employee = args.employee
        async with asyncio.timeout(75):
            match args.command:
                case "start":
                    result = {
                        "flow_id": conversation_id(employee),
                        "run_id": await controller.start(employee),
                    }
                case "send":
                    result = await controller.send(employee, args.text, request_id=args.request_id)
                case "model":
                    result = await controller.choose_model(employee, args.model, request_id=args.request_id)
                case "approve" | "decline":
                    result = await controller.decide(
                        employee, args.tool_request_id, args.command == "approve",
                        request_id=args.request_id,
                    )
                case "stop":
                    result = await controller.stop(employee, args.turn_id, request_id=args.request_id)
                case "state":
                    result = await controller.state(employee)
                case "history":
                    result = await controller.history(employee, before=args.before, limit=args.limit)
                case "live":
                    try:
                        cursor, event = await controller.read_live(
                            employee, after=args.after, timeout=args.timeout,
                        )
                        result = {"after": cursor, "event": asdict(event)}
                    except LongPollTimeoutError:
                        result = {"after": args.after, "event": None}
    print(json.dumps(asdict(result) if is_dataclass(result) else result, ensure_ascii=False))
    return int(isinstance(result, Action) and not result.accepted)


def main() -> None:
    try:
        raise SystemExit(asyncio.run(run(arguments())))
    except (DexServiceError, TimeoutError, ValueError) as error:
        print(f"{type(error).__name__}: {error}", file=sys.stderr)
        raise SystemExit(1) from error


if __name__ == "__main__":
    main()
