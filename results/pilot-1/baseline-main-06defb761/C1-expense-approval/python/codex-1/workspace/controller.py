"""Minimal trusted controller API and command-line demonstration."""
import argparse
import json
import threading
import time
from dataclasses import asdict

from dex import (BlobCacheConfig, Client, ClientOptions, FlowClosingError,
                 FlowNotActiveOrNotFoundError, IdReusePolicy, PullWorkerOptions,
                 Registry, RpcLockConflictError, StartFlowOptions, Worker, WorkerOptions,
                 open_blob_cache)
from expense import Claim, ClaimState, Decision, DecisionResult, ExpenseClaim, STATE


class Controller:
    def __init__(self, client: Client, flow: ExpenseClaim):
        self.client, self.flow = client, flow

    @staticmethod
    def flow_id(claim_number: str) -> str:
        return "expense-claim-" + claim_number

    def start_claim(self, claim: Claim, request_id: str) -> str:
        if not all((claim.claim_number, claim.employee, claim.manager, claim.description, request_id)):
            raise ValueError("Claim fields and request ID must be nonempty")
        if type(claim.amount_cents) is not int or claim.amount_cents <= 0:
            raise ValueError("amount_cents must be a positive integer")
        initial = ClaimState(claim, "approved" if claim.amount_cents <= 50000 else "awaiting_manager")
        options = StartFlowOptions(request_id=request_id, ignore_already_started=True,
                                   id_reuse_policy=IdReusePolicy.DISALLOW).with_attribute(STATE, initial)
        self.client.start_flow(self.flow, self.flow_id(claim.claim_number), claim, options)
        return self.flow_id(claim.claim_number)

    def decide_claim(self, claim_number: str, decision: Decision, request_id: str) -> DecisionResult:
        from dex import RPCInvokeOptions
        if not request_id:
            raise ValueError("request_id is required")
        for attempt in range(8):
            try:
                return self.client.invoke_rpc(self.flow.decide_claim, self.flow_id(claim_number), decision,
                                              options=RPCInvokeOptions(request_id=request_id))
            except RpcLockConflictError:
                if attempt == 7:
                    raise
                time.sleep(0.05 * (attempt + 1))
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                return DecisionResult(False, "Decision not accepted: claim is closed or unavailable.")
        raise AssertionError("unreachable")

    def get_claim(self, claim_number: str) -> ClaimState:
        return self.client.get_attributes(self.flow_id(claim_number), STATE)[STATE]


def main() -> None:
    parser = argparse.ArgumentParser(description="Run a fixed-service expense claim demo")
    parser.add_argument("--server", default="localhost:8801")
    args = parser.parse_args()
    flow = ExpenseClaim(finance_director="finance-director")
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    worker = Worker(registry, cache, WorkerOptions(server_address=args.server, pull=PullWorkerOptions(max_concurrent_tasks=8)))
    client = Client(registry, cache, ClientOptions(server_address=args.server))
    thread = threading.Thread(target=worker.start)
    thread.start()
    try:
        worker.wait_pull_registered(timeout=30)
        controller = Controller(client, flow)
        claim = Claim("demo-001", "employee", "manager", 75000, "Travel")
        controller.start_claim(claim, "demo-start-001")
        print(controller.decide_claim(claim.claim_number, Decision("manager", "manager", True), "demo-decision-001"))
        print(json.dumps(asdict(controller.get_claim(claim.claim_number)), indent=2))
    finally:
        worker.close()
        thread.join()
        client.close()
        cache.close()


if __name__ == "__main__":
    main()
