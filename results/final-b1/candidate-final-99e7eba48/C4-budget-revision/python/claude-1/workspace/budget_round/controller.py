"""Minimal controller. The process has no human action: approvals are
automatic service calls, so the controller starts a round and reads state."""

import sys
from datetime import timedelta
from uuid import uuid4

from dex import FlowStatus, StartFlowOptions

from .app import FLOW, Application
from .flow import ROUND_REPORT
from .flow import Adjustment, RoundReport, RoundRequest


class RoundController:
    def __init__(self, app: Application) -> None:
        self.app = app

    def start_round(self, adjustments: list[Adjustment], round_id: str | None = None) -> str:
        flow_id = round_id or f"budget-round-{uuid4().hex}"
        # request_id makes a retried start of the same round idempotent.
        self.app.client.start_flow(FLOW, flow_id, RoundRequest(adjustments),
                                   StartFlowOptions(request_id=flow_id))
        return flow_id

    def read_state(self, flow_id: str) -> dict:
        info = self.app.client.describe_flow(flow_id)
        values = self.app.client.get_attributes(flow_id, ROUND_REPORT)
        return {"status": info.status.name, "report": values.get(ROUND_REPORT)}

    def wait_for_report(self, flow_id: str, timeout: timedelta = timedelta(seconds=60)) -> RoundReport:
        result = self.app.client.wait_for_flow(flow_id, timeout)
        if result.status is not FlowStatus.COMPLETED:
            raise RuntimeError(f"round ended {result.status}: {result.error_message}")
        return result.single_output(RoundReport)


DEMO = [
    Adjustment("Sales", 10_000),
    Adjustment("Marketing", -2_500, fail_open_draft=True),
    Adjustment("Engineering", 7_000, obsolete=True),
    Adjustment("Operations", 1_200, fail_save=True),
    Adjustment("Legal", 900, approval_rejected=True),
    Adjustment("Support", 300),
]


def main() -> None:
    app = Application(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801")
    app.start()
    try:
        ctl = RoundController(app)
        flow_id = ctl.start_round(DEMO)
        print("started", flow_id, ctl.read_state(flow_id)["status"])
        print(ctl.wait_for_report(flow_id).text)
        print(ctl.read_state(flow_id)["status"])
    finally:
        app.close()


if __name__ == "__main__":
    main()
