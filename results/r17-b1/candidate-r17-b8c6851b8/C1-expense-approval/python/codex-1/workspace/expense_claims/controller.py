"""Controller and Worker entry point for expense claims."""

import argparse
import logging
import os
import re
import signal
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from hashlib import sha256
from threading import Event
from time import sleep
from uuid import uuid4

import simplejson as json
from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    DexServiceError,
    FlowAlreadyStartedError,
    FlowNotFoundError,
    PullWorkerOptions,
    Registry,
    RpcLockConflictError,
    RPCInvokeOptions,
    Worker,
    WorkerOptions,
    open_blob_cache,
)

from .workflow import (
    ASSIGNMENT,
    CLAIM,
    PAYMENT_NUMBER,
    REVIEW,
    Claim,
    Decision,
    DecisionReply,
    ExpenseClaimFlow,
    Outcome,
    Role,
    Status,
    claim_id,
    claim_start_options,
)


class ExpenseController:
    def __init__(self, client: Client, flow: ExpenseClaimFlow) -> None:
        self.client = client
        self.flow = flow

    def submit(self, claim: Claim, finance_director: str) -> str:
        return self.client.start_flow(
            self.flow, claim_id(claim.claim_number), claim,
            claim_start_options(claim, finance_director, datetime.now(UTC)),
        )

    def decide(
        self, claim_number: str, decision: Decision, request_id: str | None = None
    ) -> DecisionReply:
        # Bind a supplied operation ID to this payload so competing actions have distinct IDs.
        operation = json.dumps([request_id or uuid4().hex, asdict(decision)], sort_keys=True)
        options = RPCInvokeOptions(request_id=sha256(operation.encode()).hexdigest())
        for backoff in (0.0, 0.1, 0.5):
            if backoff:
                sleep(backoff)
            try:
                return self.client.invoke_rpc(
                    self.flow.record_decision, claim_id(claim_number), decision, options=options
                )
            except RpcLockConflictError:
                continue
        return DecisionReply(False, "decision_busy_retry")

    def status(self, claim_number: str, actor: str) -> dict:
        values = self.client.get_attributes(
            claim_id(claim_number), CLAIM, ASSIGNMENT, REVIEW, PAYMENT_NUMBER
        )
        claim, assignment, review = values[CLAIM], values[ASSIGNMENT], values[REVIEW]
        if actor not in (claim.employee, claim.manager, assignment.finance_director):
            raise PermissionError("Caller is not a participant in this claim")
        number = values.get(PAYMENT_NUMBER)
        status = Status.PAID if number else review.status_at(assignment, datetime.now(UTC))
        required_approver = {
            Status.PENDING_MANAGER: {"role": Role.MANAGER, "actor": claim.manager},
            Status.PENDING_FINANCE_DIRECTOR: {
                "role": Role.FINANCE_DIRECTOR, "actor": assignment.finance_director,
            },
        }.get(status)
        return {
            "claim_number": claim.claim_number,
            "employee": claim.employee,
            "manager": claim.manager,
            "finance_director": assignment.finance_director,
            "amount_usd": claim.amount_usd,
            "description": claim.description,
            "status": status,
            "required_approver": required_approver,
            "manager_deadline": (
                assignment.manager_deadline.isoformat() if assignment.manager_deadline else None
            ),
            "decision": asdict(review.decision) if review.decision else None,
            "decided_at": review.decided_at.isoformat() if review.decided_at else None,
            "payroll_payment_number": number,
        }


def server_address() -> str:
    return os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


def blob_cache():
    directory = os.environ.get("DEX_BLOB_CACHE_DIR", ".dex-cache")
    return open_blob_cache(BlobCacheConfig(directory, 64 * 1024 * 1024))


@contextmanager
def open_controller():
    flow = ExpenseClaimFlow(os.environ.get("DEX_TEST_SERVICES_URL", ""))
    cache = blob_cache()
    try:
        client = Client(Registry([flow]), cache, ClientOptions(server_address=server_address()))
        try:
            yield ExpenseController(client, flow)
        finally:
            client.close()
    finally:
        cache.close()


