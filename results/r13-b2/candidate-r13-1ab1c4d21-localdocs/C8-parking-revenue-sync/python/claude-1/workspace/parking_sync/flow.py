"""Parking-meter -> treasury-ledger sync agreement, as one Dex Flow.

Flow ID == agreement ID. Layout (all Steps live in this file):

  StartAgreement -> Scheduler(1) -> Scheduler(2) ... (rhythm loop, never blocked by exports)
                 \-> Finalizer      (counts resolved exports, completes the agreement)
  Scheduler(n) forks ExportStep(n) in parallel; ExportStep failure route ->
  FailedExport(n) which waits for an operator retry/skip decision for that export.
"""
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Attribute, AttributeMap, Channel, ChannelMap, Context, Flow, PersistenceSchema,
    RetryPolicy, RPCInvokeOptions, RPCResult, Step, StepDecision, StepList,
    StepMovement, StepOptions, Timer, Wait, dead_end, go_to, go_to_many,
    graceful_complete, rpc,
)

EXPORT_INTERVAL = timedelta(hours=6)
BOOKING_ATTEMPTS = 3
HTTP_TIMEOUT_SECONDS = 2 * 3600 - 60  # a ledger call answers within 2 hours

# Export record statuses
BOOKED = "BOOKED"
SKIPPED = "SKIPPED"
FAILED = "FAILED"          # waiting for an operator decision
RETRYING = "RETRYING"      # operator asked to retry, export running again
SKIPPING = "SKIPPING"      # operator asked to skip, being recorded
CMD_NOW = "now"
CMD_SKIP = "skip"


@dataclass(frozen=True)
class AgreementInput:
    total_exports: int


@dataclass(frozen=True)
class ExportRecord:
    status: str
    detail: str = ""
    booking_id: str = ""
    amount_cents: int = 0
    skipped_by: str = ""   # "operator-next" / "operator-failed" when SKIPPED


@dataclass(frozen=True)
class SchedulerInput:
    export_number: int
    total_exports: int


@dataclass(frozen=True)
class ExportInput:
    export_number: int


@dataclass(frozen=True)
class FinalizerInput:
    resolved: int
    total_exports: int


@dataclass(frozen=True)
class FailedExportView:
    export_number: int
    reason: str


@dataclass(frozen=True)
class AgreementStatus:
    total_exports: int
    next_export_to_schedule: int   # > total_exports once all are scheduled
    exports_done: int              # booked + skipped
    booked: int
    skipped: int
    failed_awaiting_decision: tuple[FailedExportView, ...]


@dataclass(frozen=True)
class FailedDecision:
    export_number: int
    action: str  # "retry" | "skip"


COMMANDS = Channel("export-commands", str)            # operator: now / skip next export
OUTCOMES = Channel("export-outcomes", int)            # one message per resolved export
DECISIONS = ChannelMap("failed-export-decisions", str)  # per export number: retry / skip
EXPORTS = AttributeMap("exports", ExportRecord)       # per export number
TOTAL = Attribute("total-exports", int)
NEXT_TO_SCHEDULE = Attribute("next-export-to-schedule", int)


def _http(method: str, url: str, body: dict | None = None):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(
        url, data=data, method=method, headers={"Content-Type": "application/json"}
    )
    try:
        with urllib.request.urlopen(req, timeout=HTTP_TIMEOUT_SECONDS) as resp:
            return json.loads(resp.read())
    except urllib.error.HTTPError as err:
        try:
            msg = json.loads(err.read()).get("error", "")
        except Exception:
            msg = ""
        raise RuntimeError(f"HTTP {err.code}: {msg}") from err


def _base() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


# dex:group group-id:start group-label:"Start"
# dex:explanation text:"Fork the scheduling loop and the completion counter."
class StartAgreement(Step[AgreementInput]):
    def execute(self, context: Context, input: AgreementInput) -> StepDecision:
        TOTAL.set(context, input.total_exports)
        NEXT_TO_SCHEDULE.set(context, 1)
        return go_to_many(
            StepMovement.of(Scheduler, SchedulerInput(1, input.total_exports)),
            StepMovement.of(Finalizer, FinalizerInput(0, input.total_exports)),
        )


# dex:group group-id:schedule group-label:"Schedule"
# dex:explanation text:"Wait 6 hours or an operator command, then start or skip the next export."
class Scheduler(Step[SchedulerInput]):
    def wait_for(self, context: Context, input: SchedulerInput) -> Wait:
        return Wait.any_of(Timer.by_duration(EXPORT_INTERVAL), COMMANDS.for_one())

    def execute(self, context: Context, input: SchedulerInput) -> StepDecision:
        n, total = input.export_number, input.total_exports
        NEXT_TO_SCHEDULE.set(context, n + 1)
        # A fresh 6h wait for the next Scheduler restarts the rhythm after "now"/"skip".
        command = CMD_NOW if context.has_timer_fired() else COMMANDS.results(context)[0]
        if command == CMD_SKIP:
            EXPORTS.set(context, str(n), ExportRecord(SKIPPED, "skipped by operator", skipped_by="operator-next"))
            OUTCOMES.publish(context, n)
            return go_to(Scheduler, SchedulerInput(n + 1, total)) if n < total else dead_end()
        if n < total:
            return go_to_many(
                StepMovement.of(Scheduler, SchedulerInput(n + 1, total)),
                StepMovement.of(ExportStep, ExportInput(n)),
            )
        return go_to(ExportStep, ExportInput(n))


