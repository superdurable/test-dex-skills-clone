"""One marking session: bounded intake, at most 10 concurrent gradings, self-ending."""
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, AttributeMap, Channel, ChannelMap, Context, Flow,
    FlowAlreadyStartedError, IdReusePolicy, PersistenceSchema, RPCResult, Step,
    StepDecision, StepList, StepMovement, StepOptions, StartFlowOptions, Timer, Wait,
    dead_end, force_complete, go_to, go_to_many, rpc,
)

from .grade_flow import REQUEST
from .models import (
    MAX_CONCURRENT, MAX_WAITING, Admitted, GradeOutcome, GradeRequest, Sheet,
    SessionStart, SessionSummary, SheetTicket, SubmitResult, grading_number, sheet_key,
)

# Counters. One lock (WAITING) serializes admission, taking a sheet, recording a
# result and ending, so "nothing waiting and nothing being graded" is decided atomically.
WAITING = Attribute("waiting", int)      # accepted, not yet being graded
GRADING = Attribute("grading", int)      # being graded now
GRADED = Attribute("graded", int)
FAILED = Attribute("failed", int)        # grading gave up (still counts as finished)
ADMITTED = AttributeMap("admitted", Admitted)   # business dedup by sheet id
# A Channel holds at most 1000 pending messages; the waiting list may hold 2000.
SHEETS_A = Channel("sheets-a", Sheet)
SHEETS_B = Channel("sheets-b", Sheet)
RESULTS = ChannelMap("grade-results", GradeOutcome)
SESSION = Attribute("session-number", str)

LOCK = WAITING.lock()
RECONCILE_INTERVAL = timedelta(minutes=5)


def _publish(context, sheet: Sheet, a: int, b: int) -> tuple[int, int]:
    if a <= b:
        SHEETS_A.publish(context, sheet)
        return a + 1, b
    SHEETS_B.publish(context, sheet)
    return a, b + 1


def _finish_if_idle(context):
    """Call under LOCK. Ends the session when nothing waits and nothing is graded."""
    if WAITING.get(context) == 0 and GRADING.get(context) == 0:
        return force_complete(SessionSummary(GRADED.get(context), FAILED.get(context)))
    return None


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Queue the first batch of sheets and start the grading workers."
class Intake(Step[SessionStart]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(LOCK,))

    def execute(self, context: Context, input: SessionStart) -> StepDecision:
        a, b = SHEETS_A.size(context), SHEETS_B.size(context)
        for sheet in input.sheets:
            a, b = _publish(context, sheet, a, b)
        done = _finish_if_idle(context)
        if done is not None:
            return done
        return go_to_many(*[StepMovement.of(TakeSheet, None) for _ in range(MAX_CONCURRENT)])


# dex:group group-id:grading group-label:"Grading slot"
# dex:explanation text:"One of ten slots: take the next waiting sheet."
class TakeSheet(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(LOCK,))

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.any_of(SHEETS_A.for_one(), SHEETS_B.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        got = list(SHEETS_A.results(context)) + list(SHEETS_B.results(context))
        if not got:
            return dead_end()
        WAITING.set(context, WAITING.get(context) - 1)
        GRADING.set(context, GRADING.get(context) + 1)
        return go_to(StartGrading, SheetTicket(got[0]))


# dex:group group-id:grading group-label:"Grading slot"
# dex:explanation text:"Start the sheet's own grading job, keyed by its grading number."
class StartGrading(Step[SheetTicket]):
    def __init__(self, deps) -> None:
        self._deps = deps

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: SheetTicket
    ) -> StepDecision:
        sheet = input.sheet
        req = GradeRequest(context.flow_id, SESSION.get(context),
                           sheet.sheet_id, sheet.candidate_number)
        gid = grading_number(req.session_number, sheet.sheet_id)
        client = self._deps.client
        opts = (StartFlowOptions(
            request_id=f"{context.flow_id}:{context.run_id}:{sheet.sheet_id}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
        ).with_attribute(REQUEST, req))
        try:
            run_id = await client.start_flow(self._deps.grade_flow, gid, req, opts)
        except FlowAlreadyStartedError:
            run_id = (await client.describe_flow(gid)).run_id
        return go_to(AwaitGrading, SheetTicket(sheet, run_id))


