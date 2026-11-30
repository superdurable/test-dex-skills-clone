"""Command-line controller for the trusted expense claims application boundary."""

import argparse
import hashlib
import json
import os
import signal
import sys
from dataclasses import asdict
from decimal import Decimal, InvalidOperation
from threading import Event, Thread
from time import monotonic, sleep
from urllib.parse import urlsplit
from uuid import uuid4

from dex import (
    BlobCacheConfig, Client, ClientOptions, DexServiceError, FlowAlreadyStartedError,
    FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    Registry, RequestTimeoutError, RPCInvokeOptions, RpcLockConflictError,
    Worker, WorkerOptions, open_blob_cache,
)
from grpc import StatusCode

from expense_claim import (
    PAYMENT_NUMBER, STATE, Claim, Decision, DecisionResult, ExpenseClaimFlow,
    submission_options,
)


def fingerprint(data: object) -> str:
    encoded = json.dumps(data, sort_keys=True, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def claim_flow_id(claim_number: str) -> str:
    return f"expense-claim-{fingerprint(claim_number)}"


def submit(client: Client, flow: ExpenseClaimFlow, claim: Claim, director: str) -> dict[str, str]:
    flow_id = claim_flow_id(claim.claim_number)
    request_id = f"submit-{fingerprint([asdict(claim), director])}"
    options = submission_options(claim, director, request_id)
    run_id = client.start_flow(flow, flow_id, claim, options)
    return {"claim_number": claim.claim_number, "flow_id": flow_id, "run_id": run_id}


def get_state(client: Client, claim_number: str, actor: str) -> dict:
    values = client.get_attributes(claim_flow_id(claim_number), STATE, PAYMENT_NUMBER)
    state = values[STATE].current()
    if actor not in (state.claim.employee, state.claim.manager, state.finance_director):
        raise PermissionError("This actor cannot read the claim.")
    payment_number = values.get(PAYMENT_NUMBER)
    view = asdict(state)
    view["payment_number"] = payment_number
    if payment_number is not None:
        view["status"] = "paid"
    view["assigned_to"] = {
        "pending_manager": state.claim.manager,
        "pending_finance_director": state.finance_director,
    }.get(state.status)
    if state.manager_deadline is not None:
        view["manager_deadline"] = state.manager_deadline.isoformat()
    return view


def decide(
    client: Client, flow: ExpenseClaimFlow, claim_number: str,
    decision: Decision, request_id: str,
) -> DecisionResult:
    flow_id = claim_flow_id(claim_number)
    options = RPCInvokeOptions(request_id=f"decision-{fingerprint([request_id, asdict(decision)])}")
    retry_until = monotonic() + 10
    delay = 0.025
    while True:
        try:
            return client.invoke_rpc(flow.submit_decision, flow_id, decision, options=options)
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            get_state(client, claim_number, decision.actor)
            return DecisionResult(False, "The claim no longer accepts decisions.")
        except DexServiceError as error:
            retryable = (
                isinstance(error, (RpcLockConflictError, RequestTimeoutError))
                or error.code in (StatusCode.UNAVAILABLE, StatusCode.DEADLINE_EXCEEDED)
            )
            if not retryable or monotonic() + delay > retry_until:
                raise
        sleep(delay)
        delay = min(2 * delay, 0.5)


def run_worker(worker: Worker) -> None:
    stopped = Event()
    failures: list[Exception] = []

    def run() -> None:
        try:
            worker.start()
        except Exception as error:
            failures.append(error)
        finally:
            stopped.set()

    def stop(signum, frame) -> None:
        stopped.set()

    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    thread = Thread(target=run)
    thread.start()
    try:
        worker.wait_pull_registered(timeout=30)
        print("Expense claim Worker ready", flush=True)
        stopped.wait()
    finally:
        worker.close()
        thread.join()
    if failures:
        raise failures[0]


def nonblank(value: str) -> str:
    if not value.strip():
        raise argparse.ArgumentTypeError("must be non-blank")
    return value


def dollars(value: str) -> float:
    try:
        amount = Decimal(value)
        rounded = float(amount)
        if (amount.is_finite() and amount > 0 and Decimal(str(rounded)) == amount
                and 100 % amount.as_integer_ratio()[1] == 0):
            return rounded
    except (InvalidOperation, ValueError, OverflowError):
        pass
    raise argparse.ArgumentTypeError("enter a positive USD amount in whole cents")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--dex-address", default=os.environ.get("DEX_ADDRESS", "127.0.0.1:8801"))
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker", help="run the Dex Worker")

    start = commands.add_parser("submit", help="submit a claim as the employee")
    start.add_argument("claim_number", type=nonblank)
    start.add_argument("--employee", required=True, type=nonblank)
    start.add_argument("--manager", required=True, type=nonblank)
    start.add_argument("--amount-usd", required=True, type=dollars)
    start.add_argument("--description", required=True, type=nonblank)

    for command in ("approve", "reject"):
        action = commands.add_parser(command, help=f"{command} a pending claim")
        action.add_argument("claim_number", type=nonblank)
        action.add_argument("--actor", required=True, type=nonblank)
        action.add_argument("--role", choices=("manager", "finance_director"), required=True)
        action.add_argument("--comment")
        action.add_argument("--request-id", type=nonblank, default=uuid4().hex)

    status = commands.add_parser("status", help="read current claim state")
    status.add_argument("claim_number", type=nonblank)
    status.add_argument("--actor", required=True, type=nonblank)
    return parser.parse_args()


def main() -> int:
    args = parse_args()
    payroll_url = os.environ.get("DEX_TEST_SERVICES_URL", "").rstrip("/")
    if args.command == "worker":
        url = urlsplit(payroll_url)
        if url.scheme not in ("http", "https") or not url.hostname:
            print("Set DEX_TEST_SERVICES_URL to the provided payroll service URL.", file=sys.stderr)
            return 2
    director = os.environ.get("EXPENSE_FINANCE_DIRECTOR", "")
    if args.command == "submit" and not director.strip():
        print("Set EXPENSE_FINANCE_DIRECTOR to the director's actor ID.", file=sys.stderr)
        return 2

    flow = ExpenseClaimFlow(payroll_url)
    registry = Registry([flow])
    cache_path = os.environ.get("EXPENSE_BLOB_CACHE", ".dex-blob-cache")
    cache = open_blob_cache(BlobCacheConfig(cache_path, 1 << 26))
    exit_code = 0
    try:
        if args.command == "worker":
            run_worker(Worker(registry, cache, WorkerOptions(server_address=args.dex_address)))
            return 0

        client = Client(registry, cache, ClientOptions(server_address=args.dex_address))
        try:
            if args.command == "submit":
                claim = Claim(
                    args.claim_number, args.employee, args.manager, args.amount_usd, args.description,
                )
                output = submit(client, flow, claim, director)
            elif args.command == "status":
                output = get_state(client, args.claim_number, args.actor)
            else:
                outcome = "approved" if args.command == "approve" else "rejected"
                decision = Decision(args.actor, args.role, outcome, args.comment)
                result = decide(client, flow, args.claim_number, decision, args.request_id)
                output = asdict(result)
                output["request_id"] = args.request_id
                exit_code = 0 if result.accepted else 1
        finally:
            client.close()
    except FlowAlreadyStartedError:
        output = {"error": "This claim number is already in use."}
        exit_code = 1
    except FlowNotFoundError:
        output = {"error": "Claim not found."}
        exit_code = 1
    except PermissionError as error:
        output = {"error": str(error)}
        exit_code = 1
    except DexServiceError as error:
        output = {"error": str(error)}
        if args.command in ("approve", "reject"):
            output["request_id"] = args.request_id
        exit_code = 2
    finally:
        cache.close()
    print(json.dumps(output))
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