def run_worker() -> None:
    services_url = os.environ.get("DEX_TEST_SERVICES_URL", "").strip()
    if not services_url:
        raise ValueError("Set DEX_TEST_SERVICES_URL to the payroll services base URL")
    flow = ExpenseClaimFlow(services_url)
    cache = blob_cache()
    try:
        worker = Worker(
            Registry([flow]), cache,
            WorkerOptions(
                server_address=server_address(),
                pull=PullWorkerOptions(
                    app_worker_id=f"expense-claims-{uuid4().hex}",
                    max_concurrent_tasks=8,
                    reserved_rpc_tasks=2,
                    stop_drain_timeout=timedelta(seconds=15),
                ),
            ),
        )
        stopping = Event()
        signal.signal(signal.SIGTERM, lambda *_: stopping.set())
        signal.signal(signal.SIGINT, lambda *_: stopping.set())
        with ThreadPoolExecutor(max_workers=1) as executor:
            started = executor.submit(worker.start)
            started.add_done_callback(lambda _: stopping.set())
            try:
                worker.wait_pull_registered(timeout=30)
                print(f"Expense claim worker ready on {server_address()} (PID {os.getpid()})",
                      flush=True)
                stopping.wait()
            finally:
                worker.close()
            started.result()
    finally:
        cache.close()


def parse_amount(value: str) -> int:
    if not re.fullmatch(r"[0-9]+(?:\.[0-9]{1,2})?", value):
        raise argparse.ArgumentTypeError("Enter a USD amount with at most two decimal places")
    dollars, _, cents = value.partition(".")
    try:
        return int(dollars) * 100 + int(cents.ljust(2, "0"))
    except ValueError as error:
        raise argparse.ArgumentTypeError("Amount is out of range") from error


def parser() -> argparse.ArgumentParser:
    root = argparse.ArgumentParser(description="Submit, decide, and read expense claims in Dex")
    commands = root.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="Run the Dex Worker")
    submit = commands.add_parser("submit", help="Submit a claim as the named employee")
    submit.add_argument("claim_number")
    submit.add_argument("--employee", required=True)
    submit.add_argument("--manager", required=True)
    submit.add_argument("--amount-usd", required=True, type=parse_amount, metavar="USD")
    submit.add_argument("--description", required=True)
    decide = commands.add_parser("decide", help="Approve or reject a claim")
    decide.add_argument("claim_number")
    decide.add_argument("--role", required=True, choices=list(Role), type=Role)
    decide.add_argument("--actor", required=True)
    decide.add_argument("--outcome", required=True, choices=list(Outcome), type=Outcome)
    decide.add_argument("--comment")
    decide.add_argument("--request-id", help="Reuse this ID and the same inputs after an ambiguous reply")
    status = commands.add_parser("status", help="Read the current claim state")
    status.add_argument("claim_number")
    status.add_argument("--actor", required=True)
    return root


def main() -> int:
    args = parser().parse_args()
    exit_code = 0
    try:
        if args.command == "worker":
            logging.basicConfig(level=logging.INFO)
            run_worker()
            return 0

        with open_controller() as controller:
            if args.command == "submit":
                claim = Claim(
                    args.claim_number, args.employee, args.manager, args.amount_usd, args.description
                )
                director = os.environ.get("DEX_FINANCE_DIRECTOR", "finance-director")
                result = {"claim_number": claim.claim_number, "run_id": controller.submit(claim, director)}
            elif args.command == "decide":
                decision = Decision(args.role, args.actor, args.outcome, args.comment)
                reply = controller.decide(args.claim_number, decision, args.request_id)
                result = asdict(reply)
                exit_code = 0 if reply.accepted else 2
            else:
                result = controller.status(args.claim_number, args.actor)
    except FlowAlreadyStartedError:
        result, exit_code = {"error": "claim_number_already_exists"}, 1
    except FlowNotFoundError:
        result, exit_code = {"error": "claim_not_found"}, 1
    except (DexServiceError, ValueError, PermissionError) as error:
        result, exit_code = {"error": str(error)}, 1

    print(json.dumps(result))
    return exit_code


if __name__ == "__main__":
    raise SystemExit(main())
