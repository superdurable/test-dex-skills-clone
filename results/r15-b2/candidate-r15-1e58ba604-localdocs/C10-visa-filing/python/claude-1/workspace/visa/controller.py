"""Minimal controller: start an application, trigger user actions, read state.

CLI:  python -m visa.controller worker
      python -m visa.controller start APP_NO TRAVELER [DOC ...]
      python -m visa.controller pick-slot APP_NO SLOT
      python -m visa.controller state APP_NO
      python -m visa.controller watch APP_NO     # prints each status change as it happens
"""
import sys
import time
from dataclasses import asdict, dataclass
from datetime import timedelta

from dex import (
    AttributeMatch, Client, FlowAlreadyStartedError, FlowStatus, IdReusePolicy, LongPollTimeoutError,
    RequestTimeoutError, StartFlowOptions, FlowTimeoutPolicy, WaitForAttributeOptions,
    FlowNotActiveOrNotFoundError, RpcLockConflictError,
)

from .app import FLOW, start_runtime
from .flow import (
    APPLICATION_DEADLINE, CASE_NUMBER, CHECK_STATUS, PICKUP_SLOT, STATUS, TRAVELER, VERSION,
    ApplicationRequest,
)


@dataclass(frozen=True)
class ApplicationState:
    application_number: str
    status: str          # application state, e.g. "security check", "expired"
    check_status: str    # latest consulate check status ("" before first lookup)
    case_number: str
    pickup_slot: str
    version: int         # increases on every visible change


class VisaController:
    def __init__(self, client: Client) -> None:
        self.client = client

    def start_application(self, application_number: str, traveler: str, documents: list[str] | None = None) -> str:
        """Start the process (idempotent per application number). Returns the run ID."""
        options = (
            StartFlowOptions(
                request_id=f"start-{application_number}",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
                timeout=APPLICATION_DEADLINE,
                timeout_policy=FlowTimeoutPolicy.HANDLER,
            )
            .with_attribute(TRAVELER, traveler)
            .with_attribute(STATUS, "submitting")
            .with_attribute(VERSION, 1)
        )
        return self.client.start_flow(
            FLOW, application_number, ApplicationRequest(application_number, traveler, documents or []), options)

    def choose_pickup_slot(self, application_number: str, slot: str) -> bool:
        """Traveler action. True if accepted; False if not (yet) possible."""
        for attempt in range(5):
            try:
                return self.client.invoke_rpc(FLOW.choose_pickup_slot, application_number, slot)
            except RpcLockConflictError:
                time.sleep(0.2 * (attempt + 1))
            except FlowNotActiveOrNotFoundError:
                return False
        return False

    def get_state(self, application_number: str) -> ApplicationState:
        v = self.client.get_attributes(
            application_number, STATUS, CHECK_STATUS, CASE_NUMBER, PICKUP_SLOT, VERSION)
        return ApplicationState(
            application_number, v.get(STATUS, ""), v.get(CHECK_STATUS, ""), v.get(CASE_NUMBER, ""),
            v.get(PICKUP_SLOT, ""), v.get(VERSION, 0))

    def wait_for_change(self, application_number: str, after_version: int, timeout_s: float = 30) -> ApplicationState:
        """Block until the state version exceeds `after_version` (or timeout), then return the state."""
        try:
            self.client.wait_for_attribute_match(
                application_number, VERSION, AttributeMatch.greater_than(after_version),
                WaitForAttributeOptions(request_timeout=timedelta(seconds=timeout_s)))
        except (LongPollTimeoutError, RequestTimeoutError):
            pass
        return self.get_state(application_number)

    def is_finished(self, application_number: str) -> bool:
        return self.client.describe_flow(application_number).status != FlowStatus.RUNNING


def main(argv: list[str]) -> int:
    cmd = argv[1] if len(argv) > 1 else ""
    rt = start_runtime()
    try:
        c = VisaController(rt.client)
        if cmd == "worker":
            print("worker running", flush=True)
            while True:
                time.sleep(3600)
        elif cmd == "start":
            print(c.start_application(argv[2], argv[3], argv[4:]))
        elif cmd == "pick-slot":
            print(c.choose_pickup_slot(argv[2], argv[3]))
        elif cmd == "state":
            print(asdict(c.get_state(argv[2])))
        elif cmd == "watch":
            s = c.get_state(argv[2])
            print(asdict(s), flush=True)
            while not c.is_finished(argv[2]):
                n = c.wait_for_change(argv[2], s.version)
                if n.version != s.version:
                    print(asdict(n), flush=True)
                s = n
        else:
            print(__doc__)
            return 2
    except KeyboardInterrupt:
        pass
    finally:
        rt.close()
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
