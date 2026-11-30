"""A survey study across respondent panels."""
from __future__ import annotations

import asyncio
from dataclasses import dataclass, replace
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Flow, PersistenceSchema, RetryPolicy, Step, StepDecision, StepList,
    StepOptions, Timer, Wait, Context, go_to, graceful_complete,
)

from .fieldwork_client import ClientHolder, read_fieldwork, request_stop, start_fieldwork
from .fieldwork_flow import FieldworkFlow
from .models import (
    POLL_INTERVAL, FieldworkRequest, PanelEntry, PanelResult, StudyReport, StudyRequest,
    fieldwork_number_for,
)

ENTRIES = Attribute("entries", list[PanelEntry])
REPORT = Attribute("report", StudyReport)
CONCURRENCY = 16


@dataclass(frozen=True)
class MonitorInput:
    kind: str
    total_panels: int
    pass_number: int


def _by_fw(report: StudyReport) -> dict[str, PanelResult]:
    return {r.fieldwork_number: r for r in report.ended}


# dex:group group-id:start group-label:"Start"
# dex:explanation text:"Start fieldwork on every panel; record panels that were not admitted."
class StartFieldworks(Step[StudyRequest]):
    def __init__(self, holder: ClientHolder, fieldwork: FieldworkFlow) -> None:
        self._holder = holder
        self._fieldwork = fieldwork

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=30),
            heartbeat_timeout=timedelta(minutes=30),
            execute_retry=RetryPolicy(total_duration=timedelta(days=1)),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: StudyRequest
    ) -> StepDecision:
        client = self._holder.get()
        sem = asyncio.Semaphore(CONCURRENCY)

        async def one(panel_id: str) -> PanelEntry:
            number = fieldwork_number_for(input.study_number, panel_id)
            req = FieldworkRequest(number, panel_id, input.questionnaire)
            async with sem:  # idempotent: the request ID is derived from the details
                admitted, run_id = await start_fieldwork(client, self._fieldwork, req)
            return PanelEntry(panel_id, number, admitted, run_id)

        entries = list(await asyncio.gather(*(one(p) for p in input.panels)))
        ENTRIES.set(context, entries)
        REPORT.set(
            context,
            StudyReport(
                input.study_number, input.kind, "running",
                still_running=[e.fieldwork_number for e in entries if e.admitted],
                not_admitted=[e.panel_id for e in entries if not e.admitted],
            ),
        )
        return go_to(MonitorFieldwork, MonitorInput(input.kind, len(input.panels), 0))


# dex:group group-id:monitor group-label:"Monitor"
# dex:explanation text:"Read which fieldwork ended; close the study when its rule is met."
class MonitorFieldwork(Step[MonitorInput]):
    def __init__(self, holder: ClientHolder) -> None:
        self._holder = holder

    def wait_for(self, context: Context, input: MonitorInput) -> Wait:
        if input.pass_number == 0:
            return Wait.skip_immediately()
        return Wait.until(Timer.by_duration(POLL_INTERVAL))

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=30), heartbeat_timeout=timedelta(minutes=30))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: MonitorInput
    ) -> StepDecision:
        client = self._holder.get()
        report = REPORT.get(context)
        entries = ENTRIES.get(context)
        admitted = [e for e in entries if e.admitted]
        known = _by_fw(report)
        pending = [e for e in admitted if e.fieldwork_number not in known]
        sem = asyncio.Semaphore(CONCURRENCY)

        async def check(e: PanelEntry) -> PanelResult | None:
            async with sem:
                state, outcome = await read_fieldwork(client, e.fieldwork_number)
            if state == "running":
                return None
            if outcome is None:
                outcome_status, count = "failed", 0
            else:
                outcome_status, count = outcome.status, outcome.response_count
            return PanelResult(e.panel_id, e.fieldwork_number, outcome_status, count)

        found = [r for r in await asyncio.gather(*(check(e) for e in pending)) if r is not None]
        ended = list(report.ended) + found
        ended_numbers = {r.fieldwork_number for r in ended}
        still = [e.fieldwork_number for e in admitted if e.fieldwork_number not in ended_numbers]

        if input.kind == "quick":
            half = (input.total_panels + 1) // 2
            target = min(half, len(admitted))  # too few admitted: wait for all of them
        else:
            target = len(admitted)
        report = replace(report, ended=ended, still_running=still)

        if len(ended) >= target:
            if still:  # quick study: the rest must stop paying respondents
                REPORT.set(context, report)
                return go_to(StopRemaining, None)
            report = replace(report, state="closed")
            REPORT.set(context, report)
            return graceful_complete(report)
        REPORT.set(context, report)
        return go_to(MonitorFieldwork, MonitorInput(input.kind, input.total_panels, input.pass_number + 1))


# dex:group group-id:close group-label:"Close"
# dex:explanation text:"Stop the fieldwork still going, then close the quick study."
class StopRemaining(Step[None]):
    def __init__(self, holder: ClientHolder, fieldwork: FieldworkFlow) -> None:
        self._holder = holder
        self._fieldwork = fieldwork

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=30),
            heartbeat_timeout=timedelta(minutes=30),
            execute_retry=RetryPolicy(total_duration=timedelta(days=1)),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        client = self._holder.get()
        report = REPORT.get(context)
        sem = asyncio.Semaphore(CONCURRENCY)
        entries = {e.fieldwork_number: e for e in ENTRIES.get(context)}

        async def stop(number: str) -> tuple[str, bool, PanelResult | None]:
            async with sem:
                if await request_stop(client, self._fieldwork, number):
                    return number, True, None
                # it ended on its own before the stop reached it: it counts as ended
                _, outcome = await read_fieldwork(client, number)
                status = outcome.status if outcome else "failed"
                count = outcome.response_count if outcome else 0
                return number, False, PanelResult(entries[number].panel_id, number, status, count)

        outcomes = await asyncio.gather(*(stop(n) for n in report.still_running))
        stopped = [n for n, accepted, _ in outcomes if accepted]
        late = [r for _, _, r in outcomes if r is not None]
        report = replace(
            report, state="closed", ended=list(report.ended) + late, still_running=[],
            stopped_fieldworks=stopped,
        )
        REPORT.set(context, report)
        return graceful_complete(report)


class StudyFlow(Flow[StudyRequest]):
    def __init__(self, holder: ClientHolder, fieldwork: FieldworkFlow) -> None:
        self.start_fieldworks = StartFieldworks(holder, fieldwork)
        self.monitor_fieldwork = MonitorFieldwork(holder)
        self.stop_remaining = StopRemaining(holder, fieldwork)

    def get_steps(self) -> StepList[StudyRequest]:
        return StepList.start_step(self.start_fieldworks).other_steps(self.monitor_fieldwork, self.stop_remaining)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(ENTRIES, REPORT)
