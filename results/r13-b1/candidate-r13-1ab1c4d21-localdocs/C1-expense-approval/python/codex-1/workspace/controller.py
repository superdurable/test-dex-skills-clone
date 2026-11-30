"""Command-line controller and worker entry point for expense claims."""

import argparse
import asyncio
import hashlib
import json
import logging
import os
import signal
from dataclasses import asdict
from decimal import Decimal, DecimalException
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Awaitable, Callable, TypeVar
from uuid import uuid4

import grpc
from dex import (
    AsyncClient,
    AsyncWorker,
    BlobCache,
    BlobCacheConfig,
    ClientOptions,
    DexServiceError,
    FlowAlreadyStartedError,
    FlowClosingError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    PullWorkerOptions,
    Registry,
    RequestTimeoutError,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    WorkerOptions,
    open_blob_cache,
)

from expense_flow import (
    PAYMENT_NUMBER,
    PAYROLL_ERROR,
    STATE,
    Claim,
    Decision,
    DecisionReply,
    ExpenseClaimFlow,
    claim_id,
    current_status,
    initial_state,
)


Result = TypeVar("Result")


class ActionUnconfirmed(RuntimeError):
    """Dex did not confirm whether the mutation committed."""


def fingerprint(value: dict) -> str:
    payload = json.dumps(value, sort_keys=True, ensure_ascii=True).encode("ascii")
    return hashlib.sha256(payload).hexdigest()


async def invoke_mutation(operation: Callable[[], Awaitable[Result]]) -> Result:
    """Retry transient Dex errors with the request ID captured by the caller."""
    for attempt in range(10):
        try:
            return await asyncio.wait_for(operation(), timeout=5)
        except (TimeoutError, RequestTimeoutError, DexServiceError) as error:
            transient = isinstance(error, (TimeoutError, RequestTimeoutError, RpcLockConflictError))
            if isinstance(error, DexServiceError):
                transient |= error.code in (grpc.StatusCode.UNAVAILABLE, grpc.StatusCode.DEADLINE_EXCEEDED)
            if not transient:
                raise
            if attempt == 9:
                raise ActionUnconfirmed(
                    "Dex could not confirm the action. Retry with the same inputs and request ID."
                ) from error
            await asyncio.sleep(min(0.025 * 2**attempt, 0.5))


class ExpenseController:
    def __init__(self, client: AsyncClient, flow: ExpenseClaimFlow) -> None:
        self.client = client
        self.flow = flow

    async def submit(self, claim: Claim) -> dict:
        flow_id = claim_id(claim.claim_number)
        options = StartFlowOptions(
            id_reuse_policy=IdReusePolicy.DISALLOW,
            ignore_already_started=True,
            request_id=fingerprint(asdict(claim)),
        ).with_attribute(STATE, initial_state(claim))
        try:
            run_id = await invoke_mutation(
                lambda: self.client.start_flow(self.flow, flow_id, claim, options)
            )
        except FlowAlreadyStartedError as error:
            raise ValueError("Claim number already exists with different submission details") from error
        return {"claim_number": claim.claim_number, "flow_id": flow_id, "run_id": run_id}

    async def decide(
        self, claim_number: str, decision: Decision, request_id: str
    ) -> DecisionReply:
        flow_id = claim_id(claim_number)
        options = RPCInvokeOptions(
            request_id=fingerprint({"operation": request_id, **asdict(decision)})
        )
        try:
            return await invoke_mutation(
                lambda: self.client.invoke_rpc(self.flow.decide, flow_id, decision, options=options)
            )
        except (FlowClosingError, FlowNotActiveOrNotFoundError):
            values = await self.client.get_attributes(flow_id, STATE, PAYMENT_NUMBER)
            state = values[STATE]
            return DecisionReply(
                False, current_status(state, values.get(PAYMENT_NUMBER)), "claim is closed"
            )

    async def status(self, claim_number: str, actor: str) -> dict:
        values = await self.client.get_attributes(
            claim_id(claim_number), STATE, PAYMENT_NUMBER, PAYROLL_ERROR
        )
        state = values[STATE]
        claim = state.claim
        if actor not in (claim.employee, claim.manager, claim.finance_director):
            raise PermissionError("Claim is visible to its employee, manager and finance director")
        payment_number = values.get(PAYMENT_NUMBER)
        status = current_status(state, payment_number)
        approver = {
            "awaiting_manager": {"role": "manager", "actor": claim.manager},
            "awaiting_finance_director": {
                "role": "finance_director", "actor": claim.finance_director
            },
        }.get(status)
        return {
            "claim_number": claim.claim_number,
            "employee": claim.employee,
            "manager": claim.manager,
            "finance_director": claim.finance_director,
            "amount_usd": f"{Decimal(claim.amount_cents) / 100:.2f}",
            "description": claim.description,
            "status": status,
            "approver": approver,
            "manager_deadline": state.manager_deadline,
            "decision": asdict(state.decision) if state.decision is not None else None,
            "payment_number": payment_number,
            "payroll_error": values.get(PAYROLL_ERROR),
        }


