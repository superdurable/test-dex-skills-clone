"""Marking session and sheet grading Flows."""
from __future__ import annotations

import os
from dataclasses import dataclass
from datetime import timedelta

import httpx
from dex import (
    AsyncClient,
    AsyncContext,
    Attribute,
    AttributeMap,
    Channel,
    Context,
    Flow,
    FlowStatus,
    LongPollTimeoutError,
    PersistenceSchema,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    StartFlowOptions,
    Wait,
    force_complete,
    force_complete_if_channels_empty,
    go_to,
    go_to_many,
    graceful_complete,
    rpc,
)

MAX_PARALLEL_GRADING = 10  # scoring license
MAX_WAITING = 2000  # sheets waiting per session
# One Dex Channel holds 1000 pending messages, so the waiting list is split over two.
CHANNEL_LIMIT = 1000


def session_flow_id(session_number: str) -> str:
    return f"session-{session_number}"


def grading_number(session_number: str, sheet_id: str) -> str:
    """Grading number = Flow ID of the sheet's grading job (markers look it up by this)."""
    return f"grading-{session_number}-{sheet_id}"


@dataclass(frozen=True)
class Sheet:
    sheet_id: str
    candidate_number: str


@dataclass(frozen=True)
class SessionStart:
    session_number: str
    sheets: list[Sheet]


@dataclass(frozen=True)
class Counters:
    admitted: int = 0  # accepted into the session
    taken: int = 0  # handed to grading (being graded or finished)
    graded: int = 0  # graded successfully
    failed: int = 0  # grading job closed without a score

    @property
    def waiting(self) -> int:
        return self.admitted - self.taken

    @property
    def grading(self) -> int:
        return self.taken - self.graded - self.failed


@dataclass(frozen=True)
class SubmitResult:
    outcome: str  # accepted | duplicate | full


@dataclass(frozen=True)
class GradeJob:
    session_number: str
    sheet: Sheet


@dataclass(frozen=True)
class SessionSummary:
    graded: int
    failed: int


@dataclass(frozen=True)
class GradingInput:
    session_number: str
    sheet: Sheet


@dataclass(frozen=True)
class GradingResult:
    grading_number: str
    sheet_id: str
    score: int


COUNTERS = Attribute("counters", Counters)
# sheet-id (hex) -> grading number; used to recognise a sheet that was already admitted
ADMITTED = AttributeMap("admitted-sheets", str)
QUEUE_A = Channel("waiting-sheets-a", Sheet)
QUEUE_B = Channel("waiting-sheets-b", Sheet)

SCORE = Attribute("score", int)


def sheet_key(sheet_id: str) -> str:
    return sheet_id.encode().hex()


class Services:
    """Late-bound runtime services (the Client exists after the Registry)."""

    client: AsyncClient | None = None
    scoring_url: str = os.environ.get("DEX_TEST_SERVICES_URL", "")


SERVICES = Services()


# ---------------------------------------------------------------- grading job

class ScoreSheet(Step[GradingInput]):
    def get_step_options(self) -> StepOptions:
        # One scoring call answers within an hour; heartbeat timeout must cover the silence.
        return StepOptions(
            execute_method_timeout=timedelta(minutes=75),
            heartbeat_timeout=timedelta(minutes=75),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: GradingInput
    ) -> StepDecision:
        number = context.flow_id
        # Scoring is a pure computation keyed by the grading number, so repeating it is safe.
        async with httpx.AsyncClient(timeout=httpx.Timeout(70 * 60.0)) as http:
            response = await http.post(
                f"{SERVICES.scoring_url}/scoring/scores",
                json={
                    "grading_number": number,
                    "sheet_id": input.sheet.sheet_id,
                    "candidate_number": input.sheet.candidate_number,
                },
            )
            response.raise_for_status()
            score = int(response.json()["score"])
        SCORE.set(context, score)
        return graceful_complete(GradingResult(number, input.sheet.sheet_id, score))


class SheetGradingFlow(Flow[GradingInput]):
    def __init__(self) -> None:
        self.score_sheet = ScoreSheet()

    def get_steps(self) -> StepList[GradingInput]:
        return StepList.start_step(self.score_sheet)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(SCORE)


# -------------------------------------------------------------------- session

