"""One marking session: admits sheets, grades at most 10 at a time, ends itself when idle."""

from dataclasses import dataclass, field
from datetime import timedelta
from typing import Protocol

from dex import (
    AsyncContext,
    Attribute,
    AttributeMap,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Wait,
    force_complete_if_channels_empty,
    go_to,
    graceful_complete,
    rpc,
)

MAX_WAITING_SHEETS = 2000  # the session keeps at most this many sheets waiting
MAX_CONCURRENT_GRADING = 10  # scoring license: sheets of one session graded at once


class GradingStarter(Protocol):
    """Starts the tracked grading job of one sheet. Idempotent per grading number."""

    async def start_grading(
        self, grading_number: str, session_number: str, sheet_id: str, scan_ref: str
    ) -> None: ...


def grading_number_for(session_number: str, sheet_id: str) -> str:
    """The sheet's grading number: the Flow ID markers use to look the job up."""
    return f"grading-{session_number}-{sheet_id}"


@dataclass(frozen=True)
class SheetScan:
    sheet_id: str  # unique within the session, assigned by the scanning station
    scan_ref: str  # where the scanned image lives


@dataclass(frozen=True)
class SessionStart:
    session_number: str
    first_sheets: list[SheetScan] = field(default_factory=list)


@dataclass(frozen=True)
class SheetBatch:
    sheets: list[SheetScan]


@dataclass(frozen=True)
class BatchReceipt:
    accepted_sheet_ids: list[str]
    send_again_later_sheet_ids: list[str]  # the session was full for these


@dataclass(frozen=True)
class SheetResult:
    grading_number: str
    graded: bool  # False: the scoring service gave up on this sheet


@dataclass(frozen=True)
class SessionCounts:
    graded: int
    failed: int
    grading: int
    waiting: int


@dataclass(frozen=True)
class SessionSummary:
    graded: int
    failed: int


SHEETS_WAITING = Channel("sheets-waiting", SheetScan)
SHEET_RESULTS = Channel("sheet-results", SheetResult)
SHEETS_GRADING = AttributeMap("sheets-grading", str)  # grading number -> sheet id
GRADED_COUNT = Attribute("graded-count", int)
FAILED_COUNT = Attribute("failed-count", int)
ADMISSION = Attribute("admission", str)  # lock only: serializes capacity checks


# dex:group group-id:session group-label:"Session"
# dex:explanation text:"Queue the first batch of sheets and begin dispatching them."
class OpenSession(Step[SessionStart]):
    def execute(self, context: Context, input: SessionStart) -> StepDecision:
        if not input.first_sheets:
            return graceful_complete(SessionSummary(0, 0))
        for sheet in input.first_sheets:
            SHEETS_WAITING.publish(context, sheet)
        return go_to(ProcessSession, None)


# dex:group group-id:session group-label:"Session"
# dex:explanation text:"Start grading waiting sheets within the license limit, count finished ones, and end the session when idle."
class ProcessSession(Step[None]):
    def __init__(self, grading: GradingStarter) -> None:
        self.grading = grading

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            wait_for_load_attribute_maps=(SHEETS_GRADING,),
            execute_load_attribute_maps=(SHEETS_GRADING,),
            execute_method_timeout=timedelta(minutes=2),
        )

    def wait_for(self, context: Context, input: None) -> Wait:
        free_slots = MAX_CONCURRENT_GRADING - SHEETS_GRADING.get_map_size(context)
        if free_slots > 0:
            return Wait.any_of(
                SHEET_RESULTS.at_least(1),
                SHEETS_WAITING.for_range(at_least=1, at_most=free_slots),
            )
        return Wait.until(SHEET_RESULTS.at_least(1))

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        grading_now = SHEETS_GRADING.get_map_size(context)

        graded = 0
        failed = 0
        for result in SHEET_RESULTS.results(context):
            if SHEETS_GRADING.get(context, result.grading_number) is None:
                continue  # a repeated report for a sheet already counted
            SHEETS_GRADING.delete(context, result.grading_number)
            grading_now -= 1
            if result.graded:
                graded += 1
            else:
                failed += 1
        if graded:
            GRADED_COUNT.set(context, GRADED_COUNT.get(context) + graded)
        if failed:
            FAILED_COUNT.set(context, FAILED_COUNT.get(context) + failed)

        for sheet in SHEETS_WAITING.results(context):
            grading_number = grading_number_for(context.flow_id, sheet.sheet_id)
            await self.grading.start_grading(
                grading_number, context.flow_id, sheet.sheet_id, sheet.scan_ref
            )
            SHEETS_GRADING.set(context, grading_number, sheet.sheet_id)
            grading_now += 1

        if grading_now > 0:
            return go_to(ProcessSession, None)
        # Nothing is being graded. End only if no sheet was accepted meanwhile;
        # Dex checks this atomically with the commit, so no accepted sheet is lost.
        return force_complete_if_channels_empty(
            SessionSummary(
                GRADED_COUNT.get(context) + graded, FAILED_COUNT.get(context) + failed
            ),
            StepMovement.of(ProcessSession, None),
            SHEETS_WAITING,
            SHEET_RESULTS,
        )


class MarkingSessionFlow(Flow[SessionStart]):
    def __init__(self, grading: GradingStarter) -> None:
        self.open_session = OpenSession()
        self.process_session = ProcessSession(grading)

    def get_steps(self) -> StepList[SessionStart]:
        return StepList.start_step(self.open_session).other_steps(self.process_session)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            SHEETS_WAITING, SHEET_RESULTS, SHEETS_GRADING, GRADED_COUNT, FAILED_COUNT, ADMISSION
        )

    @rpc(timeout=timedelta(seconds=10), lock_attributes=[ADMISSION.lock()])
    def accept_sheets(self, context: Context, input: SheetBatch) -> RPCResult[BatchReceipt]:
        room = MAX_WAITING_SHEETS - SHEETS_WAITING.size(context)
        accepted: list[str] = []
        later: list[str] = []
        for sheet in input.sheets:
            if room > 0:
                SHEETS_WAITING.publish(context, sheet)
                accepted.append(sheet.sheet_id)
                room -= 1
            else:
                later.append(sheet.sheet_id)
        return RPCResult(BatchReceipt(accepted, later))

    @rpc(timeout=timedelta(seconds=10))
    def report_sheet_result(self, context: Context, input: SheetResult) -> None:
        SHEET_RESULTS.publish(context, input)

    @rpc(timeout=timedelta(seconds=10), load_attribute_maps=[SHEETS_GRADING])
    def get_session_counts(self, context: Context) -> RPCResult[SessionCounts]:
        return RPCResult(
            SessionCounts(
                graded=GRADED_COUNT.get(context),
                failed=FAILED_COUNT.get(context),
                grading=SHEETS_GRADING.get_map_size(context),
                waiting=SHEETS_WAITING.size(context),
            )
        )
