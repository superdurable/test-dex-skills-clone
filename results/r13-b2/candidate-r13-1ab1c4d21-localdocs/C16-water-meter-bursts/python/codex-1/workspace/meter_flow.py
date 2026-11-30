from dataclasses import dataclass
from datetime import timedelta

from aiohttp import ClientSession
from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RPCResult,
    RetryPolicy,
    Step,
    StepDecision,
    StepDurability,
    StepList,
    StepMovement,
    StepOptions,
    Timer,
    Wait,
    force_complete_if_channels_empty,
    go_to,
    rpc,
)


@dataclass(frozen=True)
class Reading:
    meter_id: str
    sequence: int
    volume_liters: float

    @property
    def reference(self) -> str:
        return f"{self.meter_id}:{self.sequence}"

    def service_payload(self) -> dict[str, str | int | float]:
        return {
            "meter_id": self.meter_id,
            "sequence": self.sequence,
            "volume_liters": self.volume_liters,
        }


READINGS = Channel("readings", Reading)
FIRST_SEQUENCE = Attribute("first-sequence", int)
COMPLETED_READINGS = Attribute("completed-readings", int)
SERVICE_CALL = StepOptions(
    execute_method_timeout=timedelta(seconds=10),
    execute_retry=RetryPolicy(maximum_attempts=5),
    execute_durability=StepDurability.SYNC,
)
SERVICE_RETRY_DELAY = timedelta(seconds=30)


# dex:group group-id:reading group-label:"Process readings"
# dex:explanation text:"Take the next reading from the meter's FIFO queue."
class TakeReading(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(READINGS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(RecordConsumption, READINGS.results(context)[0])


# dex:group group-id:reading group-label:"Process readings"
# dex:explanation text:"Record consumption under the reading's stable reference."
class RecordConsumption(Step[Reading]):
    def __init__(self, services: ClientSession):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return SERVICE_CALL.on_execute_failure_proceed_to(RetryConsumption)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Reading
    ) -> StepDecision:
        payload = {**input.service_payload(), "reference": input.reference}
        async with self.services.post("consumption/readings", json=payload) as response:
            response.raise_for_status()
            await response.read()
        return go_to(CheckForLeaks, input)


# dex:group group-id:reading group-label:"Process readings"
# dex:explanation text:"Check for leaks, count the reading, and close only when the queue has drained."
class CheckForLeaks(Step[Reading]):
    def __init__(self, services: ClientSession):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return SERVICE_CALL.on_execute_failure_proceed_to(RetryLeakCheck)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Reading
    ) -> StepDecision:
        async with self.services.post(
            "leak-detection/checks", json=input.service_payload()
        ) as response:
            response.raise_for_status()
            await response.read()
        completed = COMPLETED_READINGS.get(context) + 1
        COMPLETED_READINGS.set(context, completed)
        return force_complete_if_channels_empty(
            completed, StepMovement.of(TakeReading, None), READINGS
        )


# dex:group group-id:reading group-label:"Process readings"
# dex:explanation text:"Wait before retrying the consumption call after an outage."
class RetryConsumption(Step[Reading]):
    def wait_for(self, context: Context, input: Reading) -> Wait:
        return Wait.until(Timer.by_duration(SERVICE_RETRY_DELAY))

    def execute(self, context: Context, input: Reading) -> StepDecision:
        return go_to(RecordConsumption, input)


# dex:group group-id:reading group-label:"Process readings"
# dex:explanation text:"Wait before retrying the leak check after an outage."
class RetryLeakCheck(Step[Reading]):
    def wait_for(self, context: Context, input: Reading) -> Wait:
        return Wait.until(Timer.by_duration(SERVICE_RETRY_DELAY))

    def execute(self, context: Context, input: Reading) -> StepDecision:
        return go_to(CheckForLeaks, input)


class MeterReadings(Flow[Reading]):
    def __init__(self, services: ClientSession):
        self.take_reading = TakeReading()
        self.record_consumption = RecordConsumption(services)
        self.check_for_leaks = CheckForLeaks(services)
        self.retry_consumption = RetryConsumption()
        self.retry_leak_check = RetryLeakCheck()

    def get_steps(self) -> StepList[Reading]:
        return StepList.start_step(self.record_consumption).other_steps(
            self.check_for_leaks, self.take_reading, self.retry_consumption, self.retry_leak_check
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(READINGS, FIRST_SEQUENCE, COMPLETED_READINGS)

    @rpc(is_transactional=True, timeout=timedelta(seconds=5))
    def submit_reading(self, context: Context, input: Reading) -> RPCResult[str]:
        if input.sequence != FIRST_SEQUENCE.get(context):
            READINGS.publish(context, input)
        return RPCResult(context.run_id)
