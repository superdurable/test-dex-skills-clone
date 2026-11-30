"""HomeVisitFlow: the stand-alone, tracked home-visit job.

Identified, retried, and stopped by its own visit number (the Flow ID). The
application starts it, and partner shelters start it directly through
``start_home_visit``. A visit nobody stops ends by itself after 21 days.
"""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from datetime import timedelta
from typing import Protocol

from dex import (
    AsyncClient,
    AsyncContext,
    Attribute,
    Context,
    Flow,
    FlowTimeoutPolicy,
    IdReusePolicy,
    PersistenceSchema,
    RetryPolicy,
    Step,
    StartFlowOptions,
    StepDecision,
    StepList,
    StepOptions,
    go_to,
    graceful_complete,
)

from .services import VISIT_TIMED_OUT, VisitService

VISIT_TIME_LIMIT = timedelta(days=21)
_POLL_SLICE_SECONDS = 5  # attempt-local pacing, not a business time
_SLICES_PER_POLL = 60  # ask the visit service about every 5 minutes

VISIT_STATUS = Attribute("visit-status", str)  # in_progress | pass | fail | timed_out
VISIT_APPLICATION = Attribute("visit-application", str)  # "" for a partner's own visit


@dataclass(frozen=True)
class HomeVisitRequest:
    visit_number: str
    applicant: str
    animal: str
    application_number: str = ""  # set only when an adoption application asked for it


@dataclass(frozen=True)
class VisitOutcome:
    visit_number: str
    result: str  # pass | fail | timed_out
    application_number: str = ""


class ApplicationNotifier(Protocol):
    async def report_visit_outcome(self, outcome: VisitOutcome) -> None:
        """Tell the application that asked for the visit. Must tolerate a closed application."""


def home_visit_flow_id(visit_number: str) -> str:
    return visit_number


async def start_home_visit(
    client: AsyncClient, flow: "HomeVisitFlow", request: HomeVisitRequest
) -> str:
    """The one way to start a visit, for the application and for partners alike.

    Idempotent for one visit number: a repeated start returns the existing run.
    Always applies the 21-day limit.
    """
    options = StartFlowOptions(
        request_id=f"home-visit-{request.visit_number}",
        ignore_already_started=True,
        id_reuse_policy=IdReusePolicy.DISALLOW,
        timeout=VISIT_TIME_LIMIT,
        timeout_policy=FlowTimeoutPolicy.HANDLER,
    ).with_attribute(VISIT_STATUS, "in_progress").with_attribute(
        VISIT_APPLICATION, request.application_number
    )
    return await client.start_flow(
        flow, home_visit_flow_id(request.visit_number), request, options
    )


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Ask the visit service until the visit ends with pass or fail."
class AwaitVisitResult(Step[HomeVisitRequest]):
    def __init__(self, visit_service: VisitService) -> None:
        self._visit_service = visit_service

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=VISIT_TIME_LIMIT + timedelta(days=1),
            heartbeat_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=3),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: HomeVisitRequest
    ) -> StepDecision:
        # Polling pattern: one long Execute with short calls and heartbeats.
        while True:
            result = self._visit_service.get_visit_result(input.visit_number)
            if result is not None:
                VISIT_STATUS.set(context, result)
                return go_to(
                    ReportVisitOutcome,
                    VisitOutcome(input.visit_number, result, input.application_number),
                )
            for _ in range(_SLICES_PER_POLL):
                if context.is_cancellation_requested():
                    return graceful_complete("canceled")
                await asyncio.sleep(_POLL_SLICE_SECONDS)
                await context.heartbeat(input.visit_number)


# dex:group group-id:visit group-label:"Home visit"
# dex:explanation text:"Tell the requesting application how the visit ended, if one asked."
class ReportVisitOutcome(Step[VisitOutcome]):
    def __init__(self, notifier: ApplicationNotifier) -> None:
        self._notifier = notifier

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=1),
            execute_retry=RetryPolicy(maximum_attempts=5),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: VisitOutcome
    ) -> StepDecision:
        if input.application_number:
            await self._notifier.report_visit_outcome(input)
        return graceful_complete(input.result)


class HomeVisitFlow(Flow[HomeVisitRequest]):
    def __init__(self, visit_service: VisitService, notifier: ApplicationNotifier) -> None:
        self.await_visit_result = AwaitVisitResult(visit_service)
        self.report_visit_outcome = ReportVisitOutcome(notifier)

    def get_steps(self) -> StepList[HomeVisitRequest]:
        return StepList.start_step(self.await_visit_result).other_steps(self.report_visit_outcome)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(VISIT_STATUS, VISIT_APPLICATION)

    def handle_timeout(self, context: Context) -> StepDecision:
        """21 days passed without a result or a stop: end the visit as timed out."""
        VISIT_STATUS.set(context, VISIT_TIMED_OUT)
        return go_to(
            ReportVisitOutcome,
            VisitOutcome(context.flow_id, VISIT_TIMED_OUT, VISIT_APPLICATION.get(context) or ""),
        )
