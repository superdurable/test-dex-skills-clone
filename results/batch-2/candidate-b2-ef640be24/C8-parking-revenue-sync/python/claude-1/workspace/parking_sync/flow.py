from dataclasses import dataclass, field, replace
from datetime import timedelta

from dex import (
    Action, Attribute, AttributeMatch, Channel, ChannelMap, Context, Flow,
    PersistenceSchema, RetryPolicy, RPCResult, Step, StepDecision, StepList,
    StepMovement, StepOptions, Timer, Wait, dead_end, force_fail, go_to,
    go_to_many, graceful_complete, rpc, when_attribute_matches,
)

from parking_sync.services import ParkingMeterService, TreasuryLedger

EXPORT_INTERVAL = timedelta(hours=6)
EXPORT_TIMEOUT = timedelta(hours=2)
EXPORT_ATTEMPTS = 3
OPERATE_PERMISSION = "parking-sync.operate"
RECOVER_PERMISSION = "parking-sync.recover"

BOOKED = "booked"
SKIPPED = "skipped"
DECISION_RETRY = "retry"
DECISION_SKIP = "skip"


@dataclass(frozen=True)
class SyncAgreement:
    total_exports: int


@dataclass(frozen=True)
class ExportSlot:
    export_number: int


@dataclass(frozen=True)
class ExportRequest:
    export_number: int


@dataclass(frozen=True)
class ExportResolution:
    export_number: int
    outcome: str  # BOOKED or SKIPPED


@dataclass(frozen=True)
class FailedExport:
    export_number: int
    reference: str
    reason: str
    decision: str = ""  # set once an operator decided, until the Flow acts on it


@dataclass(frozen=True)
class FailedExportChoice:
    export_number: int


@dataclass(frozen=True)
class SyncResult:
    booked: int
    skipped: int


TOTAL_EXPORTS = Attribute("total-exports", int)
NEXT_EXPORT = Attribute("next-export", int)
BOOKED_EXPORTS = Attribute("booked-exports", int)
SKIPPED_EXPORTS = Attribute("skipped-exports", int)
FAILED_EXPORTS = Attribute("failed-exports", list[FailedExport])
SCHEDULE_STATE = Attribute("schedule-state", str)  # "scheduled" until the last slot is taken
DECISION_STATE = Attribute("decision-state", str)  # "pending" while failed exports exist

EXPORT_NOW = Channel("export-now", type(None))
SKIP_NEXT = Channel("skip-next-export", type(None))
FAILED_DECISIONS = ChannelMap("failed-export-decisions", str)  # instance = export number

SCHEDULED = "scheduled"
EXHAUSTED = "exhausted"
PENDING = "pending"
NONE = "none"


def export_reference(flow_id: str, export_number: int) -> str:
    """The ledger reference of an export; identical for every attempt and retry."""
    return f"{flow_id}:export:{export_number}"


