"""Minimal controller: start an application, trigger every user action, read state.

Library use:  c = Controller(); c.start_application(...); c.withdraw(...)
CLI use:      python -m adoption.controller serve   (worker; leave running)
              python -m adoption.controller start|visit|decide|withdraw|state|stop-visit ...
"""
import argparse
import json
import time
from datetime import timedelta

from dex import (
    AsyncClient, Client, ClientOptions, FlowAlreadyStartedError, FlowClosingError,
    FlowNotActiveOrNotFoundError, RpcLockConflictError, StartFlowOptions, StopFlowOptions,
    StopType,
)

from . import application as app
from . import visit_service
from .app import Runtime, start_runtime
from .home_visit import VISIT_OUTCOME, VisitRequest, start_visit


class Controller:
    def __init__(self, runtime: Runtime) -> None:
        self.rt = runtime
        self.client = runtime.client

    # --- application actions -------------------------------------------------
    def start_application(self, application_number: str, applicant: str, animal: str) -> str:
        """Starts the application (idempotent per application number)."""
        request = app.ApplicationRequest(application_number, applicant, animal)
        options = (
            StartFlowOptions(request_id=f"start:{application_number}", ignore_already_started=True)
            .with_attribute(app.STATUS, app.VISIT_PENDING)
            .with_attribute(app.APPLICATION_NUMBER, application_number)
            .with_attribute(app.APPLICANT, applicant)
            .with_attribute(app.ANIMAL, animal)
            .with_attribute(app.VISIT_NUMBER, app.visit_number_for(application_number))
        )
        return self.client.start_flow(self.rt.application_flow, app.flow_id_for(application_number), request, options)

    def _rpc(self, method, application_number: str, *args, attempts: int = 20) -> str:
        # An RPC that meets a held lock fails at once; retry with backoff.
        for i in range(attempts):
            try:
                return self.client.invoke_rpc(method, app.flow_id_for(application_number), *args)
            except RpcLockConflictError:
                time.sleep(0.1 * (i + 1))
        raise TimeoutError("application busy")

    def decide(self, application_number: str, approve: bool, counselor: str = "") -> str:
        """Counselor decision. Returns the resulting status (unchanged if not awaiting a decision)."""
        try:
            return self._rpc(self.rt.application_flow.decide, application_number, app.Decision(approve, counselor))
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            return self.get_state(application_number)["status"]  # already closed: nothing changes

    def withdraw(self, application_number: str) -> str:
        """Applicant withdrawal. Returns the resulting status (unchanged after a decision)."""
        try:
            return self._rpc(self.rt.application_flow.withdraw, application_number)
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            # Run already closed: the application was decided/withdrawn; nothing changes.
            return self.get_state(application_number)["status"]

    def get_state(self, application_number: str) -> dict:
        v = self.client.get_attributes(
            app.flow_id_for(application_number), app.STATUS, app.APPLICATION_NUMBER, app.APPLICANT,
            app.ANIMAL, app.VISIT_NUMBER, app.VISIT_RESULT, app.DECLINE_REASON, app.STOP_VISIT,
            app.STOPPED_VISIT,
        )
        return {
            "application_number": v.get(app.APPLICATION_NUMBER, ""),
            "applicant": v.get(app.APPLICANT, ""),
            "animal": v.get(app.ANIMAL, ""),
            "status": v.get(app.STATUS, ""),
            "visit_number": v.get(app.VISIT_NUMBER, ""),
            "visit_result": v.get(app.VISIT_RESULT, ""),
            "decline_reason": v.get(app.DECLINE_REASON, ""),
            "stopped_visit_number": v.get(app.STOPPED_VISIT, ""),
        }

    # --- home visit job (visit team / partner shelters) ------------------------
    def start_home_visit(self, visit_number: str, application_number: str = "", applicant: str = "", animal: str = "") -> str:
        request = VisitRequest(visit_number, application_number, applicant, animal)
        return start_visit(self.client, self.rt.visit_flow, request, f"direct-start:{visit_number}")

    def get_visit(self, visit_number: str) -> dict:
        v = self.client.get_attributes(visit_number, VISIT_OUTCOME)
        info = self.client.describe_flow(visit_number)
        return {"visit_number": visit_number, "outcome": v.get(VISIT_OUTCOME, ""), "flow_status": info.status.value}

    def stop_home_visit(self, visit_number: str) -> None:
        """Stop a visit by its number: no visitor is sent (job completes, cancelling at the service)."""
        try:
            self.client.stop_flow(visit_number, StopFlowOptions(type=StopType.GRACEFUL_COMPLETE))
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            pass
        visit_service.cancel(visit_number)

    def wait_for_status(self, application_number: str, wanted: tuple[str, ...], timeout: float = 120) -> dict:
        end = time.time() + timeout
        while time.time() < end:
            s = self.get_state(application_number)
            if s["status"] in wanted:
                return s
            time.sleep(1)
        raise TimeoutError(f"still {s['status']}")


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("command", choices=["serve", "start", "visit", "decide", "withdraw", "state", "visit-state", "stop-visit"])
    p.add_argument("args", nargs="*")
    a = p.parse_args()
    rt = start_runtime()
    try:
        c = Controller(rt)
        if a.command == "serve":
            print("worker running", flush=True)
            while True:
                time.sleep(3600)
        elif a.command == "start":
            print(c.start_application(*a.args))
        elif a.command == "visit":
            print(c.start_home_visit(*a.args))
        elif a.command == "decide":
            print(c.decide(a.args[0], a.args[1] == "approve", *(a.args[2:3])))
        elif a.command == "withdraw":
            print(c.withdraw(a.args[0]))
        elif a.command == "state":
            print(json.dumps(c.get_state(a.args[0]), indent=2))
        elif a.command == "visit-state":
            print(json.dumps(c.get_visit(a.args[0]), indent=2))
        elif a.command == "stop-visit":
            c.stop_home_visit(a.args[0])
    except KeyboardInterrupt:
        pass
    finally:
        rt.close()


if __name__ == "__main__":
    main()
