"""Minimal controller: starts applications, triggers every user action, reads state.

Library use:  AdoptionController(app.client, app) ; CLI use:  python controller.py <command> ...
Env: DEX_SERVER_ADDRESS (default 127.0.0.1:8801). Run worker_main.py separately.
"""
import argparse
import json
import time
from dataclasses import asdict
from typing import Any

from dex import FlowNotActiveOrNotFoundError, FlowNotFoundError, RpcLockConflictError

from adoption.adoption_application_flow import (
    ANIMAL, APPLICANT, APPLICATION_NUMBER, DECISION_REASON, STATUS, STOPPED_VISIT_NUMBER, VISIT_NUMBER,
    VISIT_RESULT, VISIT_RUN_ID, ActionResult, ApplicationRequest, DecisionRequest, application_start_options,
)
from adoption.composition import Application
from adoption.home_visit_flow import (
    VISIT_RESULT as VISIT_JOB_RESULT, VISIT_STATUS, HomeVisitRequest, home_visit_start_options,
)


class AdoptionController:
    def __init__(self, app: Application) -> None:
        self.app = app
        self.client = app.client

    # ---- adoption application -------------------------------------------------------------
    def start_application(self, application_number: str, applicant: str, animal: str) -> str:
        """Start the application (safe to repeat); returns the run ID. The home visit starts first."""
        request = ApplicationRequest(application_number, applicant, animal)
        return self.client.start_flow(
            self.app.application_flow, application_number, request, application_start_options(request)
        )

    def _invoke_with_retry(self, call: Any) -> Any:
        """A lock conflict means a decision is being applied right now: retry with backoff."""
        delay = 0.2
        for attempt in range(8):
            try:
                return call()
            except RpcLockConflictError:
                if attempt == 7:
                    raise
                time.sleep(delay)
                delay = min(delay * 2, 3)

    def withdraw(self, application_number: str) -> ActionResult:
        """Applicant withdraws. No change (applied=False) once the counselor decided or already withdrawn."""
        try:
            return self._invoke_with_retry(
                lambda: self.client.invoke_rpc(self.app.application_flow.withdraw_application, application_number)
            )
        except FlowNotActiveOrNotFoundError:  # application already closed
            return self._closed_result(application_number)

    def decide(self, application_number: str, approve: bool, note: str = "") -> ActionResult:
        """Counselor approves/declines; applied=False unless a passed visit awaits the decision."""
        try:
            return self._invoke_with_retry(
                lambda: self.client.invoke_rpc(
                    self.app.application_flow.decide_application, application_number, DecisionRequest(approve, note)
                )
            )
        except FlowNotActiveOrNotFoundError:
            return self._closed_result(application_number)

    def _closed_result(self, application_number: str) -> ActionResult:
        state = self.get_state(application_number)
        return ActionResult(False, state["status"], state["stopped_visit_number"])

    def get_state(self, application_number: str) -> dict[str, Any]:
        """Current state of an application (also after it closed)."""
        v = self.client.get_attributes(
            application_number, APPLICATION_NUMBER, APPLICANT, ANIMAL, STATUS, VISIT_NUMBER, VISIT_RUN_ID,
            VISIT_RESULT, STOPPED_VISIT_NUMBER, DECISION_REASON,
        )
        state = {
            "application_number": v.get(APPLICATION_NUMBER),
            "applicant": v.get(APPLICANT),
            "animal": v.get(ANIMAL),
            "status": v.get(STATUS),
            "visit_number": v.get(VISIT_NUMBER),
            "visit_run_id": v.get(VISIT_RUN_ID) or "",
            "visit_result": v.get(VISIT_RESULT) or "",
            "stopped_visit_number": v.get(STOPPED_VISIT_NUMBER) or "",
            "decision_reason": v.get(DECISION_REASON) or "",
            "flow_status": self.client.describe_flow(application_number).status.value,
        }
        try:
            state["visit_status"] = self.get_home_visit(state["visit_number"])["status"]
        except FlowNotFoundError:
            state["visit_status"] = ""
        return state

    # ---- home visit jobs (visit team / partner shelters work by visit number) ------------------
    def start_home_visit(self, visit_number: str, application_number: str = "", applicant: str = "",
                         animal: str = "", request_id: str | None = None) -> str:
        request = HomeVisitRequest(visit_number, application_number, applicant, animal)
        return self.client.start_flow(
            self.app.visit_flow, visit_number, request, home_visit_start_options(request, request_id)
        )

    def get_home_visit(self, visit_number: str) -> dict[str, Any]:
        v = self.client.get_attributes(visit_number, VISIT_STATUS, VISIT_JOB_RESULT)
        info = self.client.describe_flow(visit_number)
        return {"visit_number": visit_number, "status": v.get(VISIT_STATUS) or "", "result": v.get(VISIT_JOB_RESULT) or "",
                "flow_status": info.status.value, "run_id": info.run_id}

    def stop_home_visit(self, visit_number: str) -> str:
        """Stop a visit by its number (no visitor is sent). Returns the resulting visit-job state."""
        try:
            self.client.invoke_rpc(self.app.visit_flow.cancel_visit, visit_number)
        except FlowNotActiveOrNotFoundError:
            pass  # already ended
        return self.get_home_visit(visit_number)["status"]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("start"); p.add_argument("application_number"); p.add_argument("applicant"); p.add_argument("animal")
    for name in ("withdraw", "state"):
        p = sub.add_parser(name); p.add_argument("application_number")
    for name in ("approve", "decline"):
        p = sub.add_parser(name); p.add_argument("application_number"); p.add_argument("--note", default="")
    p = sub.add_parser("start-visit"); p.add_argument("visit_number")
    for name in ("visit", "stop-visit"):
        p = sub.add_parser(name); p.add_argument("visit_number")
    args = parser.parse_args()

    app = Application(cache_dir=".dex-blob-cache-controller")
    c = AdoptionController(app)
    try:
        if args.cmd == "start":
            out: Any = {"run_id": c.start_application(args.application_number, args.applicant, args.animal)}
        elif args.cmd == "withdraw":
            out = asdict(c.withdraw(args.application_number))
        elif args.cmd in ("approve", "decline"):
            out = asdict(c.decide(args.application_number, args.cmd == "approve", args.note))
        elif args.cmd == "state":
            out = c.get_state(args.application_number)
        elif args.cmd == "start-visit":
            out = {"run_id": c.start_home_visit(args.visit_number)}
        elif args.cmd == "visit":
            out = c.get_home_visit(args.visit_number)
        else:
            out = {"status": c.stop_home_visit(args.visit_number)}
        print(json.dumps(out, indent=2))
    finally:
        app.close()


if __name__ == "__main__":
    main()
