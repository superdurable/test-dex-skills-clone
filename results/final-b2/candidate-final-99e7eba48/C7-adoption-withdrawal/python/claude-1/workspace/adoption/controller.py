"""Minimal controller: starts the process, triggers every user action, reads state."""
import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    FlowAlreadyStartedError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    IdReusePolicy, RpcLockConflictError, StartFlowOptions, StopFlowOptions,
)

from adoption.application_flow import (
    ANIMAL, APPLICANT, DECISION_NOTE, STATUS, STOPPED_VISIT, VISIT_NUMBER,
    VISIT_STOP_OUTCOME, ApplicationRequest, DecisionInput, WithdrawalRequest,
)
from adoption.composition import AdoptionApp, start_app
from adoption.home_visit_flow import (
    VISIT_ANIMAL, VISIT_APPLICANT, VISIT_DETAIL, VISIT_STATE, VisitRequest,
)


class ApplicationNumberTaken(Exception):
    pass


@dataclass(frozen=True)
class ApplicationState:
    application_number: str
    status: str
    applicant: str
    animal: str
    visit_number: str
    stopped_visit: str  # visit number a withdrawal stopped, else ""
    visit_stop_outcome: str  # pending, stopped, already_ended, not_needed or ""
    decision_note: str


@dataclass(frozen=True)
class VisitState:
    visit_number: str
    state: str  # in_progress, passed or failed
    detail: str
    applicant: str
    animal: str


class AdoptionController:
    def __init__(self, app: AdoptionApp) -> None:
        self.app = app

    # --- user actions -------------------------------------------------------
    async def submit_application(self, application_number: str, applicant: str, animal: str) -> str:
        """Applicant submits. Safe to repeat with the same number."""
        request = ApplicationRequest(application_number, applicant, animal)
        try:
            return await self.app.client.start_flow(
                self.app.application_flow,
                application_number,
                request,
                StartFlowOptions(
                    request_id=f"apply:{application_number}",
                    ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                ),
            )
        except FlowAlreadyStartedError as error:
            raise ApplicationNumberTaken(application_number) from error

    async def withdraw_application(self, application_number: str, reason: str = "") -> str:
        """Applicant withdraws. Returns "withdrawn" or "no_change" (already decided/closed)."""
        try:
            return await self._invoke(
                self.app.application_flow.withdraw_application,
                application_number,
                WithdrawalRequest(reason),
            )
        except FlowNotActiveOrNotFoundError:
            return "no_change"  # the application already closed

    async def decide_application(self, application_number: str, approve: bool, note: str = "") -> str:
        """Adoption counselor decision (the Dex Web Action "adoption.decide" does the same)."""
        try:
            return await self._invoke(
                self.app.application_flow.decide_application,
                application_number,
                DecisionInput("approve" if approve else "decline", note),
            )
        except FlowNotActiveOrNotFoundError:
            return "rejected: application already closed"

    async def start_home_visit(
        self, visit_number: str, applicant: str, animal: str
    ) -> str:
        """Partner shelters start a visit directly, with no application."""
        try:
            return await self.app.client.start_flow(
                self.app.visit_flow,
                visit_number,
                VisitRequest(visit_number, applicant, animal),
                StartFlowOptions(
                    request_id=f"start-visit:{visit_number}",
                    ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                ),
            )
        except FlowAlreadyStartedError as error:
            raise ApplicationNumberTaken(visit_number) from error

    async def stop_home_visit(self, visit_number: str) -> None:
        """Visit team stops a visit by its number."""
        await self.app.client.stop_flow(visit_number, StopFlowOptions(reason="stopped by visit team"))

    # --- reads --------------------------------------------------------------
    async def get_application_state(self, application_number: str) -> ApplicationState:
        values = await self.app.client.get_attributes(
            application_number, STATUS, APPLICANT, ANIMAL, VISIT_NUMBER, STOPPED_VISIT,
            VISIT_STOP_OUTCOME, DECISION_NOTE,
        )
        return ApplicationState(
            application_number,
            values.get(STATUS, "starting"),
            values.get(APPLICANT, ""),
            values.get(ANIMAL, ""),
            values.get(VISIT_NUMBER, ""),
            values.get(STOPPED_VISIT, ""),
            values.get(VISIT_STOP_OUTCOME, ""),
            values.get(DECISION_NOTE, ""),
        )

    async def get_visit_state(self, visit_number: str) -> VisitState:
        values = await self.app.client.get_attributes(
            visit_number, VISIT_STATE, VISIT_DETAIL, VISIT_APPLICANT, VISIT_ANIMAL
        )
        return VisitState(
            visit_number,
            values.get(VISIT_STATE, ""),
            values.get(VISIT_DETAIL, ""),
            values.get(VISIT_APPLICANT, ""),
            values.get(VISIT_ANIMAL, ""),
        )

    async def wait_for_status(
        self, application_number: str, statuses: set[str], timeout: float = 30
    ) -> ApplicationState:
        """Bounded wait for a status; for demos and tests, never part of a user action."""
        async with asyncio.timeout(timeout):
            while True:
                try:
                    state = await self.get_application_state(application_number)
                    if state.status in statuses:
                        return state
                except FlowNotFoundError:
                    pass
                await asyncio.sleep(0.25)

    async def _invoke(self, rpc, flow_id: str, payload):
        for attempt in range(8):  # lock contention is retried with a short backoff
            try:
                return await self.app.client.invoke_rpc(rpc, flow_id, payload)
            except RpcLockConflictError:
                await asyncio.sleep(0.1 * (attempt + 1))
        raise RpcLockConflictError  # type: ignore[call-arg]


async def _demo() -> None:
    import uuid

    app = await start_app()
    try:
        controller = AdoptionController(app)
        run = uuid.uuid4().hex[:6]

        async def show(label: str, number: str) -> None:
            print(label, await controller.get_application_state(number))

        # 1. passed visit, counselor approves
        a = f"app-{run}-1"
        await controller.submit_application(a, "Ana", "Biscuit the dog")
        await controller.wait_for_status(a, {"awaiting_counselor"})
        print("decide:", await controller.decide_application(a, True, "great fit"))
        await controller.wait_for_status(a, {"approved"})
        await show("approved:", a)
        print("late withdrawal:", await controller.withdraw_application(a))

        # 2. failed visit declines
        b = f"app-{run}-fail"
        await controller.submit_application(b, "Ben", "Misty the cat")
        await show("failed visit:", b) if await controller.wait_for_status(b, {"declined"}) else None

        # 3. withdrawal while the visit is still going
        c = f"app-{run}-slow"
        await controller.submit_application(c, "Cy", "Pip the rabbit")
        await controller.wait_for_status(c, {"awaiting_visit"})
        print("withdraw:", await controller.withdraw_application(c, "changed my mind"))
        for _ in range(40):
            state = await controller.get_application_state(c)
            if state.visit_stop_outcome != "pending":
                break
            await asyncio.sleep(0.25)
        await show("withdrawn:", c)
    finally:
        await app.close()


if __name__ == "__main__":
    asyncio.run(_demo())