class OpenSession(Step[SessionStart]):
    def get_step_options(self) -> StepOptions:
        return StepOptions()

    def execute(self, context: Context, input: SessionStart) -> StepDecision:
        if not input.sheets:
            return force_complete(SessionSummary(0, 0))
        for index, sheet in enumerate(input.sheets):
            (QUEUE_A if index % 2 == 0 else QUEUE_B).publish(context, sheet)
            ADMITTED.set(context, sheet_key(sheet.sheet_id), grading_number(input.session_number, sheet.sheet_id))
        COUNTERS.set(context, Counters(admitted=len(input.sheets)))
        return go_to_many(
            *[StepMovement.of(TakeSheet, input.session_number) for _ in range(MAX_PARALLEL_GRADING)]
        )


class TakeSheet(Step[str]):
    """One of 10 workers: takes the next waiting sheet (the license limit)."""

    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.any_of(QUEUE_A.for_one(), QUEUE_B.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(COUNTERS.lock(),))

    def execute(self, context: Context, input: str) -> StepDecision:
        taken = QUEUE_A.results(context) or QUEUE_B.results(context)
        sheet = taken[0]
        counters = COUNTERS.get(context)
        COUNTERS.set(
            context,
            Counters(counters.admitted, counters.taken + 1, counters.graded, counters.failed),
        )
        return go_to(GradeSheet, GradeJob(input, sheet))


class GradeSheet(Step[GradeJob]):
    """Starts the sheet's own grading job and follows its run until it closes."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=5), heartbeat_timeout=timedelta(minutes=2))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: GradeJob
    ) -> StepDecision:
        client = SERVICES.client
        assert client is not None
        number = grading_number(input.session_number, input.sheet.sheet_id)
        # Stable request ID: a retry or a repeated attempt attaches to the same run.
        run_id = await client.start_flow(
            GRADING_FLOW,
            number,
            GradingInput(input.session_number, input.sheet),
            StartFlowOptions(request_id=f"start-{number}", ignore_already_started=True),
        )
        try:
            result = await client.wait_for_flow(number, timedelta(seconds=30), run_id=run_id)
        except LongPollTimeoutError:
            return go_to(GradeSheet, input)
        return go_to(FinishSheet, result.status is FlowStatus.COMPLETED)


class FinishSheet(Step[bool]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(COUNTERS.lock(),))

    def execute(self, context: Context, input: bool) -> StepDecision:
        c = COUNTERS.get(context)
        c = Counters(
            c.admitted, c.taken, c.graded + (1 if input else 0), c.failed + (0 if input else 1)
        )
        COUNTERS.set(context, c)
        again = StepMovement.of(TakeSheet, "")
        if c.grading > 0:
            return go_to(TakeSheet, "")
        # Nothing else is being graded. End the session only if, atomically at commit,
        # no sheet waits or was just taken: an accepted sheet then keeps the session open.
        return force_complete_if_channels_empty(
            SessionSummary(c.graded, c.failed), again, QUEUE_A, QUEUE_B
        )


class MarkingSessionFlow(Flow[SessionStart]):
    def __init__(self) -> None:
        self.open_session = OpenSession()
        self.take_sheet = TakeSheet()
        self.grade_sheet = GradeSheet()
        self.finish_sheet = FinishSheet()

    def get_steps(self) -> StepList[SessionStart]:
        return StepList.start_step(self.open_session).other_steps(
            self.take_sheet, self.grade_sheet, self.finish_sheet
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(COUNTERS, ADMITTED, QUEUE_A, QUEUE_B)

    @rpc(lock_attributes=(COUNTERS.lock(),), timeout=timedelta(seconds=20))
    def submit_sheet(self, context: Context, sheet: Sheet) -> RPCResult[SubmitResult]:
        counters = COUNTERS.get(context)
        key = sheet_key(sheet.sheet_id)
        if ADMITTED.get(context, key) is not None:
            return RPCResult(SubmitResult("duplicate"))
        size_a, size_b = QUEUE_A.size(context), QUEUE_B.size(context)
        if counters.waiting >= MAX_WAITING or min(size_a, size_b) >= CHANNEL_LIMIT:
            return RPCResult(SubmitResult("full"))
        session_number = context.flow_id.removeprefix("session-")
        (QUEUE_A if size_a <= size_b else QUEUE_B).publish(context, sheet)
        ADMITTED.set(context, key, grading_number(session_number, sheet.sheet_id))
        COUNTERS.set(
            context,
            Counters(counters.admitted + 1, counters.taken, counters.graded, counters.failed),
        )
        return RPCResult(SubmitResult("accepted"))


GRADING_FLOW = SheetGradingFlow()
SESSION_FLOW = MarkingSessionFlow()
