"""A marking session: bounded waiting queue, at most 10 concurrent gradings, self-ending."""
from dataclasses import replace
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, IdReusePolicy, PersistenceSchema,
    RPCResult, RetryPolicy, StartFlowOptions, Step, StepDecision, StepList,
    StepMovement, StepOptions, Wait, force_complete_if_channels_empty, go_to, rpc,
)

from marking.gateway import Gateway
from marking.models import (
    ACCEPTED, MAX_CONCURRENT_GRADINGS, MAX_WAITING_SHEETS, SESSION_FULL,
    GradingBatch, GradingReport, GradingRequest, SessionResult, SessionStart,
    SessionState, Sheet, grading_number, session_number_of,
)

STATE = Attribute("session-state", SessionState)
WAITING_SHEETS = Channel("waiting-sheets", Sheet)  # FIFO queue of accepted sheets
FINISHED_GRADINGS = Channel("finished-gradings", GradingReport)  # reports from grading jobs


def _state(context: Context) -> SessionState:
    return STATE.get(context) or SessionState()


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Accept the first batch of sheets from the scanning stations, up to the queue limit."
class OpenMarkingSession(Step[SessionStart]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: SessionStart) -> StepDecision:
        state = _state(context)
        room = MAX_WAITING_SHEETS - state.waiting
        taken, refused = input.first_batch[:room], input.first_batch[room:]
        for sheet in taken:
            WAITING_SHEETS.publish(context, sheet)
        STATE.set(
            context,
            replace(
                state,
                waiting=state.waiting + len(taken),
                refused_at_start=[s.sheet_id for s in refused],
            ),
        )
        return go_to(DispatchSheets, None)


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Move waiting sheets into grading while fewer than 10 are being graded; end the session when idle."
class DispatchSheets(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def wait_for(self, context: Context, input: None) -> Wait:
        state = _state(context)
        if state.waiting == 0 and not state.in_flight:
            return Wait.skip_immediately()  # idle: let Execute decide whether to end
        # Gradings only start in Execute, so this is a lower bound on free slots.
        free = MAX_CONCURRENT_GRADINGS - len(state.in_flight)
        if free <= 0:
            return Wait.until(FINISHED_GRADINGS.at_least(1))
        return Wait.any_of(
            WAITING_SHEETS.for_range(at_least=1, at_most=free),
            FINISHED_GRADINGS.at_least(1),
        )

    def execute(self, context: Context, input: None) -> StepDecision:
        state = _state(context)
        sheets = WAITING_SHEETS.results(context)
        # Apply grading reports; a repeated report for the same sheet changes nothing.
        for report in FINISHED_GRADINGS.results(context):
            if report.sheet_id in state.in_flight:
                state = replace(
                    state,
                    in_flight=[s for s in state.in_flight if s != report.sheet_id],
                    graded=state.graded + (1 if report.ok else 0),
                    failed=state.failed + (0 if report.ok else 1),
                )
        if sheets:
            # Commit "being graded" before any grading starts, so a fast report is never unknown.
            STATE.set(
                context,
                replace(
                    state,
                    waiting=state.waiting - len(sheets),
                    in_flight=[*state.in_flight, *(s.sheet_id for s in sheets)],
                ),
            )
            return go_to(
                StartSheetGradings,
                GradingBatch(session_number_of(context.flow_id), list(sheets)),
            )
        STATE.set(context, state)
        if state.waiting == 0 and not state.in_flight:
            # A sheet accepted just now is still pending in the Channel, so the Flow
            # does not close and the loop grades it.
            return force_complete_if_channels_empty(
                SessionResult(session_number_of(context.flow_id), state.graded, state.failed),
                StepMovement.of(DispatchSheets, None),
                WAITING_SHEETS,
                FINISHED_GRADINGS,
            )
        return go_to(DispatchSheets, None)


# dex:group group-id:dispatch group-label:"Dispatch"
# dex:explanation text:"Start one top-level grading job per sheet, identified by its grading number."
class StartSheetGradings(Step[GradingBatch]):
    def __init__(self, gateway: Gateway) -> None:
        self.gateway = gateway

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=10, total_duration=timedelta(minutes=30)),
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: GradingBatch
    ) -> StepDecision:
        for sheet in input.sheets:
            number = grading_number(input.session_number, sheet.sheet_id)
            # Stable Flow ID + request ID: a retry of this Step never double-starts.
            await self.gateway.client.start_flow(
                self.gateway.grading_flow,
                number,
                GradingRequest(input.session_number, sheet),
                StartFlowOptions(
                    request_id=f"start-{number}",
                    ignore_already_started=True,
                    id_reuse_policy=IdReusePolicy.DISALLOW,
                ),
            )
        return go_to(DispatchSheets, None)


class MarkingSessionFlow(Flow[SessionStart]):
    def __init__(self, gateway: Gateway) -> None:
        self.open_marking_session = OpenMarkingSession()
        self.dispatch_sheets = DispatchSheets()
        self.start_sheet_gradings = StartSheetGradings(gateway)

    def get_steps(self) -> StepList[SessionStart]:
        return StepList.start_step(self.open_marking_session).other_steps(
            self.dispatch_sheets, self.start_sheet_gradings
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, WAITING_SHEETS, FINISHED_GRADINGS)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STATE.lock(),))
    def submit_sheet(self, context: Context, sheet: Sheet) -> RPCResult[str]:
        state = _state(context)
        if state.waiting >= MAX_WAITING_SHEETS:
            return RPCResult(SESSION_FULL)
        STATE.set(context, replace(state, waiting=state.waiting + 1))
        WAITING_SHEETS.publish(context, sheet)
        return RPCResult(ACCEPTED)

    @rpc(timeout=timedelta(seconds=10))
    def report_sheet_graded(self, context: Context, report: GradingReport) -> RPCResult[None]:
        # Lock-free: only publish; the dispatcher is the single writer of the counts.
        FINISHED_GRADINGS.publish(context, report)
        return RPCResult(None)
