"""One Flow run per meter *burst*.

A run starts when a reading arrives for a quiet meter, handles every reading in
arrival order (add to consumption, then leak check), and completes once its
Channel is empty. A quiet meter therefore has no run, Timer, or Worker task.
"""
import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema,
    RetryPolicy, RPCInvokeOptions, RPCResult, Step, StepDecision, StepList, StepMovement,
    StepOptions, Wait, force_complete_if_channels_empty, go_to, rpc,
)

from .services import ConsumptionService, LeakDetectionService

SERVICE_CALL_TIMEOUT = timedelta(seconds=20)
SERVICE_RETRY = RetryPolicy(maximum_attempts=5, total_duration=timedelta(minutes=5))


@dataclass(frozen=True)
class Reading:
    meter_id: str
    sequence: int
    volume_liters: float


@dataclass(frozen=True)
class MeterBurstResult:
    received: int
    handled: int
    failed: int


READINGS = Channel("readings", Reading)
# Written only by accept_reading (and the start): readings accepted in this run.
RECEIVED = Attribute("received", int)
ACCEPTED_SEQUENCES = AttributeMap("accepted-sequences", bool)  # duplicate guard, keyed by sequence
# Written only by the processing Steps.
HANDLED = Attribute("handled", int)
FAILED = Attribute("failed", int)
FAILED_SEQUENCES = Attribute("failed-sequences", list[int])


def reading_reference(reading: Reading) -> str:
    return f"{reading.meter_id}:{reading.sequence}"


# dex:group group-id:handle group-label:"Handle reading"
# dex:explanation text:"Wait for the meter's next reading, in arrival order."
class AwaitReading(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(READINGS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(AddConsumption, READINGS.results(context)[0])


# dex:group group-id:handle group-label:"Handle reading"
# dex:explanation text:"Add the reading to the household consumption record."
class AddConsumption(Step[Reading]):
    def __init__(self, consumption: ConsumptionService) -> None:
        self.consumption = consumption

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=SERVICE_CALL_TIMEOUT + timedelta(seconds=10),
            execute_retry=SERVICE_RETRY,
        ).on_execute_failure_proceed_to(ParkFailedReading)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Reading
    ) -> StepDecision:
        await asyncio.wait_for(
            self.consumption.add_reading(reading_reference(input), input.volume_liters),
            SERVICE_CALL_TIMEOUT.total_seconds(),
        )
        return go_to(CheckLeak, input)


# dex:group group-id:handle group-label:"Handle reading"
# dex:explanation text:"Check the reading for a leak, count it as done, and finish the run when nothing is queued."
class CheckLeak(Step[Reading]):
    def __init__(self, leaks: LeakDetectionService) -> None:
        self.leaks = leaks

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=SERVICE_CALL_TIMEOUT + timedelta(seconds=10),
            execute_retry=SERVICE_RETRY,
        ).on_execute_failure_proceed_to(ParkFailedReading)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Reading
    ) -> StepDecision:
        await asyncio.wait_for(
            self.leaks.check_for_leak(input.meter_id, input.sequence, input.volume_liters),
            SERVICE_CALL_TIMEOUT.total_seconds(),
        )
        handled = HANDLED.get(context) + 1
        HANDLED.set(context, handled)
        # Completes only if no reading is queued at commit time; otherwise loop.
        return force_complete_if_channels_empty(
            MeterBurstResult(RECEIVED.get(context), handled, FAILED.get(context)),
            StepMovement.of(AwaitReading, None),
            READINGS,
        )


# dex:group group-id:handle group-label:"Handle reading"
# dex:explanation text:"Record a reading whose service calls kept failing and continue with the next one."
class ParkFailedReading(Step[Reading]):
    def execute(self, context: Context, input: Reading) -> StepDecision:
        failed = FAILED.get(context) + 1
        FAILED.set(context, failed)
        FAILED_SEQUENCES.set(context, [*(FAILED_SEQUENCES.get(context) or []), input.sequence])
        return force_complete_if_channels_empty(
            MeterBurstResult(RECEIVED.get(context), HANDLED.get(context), failed),
            StepMovement.of(AwaitReading, None),
            READINGS,
        )


class MeterReadingFlow(Flow[Reading]):
    def __init__(self, consumption: ConsumptionService, leaks: LeakDetectionService) -> None:
        self.add_consumption = AddConsumption(consumption)
        self.check_leak = CheckLeak(leaks)
        self.await_reading = AwaitReading()
        self.park_failed_reading = ParkFailedReading()

    def get_steps(self) -> StepList[Reading]:
        return StepList.start_step(self.add_consumption).other_steps(
            self.check_leak, self.await_reading, self.park_failed_reading
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            READINGS, RECEIVED, ACCEPTED_SEQUENCES, HANDLED, FAILED, FAILED_SEQUENCES
        )

    @rpc(lock_attributes=(RECEIVED.lock(),))
    def accept_reading(self, context: Context, reading: Reading) -> RPCResult[bool]:
        """Queue a reading; returns False for a repeated delivery of one already accepted."""
        key = str(reading.sequence)
        if ACCEPTED_SEQUENCES.get(context, key):
            return RPCResult(False)
        ACCEPTED_SEQUENCES.set(context, key, True)
        RECEIVED.set(context, RECEIVED.get(context) + 1)
        READINGS.publish(context, reading)
        return RPCResult(True)

    # dex:field attribute-key:received value-type:int64 editable:false description:"Readings accepted in this burst"
    # dex:field attribute-key:handled value-type:int64 editable:false description:"Readings added and leak-checked"
    @rpc(name="GetDexSummary")
    def get_dex_summary(self, context: Context) -> RPCResult[dict[str, int]]:
        return RPCResult({"received": RECEIVED.get(context), "handled": HANDLED.get(context)})

    # dex:field attribute-key:received value-type:int64 editable:false description:"Readings accepted in this burst"
    # dex:field attribute-key:handled value-type:int64 editable:false description:"Readings added and leak-checked"
    # dex:field attribute-key:failed value-type:int64 editable:false description:"Readings parked after repeated service failures"
    @rpc(name="GetDexDisplay")
    def get_dex_display(self, context: Context) -> RPCResult[dict[str, int]]:
        return RPCResult(
            {
                "received": RECEIVED.get(context),
                "handled": HANDLED.get(context),
                "failed": FAILED.get(context),
            }
        )

    @rpc
    def get_burst_progress(self, context: Context) -> RPCResult[MeterBurstResult]:
        return RPCResult(
            MeterBurstResult(RECEIVED.get(context), HANDLED.get(context), FAILED.get(context))
        )
