"""Marking sessions and sheet grading, built on Dex.

SessionFlow  - one Flow per marking session (Flow ID = session number).
GradingFlow  - one top-level Flow per sheet (Flow ID = grading number), so markers
               can look it up and regrade it by that number.
"""

from __future__ import annotations

import asyncio
import os
from dataclasses import dataclass, field
from datetime import timedelta

import httpx

from dex import (
    AsyncClient,
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    FlowAlreadyStartedError,
    FlowStatus,
    LongPollTimeoutError,
    PersistenceSchema,
    RPCResult,
    StartFlowOptions,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Wait,
    force_complete,
    force_complete_if_channels_empty,
    force_fail,
    go_to,
    go_to_many,
    graceful_complete,
    rpc,
    FlowTimeoutPolicy,
)

MAX_PARALLEL_GRADING = 10  # scoring license
MAX_WAITING = 2000  # per session
CHANNEL_LIMIT = 1000  # Dex limit of pending messages per Channel -> two intake channels


def grading_number(session_number: str, sheet_id: str) -> str:
    return f"grading-{session_number}-{sheet_id}"


# ---------------------------------------------------------------- data


@dataclass(frozen=True)
class Sheet:
    sheet_id: str
    candidate_number: str


@dataclass(frozen=True)
class SessionStart:
    session_number: str
    sheets: list[Sheet] = field(default_factory=list)


@dataclass(frozen=True)
class SheetBurst:
    burst_id: str
    sheets: list[Sheet] = field(default_factory=list)


@dataclass(frozen=True)
class SendResult:
    accepted: int  # the first `accepted` sheets of the burst were taken
    full: bool  # the rest were refused because the session is full: send again later


@dataclass(frozen=True)
class Counts:
    graded: int = 0  # graded with a score
    failed: int = 0  # grading ended without a score (permanent failure)
    grading: int = 0
    waiting: int = 0


@dataclass(frozen=True)
class Tally:
    graded: int = 0
    failed: int = 0
    grading: int = 0


@dataclass(frozen=True)
class Slot:
    slot: int


@dataclass(frozen=True)
class Taken:
    slot: int
    session_number: str
    sheet: Sheet


@dataclass(frozen=True)
class Finished:
    slot: int
    sheet_id: str
    scored: bool


@dataclass(frozen=True)
class SessionSummary:
    graded: int
    failed: int
    refused_at_start: int


@dataclass(frozen=True)
class GradingRequest:
    grading_number: str
    session_number: str
    sheet: Sheet


@dataclass(frozen=True)
class GradingResult:
    grading_number: str
    sheet_id: str
    score: int


# ---------------------------------------------------------------- grading flow

G_REQUEST = Attribute("grading-request", GradingRequest)
G_SCORE = Attribute("score", int)
G_STATE = Attribute("grading-state", str)  # "scoring" | "scored" | "failed"


class ScoreSheet(Step[GradingRequest]):
    """Calls the scoring service (one call answers within an hour)."""

    def get_step_options(self) -> StepOptions:
        # One call may stay silent for up to an hour: we heartbeat while waiting.
        return StepOptions(
            execute_method_timeout=timedelta(hours=2),
            heartbeat_timeout=timedelta(minutes=2),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: GradingRequest
    ) -> StepDecision:
        G_REQUEST.set(context, input)
        G_STATE.set(context, "scoring")
        base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
        async with httpx.AsyncClient(timeout=httpx.Timeout(75 * 60.0)) as http:
            call = asyncio.ensure_future(
                http.post(
                    f"{base}/scoring/scores",
                    json={
                        "grading_number": input.grading_number,
                        "sheet_id": input.sheet.sheet_id,
                        "candidate_number": input.sheet.candidate_number,
                    },
                )
            )
            try:
                while True:
                    done, _ = await asyncio.wait({call}, timeout=30)
                    if done:
                        break
                    if context.is_cancellation_requested():
                        call.cancel()
                        raise asyncio.CancelledError()
                    await context.heartbeat()
                response = call.result()
            finally:
                if not call.done():
                    call.cancel()
        if 400 <= response.status_code < 500:
            G_STATE.set(context, "failed")
            return force_fail(f"scoring rejected the sheet: {response.status_code} {response.text[:200]}")
        response.raise_for_status()  # 5xx: retried by Dex
        score = int(response.json()["score"])
        G_SCORE.set(context, score)
        G_STATE.set(context, "scored")
        return graceful_complete(GradingResult(input.grading_number, input.sheet.sheet_id, score))


class GradingFlow(Flow[GradingRequest]):
    def __init__(self) -> None:
        self.score_sheet = ScoreSheet()

    def get_steps(self) -> StepList[GradingRequest]:
        return StepList.start_step(self.score_sheet)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(G_REQUEST, G_SCORE, G_STATE)


# ---------------------------------------------------------------- session flow

INTAKE_A = Channel("intake-a", Sheet)
INTAKE_B = Channel("intake-b", Sheet)
TALLY = Attribute("tally", Tally)
REFUSED_AT_START = Attribute("refused-at-start", int)
OPENED = Attribute("opened", bool)  # set when the first batch is queued; admission waits for it


class ClientHolder:
    """The Client needs the Registry, which needs the Flows: set after wiring."""

    client: AsyncClient | None = None

    def get(self) -> AsyncClient:
        assert self.client is not None, "client not wired"
        return self.client


def _split_room(size_a: int, size_b: int) -> tuple[int, int]:
    return max(0, CHANNEL_LIMIT - size_a), max(0, CHANNEL_LIMIT - size_b)