# dex:group group-id:grading group-label:"Grading slot"
# dex:explanation text:"Wait for the grading job's report; reconcile from the job if the report is lost."
class AwaitGrading(Step[SheetTicket]):
    def __init__(self, deps) -> None:
        self._deps = deps

    def wait_for(self, context: Context, input: SheetTicket) -> Wait:
        return Wait.any_of(
            RESULTS.for_one(sheet_key(input.sheet.sheet_id)),
            Timer.by_duration(RECONCILE_INTERVAL),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: SheetTicket
    ) -> StepDecision:
        key = sheet_key(input.sheet.sheet_id)
        outcome = None
        for msg in RESULTS.results(context, key):
            if msg.run_id == input.run_id:
                outcome = msg
        if outcome is None:
            outcome = await self._reconcile(context, input)
        if outcome is None:
            return go_to(AwaitGrading, input)
        return go_to(RecordOutcome, outcome)

    async def _reconcile(self, context, input: SheetTicket):
        from dex import FlowNotFoundError, FlowStatus
        from .grade_flow import OUTCOME
        session_number = SESSION.get(context)
        gid = grading_number(session_number, input.sheet.sheet_id)
        client = self._deps.client
        try:
            info = await client.describe_flow(gid)
        except FlowNotFoundError:
            return GradeOutcome(input.sheet.sheet_id, input.run_id, "failed", 0, "grading job missing")
        if info.run_id != input.run_id:
            return GradeOutcome(input.sheet.sheet_id, input.run_id, "failed", 0, "grading run replaced")
        if info.status is FlowStatus.RUNNING:
            values = await client.get_attributes(gid, OUTCOME)
            return values.get(OUTCOME)   # outcome recorded but report not yet delivered
        values = await client.get_attributes(gid, OUTCOME)
        found = values.get(OUTCOME)
        if found is not None:
            return found
        return GradeOutcome(input.sheet.sheet_id, input.run_id, "failed", 0,
                            f"grading job ended as {info.status.value}")


# dex:group group-id:grading group-label:"Grading slot"
# dex:explanation text:"Count the finished sheet, end the session if idle, else take the next sheet."
class RecordOutcome(Step[GradeOutcome]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(LOCK,))

    def execute(self, context: Context, input: GradeOutcome) -> StepDecision:
        GRADING.set(context, GRADING.get(context) - 1)
        if input.status == "graded":
            GRADED.set(context, GRADED.get(context) + 1)
        else:
            FAILED.set(context, FAILED.get(context) + 1)
        done = _finish_if_idle(context)
        if done is not None:
            return done
        return go_to(TakeSheet, None)


class MarkingSessionFlow(Flow[SessionStart]):
    def __init__(self, deps) -> None:
        self.intake = Intake()
        self.take_sheet = TakeSheet()
        self.start_grading = StartGrading(deps)
        self.await_grading = AwaitGrading(deps)
        self.record_outcome = RecordOutcome()

    def get_steps(self) -> StepList[SessionStart]:
        return StepList.start_step(self.intake).other_steps(
            self.take_sheet, self.start_grading, self.await_grading, self.record_outcome)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            SESSION, WAITING, GRADING, GRADED, FAILED, ADMITTED, SHEETS_A, SHEETS_B, RESULTS)

    @rpc(timeout=timedelta(seconds=20), lock_attributes=[LOCK])
    def submit_sheet(self, context: Context, sheet: Sheet) -> RPCResult[SubmitResult]:
        """Station sends a sheet. Fails (closed run) once the session has ended."""
        waiting = WAITING.get(context)
        try:
            known = ADMITTED.get(context, sheet_key(sheet.sheet_id))
        except KeyError:
            known = None
        if known is not None:
            return RPCResult(SubmitResult("duplicate", waiting))
        if waiting >= MAX_WAITING:
            return RPCResult(SubmitResult("full", waiting))
        _publish(context, sheet, SHEETS_A.size(context), SHEETS_B.size(context))
        WAITING.set(context, waiting + 1)
        ADMITTED.set(context, sheet_key(sheet.sheet_id), Admitted(sheet.candidate_number))
        return RPCResult(SubmitResult("accepted", waiting + 1))

    @rpc(timeout=timedelta(seconds=20))
    def record_grade(self, context: Context, outcome: GradeOutcome) -> None:
        """Called by a grading job when it finishes."""
        RESULTS.publish(context, sheet_key(outcome.sheet_id), outcome)
