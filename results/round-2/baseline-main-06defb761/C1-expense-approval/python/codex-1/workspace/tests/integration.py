"""Run against a local Dex Server: PYTHONPATH=. python tests/integration.py."""
import asyncio
from datetime import datetime, timedelta, timezone
from uuid import uuid4

from dex import StartFlowOptions, StepExecutionId, WaitForStepCompletionOptions
import expense
from controller import Controller, flow_id

async def main():
    controller = Controller("127.0.0.1:18801")
    await controller.start()
    try:
        number = uuid4().hex
        await controller.submit_claim(number, "employee", "manager", "director", 50000, "taxi", number)
        await controller.client.wait_for_flow(flow_id(number), timedelta(seconds=20))
        assert (await controller.get_claim(number)).status == "paid"

        number = uuid4().hex
        await controller.submit_claim(number, "employee", "manager", "director", 50001, "travel", number)
        results = await asyncio.gather(controller.decide(number, "manager", "manager", True, "first"),
                                       controller.decide(number, "manager", "manager", False, "second"))
        assert sum(result.accepted for result in results) == 1
        await controller.client.wait_for_flow(flow_id(number), timedelta(seconds=20))
        assert (await controller.get_claim(number)).status in ("paid", "rejected")

        number = uuid4().hex
        claim = expense.Claim(number, "employee", "manager", "director", 51000, "hotel", (datetime.now(timezone.utc) - timedelta(seconds=1)).isoformat())
        state = expense.ClaimState(claim, "manager")
        await controller.client.start_flow(controller.flow, flow_id(number), None, StartFlowOptions().with_attribute(expense.STATE, state))
        await controller.client.wait_for_step_completion(flow_id(number), StepExecutionId("EscalateClaim"), WaitForStepCompletionOptions(request_timeout=timedelta(seconds=20)))
        assert (await controller.get_claim(number)).status == "finance_director"
        assert not (await controller.decide(number, "manager", "manager", True, "late")).accepted
        assert (await controller.decide(number, "director", "finance_director", False, "director", "not eligible")).accepted
        await controller.client.wait_for_flow(flow_id(number), timedelta(seconds=20))
        state = await controller.get_claim(number)
        assert (state.status, state.decision_source, state.comment) == ("rejected", "finance_director", "not eligible")

        number = uuid4().hex
        calls = []
        original = expense.payroll_payment
        def timed_out_once(reference, amount):
            calls.append(reference)
            if len(calls) == 1:
                raise TimeoutError("payroll paid but response was lost")
            return "PAY-fixed"
        expense.payroll_payment = timed_out_once
        try:
            await controller.submit_claim(number, "employee", "manager", "director", 100, "meal", number)
            await controller.client.wait_for_flow(flow_id(number), timedelta(seconds=30))
            assert len(calls) >= 2 and len(set(calls)) == 1
            assert (await controller.get_claim(number)).payment_number == "PAY-fixed"
        finally:
            expense.payroll_payment = original
        print("integration checks passed")
    finally:
        await controller.close()

if __name__ == "__main__":
    asyncio.run(main())