# dex:group group-id:start group-label:"Start"
# dex:explanation text:"Validate the agreement and set up its counters."
class StartAgreement(Step[SyncAgreement]):
    def execute(self, context: Context, input: SyncAgreement) -> StepDecision:
        if input.total_exports < 1:
            return force_fail("an agreement needs at least one export")
        TOTAL_EXPORTS.set(context, input.total_exports)
        NEXT_EXPORT.set(context, 1)
        BOOKED_EXPORTS.set(context, 0)
        SKIPPED_EXPORTS.set(context, 0)
        FAILED_EXPORTS.set(context, [])
        SCHEDULE_STATE.set(context, SCHEDULED)
        DECISION_STATE.set(context, NONE)
        return go_to(AwaitExportSlot, ExportSlot(1))


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Wait six hours, an export-now request, or a skip request, then start the export and the next wait together."
class AwaitExportSlot(Step[ExportSlot]):
    def wait_for(self, context: Context, input: ExportSlot) -> Wait:
        return Wait.any_of(
            Timer.by_duration(EXPORT_INTERVAL),
            EXPORT_NOW.for_one(),
            SKIP_NEXT.for_one(),
        )

    def execute(self, context: Context, input: ExportSlot) -> StepDecision:
        number = input.export_number
        skip = not context.has_timer_fired() and len(SKIP_NEXT.results(context)) > 0
        is_last = number == TOTAL_EXPORTS.get(context)
        NEXT_EXPORT.set(context, number + 1)
        # The next wait starts here, so its six hours count from this moment, and a
        # slow export in the other branch never moves it.
        if is_last:
            SCHEDULE_STATE.set(context, EXHAUSTED)
            if skip:
                return go_to(RecordResolution, ExportResolution(number, SKIPPED))
            return go_to(ExportTakings, ExportRequest(number))
        if skip:
            return go_to_many(
                StepMovement.of(RecordResolution, ExportResolution(number, SKIPPED)),
                StepMovement.of(AwaitExportSlot, ExportSlot(number + 1)),
            )
        return go_to_many(
            StepMovement.of(ExportTakings, ExportRequest(number)),
            StepMovement.of(AwaitExportSlot, ExportSlot(number + 1)),
        )


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Sum the takings since the previous export and book them in the treasury ledger under a fixed reference."
class ExportTakings(Step[ExportRequest]):
    def __init__(self, meters: ParkingMeterService, ledger: TreasuryLedger) -> None:
        self.meters = meters
        self.ledger = ledger

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=EXPORT_TIMEOUT,
            heartbeat_timeout=EXPORT_TIMEOUT,  # the calls are silent until they return
            execute_retry=RetryPolicy(
                maximum_attempts=EXPORT_ATTEMPTS,
                total_duration=EXPORT_TIMEOUT * EXPORT_ATTEMPTS + timedelta(hours=1),
            ),
        ).on_execute_failure_proceed_to(RecordExportFailure)

    def execute(self, context: Context, input: ExportRequest) -> StepDecision:
        number = input.export_number
        takings = self.meters.sum_takings_since_previous_export(context.flow_id, number)
        self.ledger.book(export_reference(context.flow_id, number), takings.amount_cents)
        return go_to(RecordResolution, ExportResolution(number, BOOKED))


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Record which export the ledger still rejected and why, so the operator can see it."
class RecordExportFailure(Step[ExportRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(FAILED_EXPORTS.lock(), DECISION_STATE.lock()))

    def execute(self, context: Context, input: ExportRequest) -> StepDecision:
        number = input.export_number
        failure = context.recovery_error
        reason = failure.detail if failure is not None else "unknown failure"
        others = [f for f in (FAILED_EXPORTS.get(context) or []) if f.export_number != number]
        failed = FailedExport(number, export_reference(context.flow_id, number), reason)
        FAILED_EXPORTS.set(context, [*others, failed])
        DECISION_STATE.set(context, PENDING)
        return go_to(AwaitFailedExportDecision, input)


# dex:group group-id:recovery group-label:"Operator recovery"
# dex:explanation text:"Wait for the operator to retry or skip this failed export, then act on that decision."
class AwaitFailedExportDecision(Step[ExportRequest]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(FAILED_EXPORTS.lock(), DECISION_STATE.lock()))

    def wait_for(self, context: Context, input: ExportRequest) -> Wait:
        return Wait.until(FAILED_DECISIONS.for_one(str(input.export_number)))

    def execute(self, context: Context, input: ExportRequest) -> StepDecision:
        number = input.export_number
        decision = FAILED_DECISIONS.results(context, str(number))[0]
        remaining = [f for f in (FAILED_EXPORTS.get(context) or []) if f.export_number != number]
        FAILED_EXPORTS.set(context, remaining)
        DECISION_STATE.set(context, PENDING if remaining else NONE)
        if decision == DECISION_RETRY:
            return go_to(ExportTakings, input)
        return go_to(RecordResolution, ExportResolution(number, SKIPPED))


# dex:group group-id:finish group-label:"Finish"
# dex:explanation text:"Count the booked or skipped export and complete the agreement once every export is resolved."
class RecordResolution(Step[ExportResolution]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(BOOKED_EXPORTS.lock(), SKIPPED_EXPORTS.lock()))

    def execute(self, context: Context, input: ExportResolution) -> StepDecision:
        booked = BOOKED_EXPORTS.get(context)
        skipped = SKIPPED_EXPORTS.get(context)
        if input.outcome == BOOKED:
            booked += 1
            BOOKED_EXPORTS.set(context, booked)
        else:
            skipped += 1
            SKIPPED_EXPORTS.set(context, skipped)
        # Every export ends in exactly one resolution, and a failed export has none
        # until the operator decides, so this is true only after the last decision.
        if booked + skipped == TOTAL_EXPORTS.get(context):
            return graceful_complete(SyncResult(booked, skipped))
        return dead_end()


class ParkingTreasurySyncFlow(Flow[SyncAgreement]):
    def __init__(self, meters: ParkingMeterService, ledger: TreasuryLedger) -> None:
        self.start_agreement = StartAgreement()
        self.await_export_slot = AwaitExportSlot()
        self.export_takings = ExportTakings(meters, ledger)
        self.record_export_failure = RecordExportFailure()
        self.await_failed_export_decision = AwaitFailedExportDecision()
        self.record_resolution = RecordResolution()

    def get_steps(self) -> StepList[SyncAgreement]:
        return StepList.start_step(self.start_agreement).other_steps(
            self.await_export_slot,
            self.export_takings,
            self.record_export_failure,
            self.await_failed_export_decision,
            self.record_resolution,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            TOTAL_EXPORTS, NEXT_EXPORT, BOOKED_EXPORTS, SKIPPED_EXPORTS, FAILED_EXPORTS,
            SCHEDULE_STATE, DECISION_STATE, EXPORT_NOW, SKIP_NEXT, FAILED_DECISIONS,
        )

    @rpc(
        load_channels=(EXPORT_NOW, SKIP_NEXT),
        action=Action(
            "Export now",
            required_permission=OPERATE_PERMISSION,
            condition=when_attribute_matches(SCHEDULE_STATE, AttributeMatch.equal_to("scheduled")),
        ),
    )
    def request_export_now(self, context: Context) -> RPCResult[bool]:
        """The next export happens right now. Returns False if it cannot be accepted."""
        if not self._can_request(context):
            return RPCResult(False)
        EXPORT_NOW.publish(context, None)
        return RPCResult(True)

    @rpc(
        load_channels=(EXPORT_NOW, SKIP_NEXT),
        action=Action(
            "Skip next export",
            required_permission=OPERATE_PERMISSION,
            condition=when_attribute_matches(SCHEDULE_STATE, AttributeMatch.equal_to("scheduled")),
        ),
    )
    def request_skip_next_export(self, context: Context) -> RPCResult[bool]:
        """The next export counts as done without booking. Returns False if it cannot be accepted."""
        if not self._can_request(context):
            return RPCResult(False)
        SKIP_NEXT.publish(context, None)
        return RPCResult(True)

    @staticmethod
    def _can_request(context: Context) -> bool:
        return (
            SCHEDULE_STATE.get(context) == SCHEDULED
            and not EXPORT_NOW.pending_messages(context)
            and not SKIP_NEXT.pending_messages(context)
        )

    # dex:input field-name:export_number value-type:int64 source:user required:true description:"Number of the failed export to retry"
    @rpc(
        lock_attributes=(FAILED_EXPORTS.lock(), DECISION_STATE.lock()),
        action=Action(
            "Retry failed export",
            required_permission=RECOVER_PERMISSION,
            condition=when_attribute_matches(DECISION_STATE, AttributeMatch.equal_to("pending")),
        ),
    )
    def retry_failed_export(self, context: Context, request: FailedExportChoice) -> RPCResult[bool]:
        return RPCResult(self._decide(context, request.export_number, DECISION_RETRY))

    # dex:input field-name:export_number value-type:int64 source:user required:true description:"Number of the failed export to skip"
    @rpc(
        lock_attributes=(FAILED_EXPORTS.lock(), DECISION_STATE.lock()),
        action=Action(
            "Skip failed export",
            required_permission=RECOVER_PERMISSION,
            condition=when_attribute_matches(DECISION_STATE, AttributeMatch.equal_to("pending")),
        ),
    )
    def skip_failed_export(self, context: Context, request: FailedExportChoice) -> RPCResult[bool]:
        return RPCResult(self._decide(context, request.export_number, DECISION_SKIP))

    @staticmethod
    def _decide(context: Context, number: int, decision: str) -> bool:
        """Record one decision for one failed export; False if none is waiting for it."""
        failed = FAILED_EXPORTS.get(context) or []
        entry = next((f for f in failed if f.export_number == number), None)
        if entry is None or entry.decision:
            return False
        FAILED_EXPORTS.set(
            context, [replace(f, decision=decision) if f is entry else f for f in failed]
        )
        FAILED_DECISIONS.publish(context, str(number), decision)
        return True

    # dex:field attribute-key:booked-exports value-type:int64 editable:false description:"Exports booked"
    # dex:field attribute-key:skipped-exports value-type:int64 editable:false description:"Exports skipped"
    # dex:field attribute-key:next-export value-type:int64 editable:false description:"Next export number"
    @rpc(name="GetDexSummary")
    def get_dex_summary(self, context: Context) -> RPCResult[dict[str, object]]:
        return RPCResult({
            "booked-exports": BOOKED_EXPORTS.get(context),
            "skipped-exports": SKIPPED_EXPORTS.get(context),
            "next-export": NEXT_EXPORT.get(context),
        })

    # dex:field attribute-key:schedule-state value-type:string editable:false description:"Schedule state" ui-slot:status
    # dex:field attribute-key:total-exports value-type:int64 editable:false description:"Agreed exports"
    # dex:field attribute-key:failed-exports value-type:array editable:false description:"Failed exports waiting for a decision"
    @rpc(name="GetDexDisplay")
    def get_dex_display(self, context: Context) -> RPCResult[dict[str, object]]:
        return RPCResult({
            "schedule-state": SCHEDULE_STATE.get(context),
            "total-exports": TOTAL_EXPORTS.get(context),
            "failed-exports": FAILED_EXPORTS.get(context),
        })