class OpenSession(Step[SessionStart]):
    """Queues the first batch and starts the grading slots."""

    def execute(self, context: Context, input: SessionStart) -> StepDecision:
        sizes = [0, 0]
        refused = 0
        for sheet in input.sheets:
            room_a, room_b = _split_room(*sizes)
            if room_a + room_b <= 0:
                refused += 1
                continue
            index = 0 if room_a >= room_b else 1
            (INTAKE_A if index == 0 else INTAKE_B).publish(context, sheet)
            sizes[index] += 1
        REFUSED_AT_START.set(context, refused)
        OPENED.set(context, True)
        TALLY.set(context, Tally())
        if sum(sizes) == 0:
            # Nothing waiting and nothing being graded: the session ends by itself.
            return force_complete(SessionSummary(0, 0, refused))
        return go_to_many(*[StepMovement.of(TakeSheet, Slot(i)) for i in range(MAX_PARALLEL_GRADING)])


class TakeSheet(Step[Slot]):
    """One of 10 grading slots: takes the next waiting sheet."""

    def wait_for(self, context: Context, input: Slot) -> Wait:
        return Wait.any_of(INTAKE_A.for_one(), INTAKE_B.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(TALLY.lock(),))

    def execute(self, context: Context, input: Slot) -> StepDecision:
        taken = list(INTAKE_A.results(context)) + list(INTAKE_B.results(context))
        tally = TALLY.get(context) or Tally()
        TALLY.set(context, Tally(tally.graded, tally.failed, tally.grading + 1))
        return go_to(GradeSheet, Taken(input.slot, context.flow_id, taken[0]))


class GradeSheet(Step[Taken]):
    """Starts the sheet's own grading job and waits until it is closed."""

    def __init__(self, holder: ClientHolder, grading_flow: GradingFlow) -> None:
        self._holder = holder
        self._grading_flow = grading_flow

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(hours=8),
            heartbeat_timeout=timedelta(minutes=2),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Taken
    ) -> StepDecision:
        client = self._holder.get()
        number = grading_number(input.session_number, input.sheet.sheet_id)
        request = GradingRequest(number, input.session_number, input.sheet)
        try:
            await client.start_flow(
                self._grading_flow,
                number,
                request,
                StartFlowOptions(
                    timeout=timedelta(hours=6),
                    timeout_policy=FlowTimeoutPolicy.FAIL,
                    request_id=number,  # a retry of this Step attaches to the same run
                    ignore_already_started=True,
                ),
            )
        except FlowAlreadyStartedError:
            # Same grading number started by someone else (e.g. a marker): it is the job.
            pass
        # The status of the grading run is the truth about how it ended.
        while True:
            await context.heartbeat()
            try:
                result = await client.wait_for_flow(number, timedelta(seconds=20))
            except LongPollTimeoutError:
                continue
            break
        return go_to(RecordResult, Finished(input.slot, input.sheet.sheet_id, result.status is FlowStatus.COMPLETED))


class RecordResult(Step[Finished]):
    """Books the outcome; ends the session when nothing waits or is graded."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(TALLY.lock(),))

    def execute(self, context: Context, input: Finished) -> StepDecision:
        t = TALLY.get(context) or Tally()
        t = Tally(
            t.graded + (1 if input.scored else 0),
            t.failed + (0 if input.scored else 1),
            t.grading - 1,
        )
        TALLY.set(context, t)
        again = StepMovement.of(TakeSheet, Slot(input.slot))
        if t.grading > 0:
            return go_to(TakeSheet, Slot(input.slot))
        # Atomic check at commit: a sheet accepted a moment ago (or taken by a slot
        # that has not booked itself yet) keeps the session open.
        return force_complete_if_channels_empty(
            SessionSummary(t.graded, t.failed, REFUSED_AT_START.get(context) or 0),
            again,
            INTAKE_A,
            INTAKE_B,
        )


class SessionFlow(Flow[SessionStart]):
    def __init__(self, holder: ClientHolder, grading_flow: GradingFlow) -> None:
        self.open_session = OpenSession()
        self.take_sheet = TakeSheet()
        self.grade_sheet = GradeSheet(holder, grading_flow)
        self.record_result = RecordResult()

    def get_steps(self) -> StepList[SessionStart]:
        return StepList.start_step(self.open_session).other_steps(
            self.take_sheet, self.grade_sheet, self.record_result
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(INTAKE_A, INTAKE_B, TALLY, REFUSED_AT_START, OPENED)

    @rpc(timeout=timedelta(seconds=20))
    def send_sheets(self, context: Context, burst: SheetBurst) -> RPCResult[SendResult]:
        """Admission: no lock, so concurrent stations never block each other.

        Capacity is bounded by the two Channels (1000 each = 2000 waiting). A publish
        that would overflow fails as a whole (the client maps that to "full").
        """
        if not OPENED.get(context):
            # The first batch is still being queued (it must fit the Channels): try again.
            return RPCResult(SendResult(0, True))
        sizes = [INTAKE_A.size(context), INTAKE_B.size(context)]
        accepted = 0
        for sheet in burst.sheets:
            room_a, room_b = _split_room(*sizes)
            if room_a + room_b <= 0:
                break
            index = 0 if room_a >= room_b else 1
            (INTAKE_A if index == 0 else INTAKE_B).publish(context, sheet)
            sizes[index] += 1
            accepted += 1
        return RPCResult(SendResult(accepted, accepted < len(burst.sheets)))

    @rpc(timeout=timedelta(seconds=20))
    def get_counts(self, context: Context) -> RPCResult[Counts]:
        t = TALLY.get(context) or Tally()
        waiting = INTAKE_A.size(context) + INTAKE_B.size(context)
        return RPCResult(Counts(t.graded, t.failed, t.grading, waiting))