# dex:group group-id:export group-label:"Export"
# dex:explanation text:"Read the takings and book them in the ledger under a stable reference."
class ExportStep(Step[ExportInput]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(hours=2),
            heartbeat_timeout=timedelta(hours=2),
            execute_retry=RetryPolicy(
                maximum_attempts=BOOKING_ATTEMPTS, total_duration=timedelta(hours=12)
            ),
        ).on_execute_failure_proceed_to(FailedExport)

    def execute(self, context: Context, input: ExportInput) -> StepDecision:
        n = input.export_number
        agreement = context.flow_id
        q = urllib.parse.urlencode({"agreement_id": agreement, "export_number": n})
        takings = _http("GET", f"{_base()}/meters/takings?{q}")
        amount = int(takings["amount_cents"])
        booking = _http("POST", f"{_base()}/ledger/bookings", {
            # Stable across retries, operator retries and Worker repeats.
            "reference": f"{agreement}:export:{n}",
            "agreement_id": agreement,
            "export_number": n,
            "amount_cents": amount,
        })
        EXPORTS.set(context, str(n), ExportRecord(BOOKED, "", booking["booking_id"], amount))
        OUTCOMES.publish(context, n)
        return dead_end()


# dex:group group-id:recovery group-label:"Failed export"
# dex:explanation text:"Show the failure to the operator and wait for a retry or skip decision."
class FailedExport(Step[ExportInput]):
    def wait_for(self, context: Context, input: ExportInput) -> Wait:
        err = context.recovery_error
        reason = err.detail if err is not None else "unknown failure"
        EXPORTS.set(context, str(input.export_number), ExportRecord(FAILED, reason))
        return Wait.until(DECISIONS.for_one(str(input.export_number)))

    def execute(self, context: Context, input: ExportInput) -> StepDecision:
        n = input.export_number
        decision = DECISIONS.results(context, str(n))[0]
        if decision == "retry":
            return go_to(ExportStep, input)
        EXPORTS.set(context, str(n), ExportRecord(SKIPPED, "skipped by operator after failure", skipped_by="operator-failed"))
        OUTCOMES.publish(context, n)
        return dead_end()


# dex:group group-id:finish group-label:"Finish"
# dex:explanation text:"Count resolved exports and complete the agreement after the last one."
class Finalizer(Step[FinalizerInput]):
    def wait_for(self, context: Context, input: FinalizerInput) -> Wait:
        return Wait.until(OUTCOMES.at_least(1))

    def execute(self, context: Context, input: FinalizerInput) -> StepDecision:
        resolved = input.resolved + len(OUTCOMES.results(context))
        if resolved >= input.total_exports:
            return graceful_complete(resolved)
        return go_to(Finalizer, FinalizerInput(resolved, input.total_exports))


class ParkingSyncAgreementFlow(Flow[AgreementInput]):
    def __init__(self) -> None:
        self.start = StartAgreement()
        self.scheduler = Scheduler()
        self.export = ExportStep()
        self.failed = FailedExport()
        self.finalizer = Finalizer()

    def get_steps(self) -> StepList[AgreementInput]:
        return StepList.start_step(self.start).other_steps(
            self.scheduler, self.export, self.failed, self.finalizer
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(COMMANDS, OUTCOMES, DECISIONS, EXPORTS, TOTAL, NEXT_TO_SCHEDULE)

    @rpc(timeout=timedelta(seconds=30))
    def export_now(self, context: Context) -> RPCResult[bool]:
        """Make the next export happen right now."""
        return self._command(context, CMD_NOW)

    @rpc(timeout=timedelta(seconds=30))
    def skip_next_export(self, context: Context) -> RPCResult[bool]:
        """Skip the next export (counts as that export)."""
        return self._command(context, CMD_SKIP)

    def _command(self, context: Context, command: str) -> RPCResult[bool]:
        if NEXT_TO_SCHEDULE.get(context) > TOTAL.get(context):
            return RPCResult(False)  # every export is already scheduled
        COMMANDS.publish(context, command)
        return RPCResult(True)

    # Invoke with RPCInvokeOptions(lock + load of the export's instance); see decide_options().
    @rpc(timeout=timedelta(seconds=30), name="decide_failed_export")
    def decide_failed_export(self, context: Context, input: FailedDecision) -> RPCResult[str]:
        key = str(input.export_number)
        if input.action not in ("retry", "skip"):
            return RPCResult("rejected: action must be retry or skip")
        rec = EXPORTS.get(context, key)
        if rec is None or rec.status != FAILED:
            return RPCResult("rejected: export is not waiting for a decision")
        EXPORTS.set(context, key, ExportRecord(
            RETRYING if input.action == "retry" else SKIPPING, rec.detail))
        DECISIONS.publish(context, key, input.action)
        return RPCResult("accepted")

    @rpc(timeout=timedelta(seconds=30), load_attribute_maps=(EXPORTS,))
    def get_status(self, context: Context) -> RPCResult[AgreementStatus]:
        booked = skipped = 0
        failed: list[FailedExportView] = []
        for key in EXPORTS.get_all_instance_keys(context):
            rec = EXPORTS.get(context, key)
            if rec is None:
                continue
            if rec.status == BOOKED:
                booked += 1
            elif rec.status == SKIPPED:
                skipped += 1
            elif rec.status == FAILED:
                failed.append(FailedExportView(int(key), rec.detail))
        failed.sort(key=lambda f: f.export_number)
        return RPCResult(AgreementStatus(
            TOTAL.get(context), NEXT_TO_SCHEDULE.get(context),
            booked + skipped, booked, skipped, tuple(failed)))


def decide_options(export_number: int) -> RPCInvokeOptions:
    key = str(export_number)
    return RPCInvokeOptions(
        lock_attribute_map_instances=(EXPORTS.lock(key),),
        load_attribute_map_instances=(EXPORTS.load(key),),
    )
