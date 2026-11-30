import argparse
from dataclasses import asdict, replace, replace
import hashlib
import json
import os
import threading
import time
from datetime import datetime, timedelta, timezone

from dex import (BlobCacheConfig, Client, ClientOptions, FlowAlreadyStartedError,
                 FlowNotActiveOrNotFoundError, IdReusePolicy, Registry, RPCInvokeOptions,
                 RpcLockConflictError, StartFlowOptions, Worker, WorkerOptions, open_blob_cache)
from expense_flow import CLAIM, DECISION, PAYMENT, STATUS, Claim, Decision, ExpenseClaimFlow


def flow_id(number: str) -> str:
    return "expense-" + number


class Controller:
    def __init__(self, client: Client, flow: ExpenseClaimFlow):
        self.client, self.flow = client, flow

    def submit(self, claim: Claim) -> str:
        if not all((claim.claim_number, claim.employee, claim.manager, claim.description, claim.finance_director)) or claim.amount_cents <= 0:
            raise ValueError("All fields are required and amount_cents must be positive")
        payload = json.dumps(asdict(claim), sort_keys=True, separators=(",", ":"))
        request_id = "submit-" + hashlib.sha256(payload.encode()).hexdigest()
        options = StartFlowOptions(request_id=request_id, ignore_already_started=True,
                                   id_reuse_policy=IdReusePolicy.DISALLOW)
        options = options.with_attribute(CLAIM, claim).with_attribute(
            STATUS, "approved" if claim.amount_cents <= 50000 else "pending_manager")
        self.client.start_flow(self.flow, flow_id(claim.claim_number), claim, options)
        return flow_id(claim.claim_number)

    def decide(self, number: str, decision: Decision, request_id: str):
        if decision.role not in ("manager", "finance_director") or type(decision.approved) is not bool or not request_id:
            raise ValueError("A valid role, boolean decision and request ID are required")
        decision = replace(decision, request_id=request_id)
        decision = replace(decision, request_id=request_id)
        for attempt in range(8):
            try:
                return self.client.invoke_rpc(self.flow.decide_claim, flow_id(number), decision,
                                              options=RPCInvokeOptions(request_id=request_id))
            except RpcLockConflictError:
                if attempt == 7:
                    raise
                time.sleep(0.05 * (attempt + 1))
            except FlowNotActiveOrNotFoundError:
                # No accepted mutation can be inferred from this error. Inspect retained state.
                state = self.show(number)
                recorded = state["decision"]
                if recorded and recorded["request_id"] == request_id:
                    return {"accepted": True, "message": "Decision was previously accepted", "state": state}
                recorded = state["decision"]
                if recorded and recorded["request_id"] == request_id:
                    return {"accepted": True, "message": "Decision was previously accepted", "state": state}
                return {"accepted": False, "message": "Claim is closed; decision not accepted", "state": state}
        raise AssertionError("unreachable")

    def show(self, number: str):
        key = flow_id(number)
        values = self.client.get_attributes(key, CLAIM, STATUS, DECISION, PAYMENT)
        claim = values.get(CLAIM)
        status = values.get(STATUS)
        # The deadline remains effective even if the timer Step is awaiting a Worker.
        if status == "pending_manager":
            info = self.client.describe_flow(key)
            if datetime.now(timezone.utc) >= info.started_at + timedelta(days=3):
                status = "pending_director"
        return {"claim": asdict(claim) if claim else None, "status": status,
                "decision": asdict(values.get(DECISION)) if values.get(DECISION) else None,
                "payment_number": values.get(PAYMENT)}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--server", default="localhost:8801")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("worker")
    submit = commands.add_parser("submit")
    for name in ("number", "employee", "manager", "description"):
        submit.add_argument(name)
    submit.add_argument("amount_cents", type=int)
    decide = commands.add_parser("decide")
    decide.add_argument("number"); decide.add_argument("actor")
    decide.add_argument("role", choices=("manager", "finance_director"))
    decide.add_argument("outcome", choices=("approve", "reject"))
    decide.add_argument("request_id"); decide.add_argument("--comment", default="")
    show = commands.add_parser("show"); show.add_argument("number")
    args = parser.parse_args()
    flow = ExpenseClaimFlow()
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 30))
    client = Client(registry, cache, ClientOptions(server_address=args.server))
    try:
        if args.command == "worker":
            worker = Worker(registry, cache, WorkerOptions(server_address=args.server))
            thread = threading.Thread(target=worker.start)
            thread.start()
            try:
                worker.wait_pull_registered(timeout=30)
                print("Worker registered", flush=True)
                while thread.is_alive():
                    thread.join(1)
            except KeyboardInterrupt:
                pass
            finally:
                worker.close(); thread.join()
        else:
            ctl = Controller(client, flow)
            if args.command == "submit":
                result = ctl.submit(Claim(args.number, args.employee, args.manager, args.amount_cents,
                                          args.description, os.getenv("FINANCE_DIRECTOR", "finance-director")))
            elif args.command == "decide":
                result = ctl.decide(args.number, Decision(args.actor, args.role, args.outcome == "approve", args.comment), args.request_id)
                if not isinstance(result, dict): result = asdict(result)
            else:
                result = ctl.show(args.number)
            print(json.dumps(result, indent=2))
    finally:
        client.close(); cache.close()


if __name__ == "__main__":
    main()
