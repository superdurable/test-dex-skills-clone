"""One Flow run handles one burst of readings of one meter, then closes.

Flow ID = meter ID. Readings arrive through the `submit_reading` RPC into a
FIFO Channel; a single consumer Step handles them one at a time, so a meter's
readings are processed in arrival order. When the Channel is empty at the end
of a reading, the Flow completes atomically (force_complete_if_channels_empty),
so a quiet meter has no open run. The next reading starts a new run.
"""

from dataclasses import dataclass
from datetime import timedelta

from dex import (
    Action,
    AsyncContext,
    AttributeMatch,
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Wait,
    force_complete_if_channels_empty,
    go_to,
    rpc,
    when_attribute_matches,
)

from .services import MeterServices

SEEN_WINDOW = 1000  # remember this many handled sequence numbers per run


@dataclass(frozen=True)
class Reading:
    meter_id: str
    sequence: int
    volume_liters: float


@dataclass(frozen=True)
class BurstResult:
    done: int
    skipped: int


@dataclass(frozen=True)
class MeterProgress:
    done: int
    skipped: int
    pending: int
    status: str


READINGS = Channel("readings", Reading)
RETRY = Channel("operator-retry", type(None))
SKIP = Channel("operator-skip", type(None))
DONE = Attribute("readings-done", int)
SKIPPED = Attribute("readings-skipped", int)
STATUS = Attribute("status", str)  # "processing" or "blocked"
SEEN = Attribute("handled-sequences", list[int])

BLOCKED_ACTION_CONDITION = when_attribute_matches(STATUS, AttributeMatch.equal_to("blocked"))


# dex:group group-id:process group-label:"Process readings"
# dex:explanation text:"Add one reading to the consumption record, then check it for leaks."
class ProcessReading(Step[Reading]):
    def __init__(self, services: MeterServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30),
            execute_retry=RetryPolicy(
                initial_interval=timedelta(seconds=1),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(seconds=30),
                maximum_attempts=5,
            ),
        ).on_execute_failure_proceed_to(AwaitOperator)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Reading
    ) -> StepDecision:
        STATUS.set(context, "processing")
        seen = SEEN.get(context) or []
        if input.sequence not in seen:
            # Both calls are idempotent per (meter, sequence), so a retry is safe.
            await self.services.add_consumption(
                f"{input.meter_id}:{input.sequence}", input.meter_id, input.volume_liters
            )
            await self.services.check_leak(input.meter_id, input.volume_liters)
            DONE.set(context, DONE.get(context) + 1)
            SEEN.set(context, (seen + [input.sequence])[-SEEN_WINDOW:])
        return force_complete_if_channels_empty(
            BurstResult(DONE.get(context), SKIPPED.get(context)),
            StepMovement.of(AwaitReading, None),
            READINGS,
        )


# dex:group group-id:process group-label:"Process readings"
# dex:explanation text:"Wait for the next queued reading of this meter."
class AwaitReading(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(READINGS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(ProcessReading, READINGS.results(context)[0])


# dex:group group-id:process group-label:"Process readings"
# dex:explanation text:"Hold the meter's queue until an operator retries or skips the failed reading."
class AwaitOperator(Step[Reading]):
    def wait_for(self, context: Context, input: Reading) -> Wait:
        STATUS.set(context, "blocked")
        return Wait.any_of(RETRY.for_one(), SKIP.for_one())

    def execute(self, context: Context, input: Reading) -> StepDecision:
        if RETRY.results(context):
            return go_to(ProcessReading, input)
        STATUS.set(context, "processing")
        SKIPPED.set(context, SKIPPED.get(context) + 1)
        return force_complete_if_channels_empty(
            BurstResult(DONE.get(context), SKIPPED.get(context)),
            StepMovement.of(AwaitReading, None),
            READINGS,
        )


class MeterReadingsFlow(Flow[Reading]):
    def __init__(self, services: MeterServices) -> None:
        self.process_reading = ProcessReading(services)
        self.await_reading = AwaitReading()
        self.await_operator = AwaitOperator()

    def get_steps(self) -> StepList[Reading]:
        return StepList.start_step(self.process_reading).other_steps(
            self.await_reading, self.await_operator
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(READINGS, RETRY, SKIP, DONE, SKIPPED, STATUS, SEEN)

    @rpc(timeout=timedelta(seconds=10))
    def submit_reading(self, context: Context, reading: Reading) -> RPCResult[None]:
        if reading.sequence < 0:
            raise ValueError("sequence must not be negative")
        READINGS.publish(context, reading)
        return RPCResult(None)

    @rpc(timeout=timedelta(seconds=10))
    def get_meter_progress(self, context: Context) -> RPCResult[MeterProgress]:
        return RPCResult(
            MeterProgress(
                DONE.get(context),
                SKIPPED.get(context),
                READINGS.size(context),
                STATUS.get(context) or "processing",
            )
        )

    # dex:field attribute-key:readings-done value-type:int64 editable:false description:"Readings handled in this burst"
    # dex:field attribute-key:readings-skipped value-type:int64 editable:false description:"Readings skipped by an operator"
    # dex:field attribute-key:status value-type:string editable:false description:"processing or blocked" ui-slot:status
    @rpc(name="GetDexDisplay")
    def get_dex_display(self, context: Context) -> RPCResult[dict[str, object]]:
        return RPCResult(
            {
                "readings-done": DONE.get(context),
                "readings-skipped": SKIPPED.get(context),
                "status": STATUS.get(context) or "processing",
            }
        )

    # dex:field attribute-key:readings-done value-type:int64 editable:false description:"Readings handled in this burst"
    @rpc(name="GetDexSummary")
    def get_dex_summary(self, context: Context) -> RPCResult[dict[str, object]]:
        return RPCResult({"readings-done": DONE.get(context)})

    @rpc(
        timeout=timedelta(seconds=10),
        action=Action(
            "Retry blocked reading",
            required_permission="meter.operate",
            condition=BLOCKED_ACTION_CONDITION,
        ),
    )
    def retry_blocked_reading(self, context: Context) -> RPCResult[None]:
        RETRY.publish(context, None)
        return RPCResult(None)

    @rpc(
        timeout=timedelta(seconds=10),
        action=Action(
            "Skip blocked reading",
            required_permission="meter.operate",
            condition=BLOCKED_ACTION_CONDITION,
        ),
    )
    def skip_blocked_reading(self, context: Context) -> RPCResult[None]:
        SKIP.publish(context, None)
        return RPCResult(None)