def usd_cents(text: str) -> int:
    try:
        amount = Decimal(text)
        if not amount.is_finite() or amount <= 0 or amount >= Decimal("1e16"):
            raise ValueError
        exact_amount = amount.quantize(Decimal("0.01"))
        if exact_amount != amount:
            raise ValueError
        return int(exact_amount * 100)
    except (DecimalException, ValueError) as error:
        raise argparse.ArgumentTypeError(
            "Enter a positive USD amount below 10 quadrillion with at most two decimal places"
        ) from error


def nonempty(text: str) -> str:
    if not text.strip():
        raise argparse.ArgumentTypeError("Value must contain text")
    return text


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--server", default=os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the Dex worker")

    submit = commands.add_parser("submit", help="Submit an expense claim")
    submit.add_argument("claim_number", type=nonempty)
    submit.add_argument("--employee", required=True, type=nonempty)
    submit.add_argument("--manager", required=True, type=nonempty)
    submit.add_argument("--amount-usd", required=True, type=usd_cents)
    submit.add_argument("--description", required=True, type=nonempty)

    decide = commands.add_parser("decide", help="Approve or reject a claim")
    decide.add_argument("claim_number", type=nonempty)
    decide.add_argument("--actor", required=True, type=nonempty)
    decide.add_argument("--role", required=True, choices=["manager", "finance_director"])
    decide.add_argument("--outcome", required=True, choices=["approved", "rejected"])
    decide.add_argument("--comment")
    decide.add_argument("--request-id", help="Reuse the same ID to retry the same decision")

    status = commands.add_parser("status", help="Read current claim state")
    status.add_argument("claim_number", type=nonempty)
    status.add_argument("--actor", required=True, type=nonempty)
    return parser.parse_args()


async def run_worker(registry: Registry, cache: BlobCache, server: str) -> None:
    worker = AsyncWorker(
        registry,
        cache,
        WorkerOptions(server_address=server, pull=PullWorkerOptions(max_concurrent_tasks=16)),
    )
    loop = asyncio.get_running_loop()
    stop = asyncio.Event()
    for signum in (signal.SIGINT, signal.SIGTERM):
        loop.add_signal_handler(signum, stop.set)
    worker_task = asyncio.create_task(worker.start())
    stop_task = asyncio.create_task(stop.wait())
    try:
        await worker.wait_pull_registered(timeout=30)
        print(json.dumps({"worker": "ready", "server": server, "pid": os.getpid()}), flush=True)
        await asyncio.wait((worker_task, stop_task), return_when=asyncio.FIRST_COMPLETED)
    finally:
        stop_task.cancel()
        await worker.close()
        await worker_task


async def run(args: argparse.Namespace) -> int:
    payroll_url = None
    if args.command == "worker":
        payroll_url = os.environ.get("DEX_TEST_SERVICES_URL", "").strip().rstrip("/")
        if not payroll_url:
            raise ValueError("Set DEX_TEST_SERVICES_URL to the provided payroll service base URL")

    flow = ExpenseClaimFlow(payroll_url)
    registry = Registry([flow], allow_async_handlers=True)
    cache_root = Path(__file__).parent / ".dex"
    cache_root.mkdir(exist_ok=True)
    with TemporaryDirectory(prefix="blob-cache-", dir=cache_root) as cache_dir:
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        try:
            if args.command == "worker":
                await run_worker(registry, cache, args.server)
                return 0

            client = AsyncClient(registry, cache, ClientOptions(server_address=args.server))
            controller = ExpenseController(client, flow)
            try:
                if args.command == "submit":
                    finance = os.environ.get("EXPENSE_FINANCE_DIRECTOR", "").strip()
                    if not finance:
                        raise ValueError("Set EXPENSE_FINANCE_DIRECTOR to the finance director's actor ID")
                    claim = Claim(
                        args.claim_number, args.employee, args.manager,
                        finance, args.amount_usd, args.description,
                    )
                    result = await controller.submit(claim)
                elif args.command == "decide":
                    request_id = args.request_id or uuid4().hex
                    decision = Decision(args.role, args.actor, args.outcome, args.comment)
                    try:
                        reply = await controller.decide(args.claim_number, decision, request_id)
                    except ActionUnconfirmed as error:
                        raise ActionUnconfirmed(f"{error} Decision request ID {request_id}") from error
                    print(json.dumps({"request_id": request_id, **asdict(reply)}))
                    return 0 if reply.accepted else 2
                else:
                    result = await asyncio.wait_for(controller.status(args.claim_number, args.actor), 10)
                print(json.dumps(result))
                return 0
            finally:
                await client.close()
        finally:
            cache.close()


def main() -> int:
    args = parse_args()
    logging.basicConfig(level=logging.WARNING)
    try:
        return asyncio.run(run(args))
    except FlowNotFoundError:
        print(json.dumps({"error": "Claim not found"}))
    except (DexServiceError, RuntimeError, TimeoutError, ValueError, PermissionError) as error:
        print(json.dumps({"error": str(error) or type(error).__name__}))
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
