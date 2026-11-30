"""Run against a local Dex server: python test_integration.py."""
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

from dex import (BlobCacheConfig, Client, ClientOptions, PullWorkerOptions, Registry,
                 Worker, WorkerOptions, open_blob_cache)
import expense
from expense import Claim, Decision, ExpenseClaim
from controller import Controller


def main():
    expense.DEADLINE = timedelta(seconds=3)  # production is three days
    flow = ExpenseClaim("director")
    registry = Registry([flow])
    cache = open_blob_cache(BlobCacheConfig(".dex-test-cache", 1 << 26))
    worker = Worker(registry, cache, WorkerOptions(server_address="localhost:8801", pull=PullWorkerOptions(max_concurrent_tasks=8)))
    client = Client(registry, cache, ClientOptions(server_address="localhost:8801"))
    thread = threading.Thread(target=worker.start)
    thread.start()
    try:
        worker.wait_pull_registered(timeout=30)
        controller = Controller(client, flow)
        prefix = uuid.uuid4().hex
        def start(suffix, cents):
            claim = Claim(prefix + suffix, "employee", "manager", cents, "Travel")
            controller.start_claim(claim, prefix + suffix)
            return claim.claim_number
        def await_status(number, expected):
            end = time.monotonic() + 15
            while time.monotonic() < end:
                state = controller.get_claim(number)
                if state.status == expected:
                    return state
                time.sleep(.1)
            raise AssertionError((expected, state))
        calls = []
        original_pay = expense.payroll_pay
        def timed_out_once(reference, employee, amount_cents, timeout_seconds):
            calls.append(reference)
            if len(calls) == 1:
                raise TimeoutError("response lost after payroll paid")
            return original_pay(reference, employee, amount_cents, timeout_seconds)
        expense.payroll_pay = timed_out_once
        auto = start("auto", 50000)
        assert await_status(auto, "paid").payment_number
        assert len(calls) >= 2 and len(set(calls)) == 1
        expense.payroll_pay = original_pay
        number = start("race", 50100)
        barrier = threading.Barrier(2)
        def decide(i):
            barrier.wait()
            return controller.decide_claim(number, Decision("manager", "manager", bool(i)), prefix + str(i))
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(decide, (0, 1)))
        assert sum(r.accepted for r in results) == 1, results
        late = start("late", 60000)
        await_status(late, "awaiting_finance_director")
        assert not controller.decide_claim(late, Decision("manager", "manager", True), prefix + "late-manager").accepted
        assert controller.decide_claim(late, Decision("director", "finance_director", False, "No"), prefix + "director").accepted
        state = await_status(late, "rejected")
        assert state.decision_source == "finance_director" and state.decision_comment == "No"
        print("integration paths passed")
    finally:
        worker.close()
        thread.join()
        client.close()
        cache.close()


if __name__ == "__main__":
    main()
