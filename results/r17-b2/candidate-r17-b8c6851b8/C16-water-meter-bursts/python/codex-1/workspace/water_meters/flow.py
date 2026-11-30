from dataclasses import asdict, dataclass
from datetime import timedelta

from aiohttp import ClientSession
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


READINGS = Channel("readings", Reading)
METER_ID = Attribute("meter-id", str)
ADMITTED = AttributeMap("admitted-sequences", bool, writes_require_lock=METER_ID)
COMPLETED = Attribute("completed-readings", int)


# dex:group group-id:consumption group-label:"Record consumption"
# dex:explanation text:"Add the reading to the household's consumption record."
class AddConsumption(Step[Reading]):
    def __init__(self, services: ClientSession) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=15),
        ).on_execute_failure_proceed_to(RetryConsumption)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Reading
    ) -> StepDecision:
        payload = asdict(input)
        payload["reference"] = input.reference
        async with self.services.post("/consumption/readings", json=payload) as response:
            response.raise_for_status()
            await response.json()
        return go_to(CheckForLeaks, input)


# dex:group group-id:leaks group-label:"Check for leaks"
# dex:explanation text:"Check the reading for leaks and commit the completion count."
class CheckForLeaks(Step[Reading]):
    def __init__(self, services: ClientSession) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=15),
        ).on_execute_failure_proceed_to(RetryLeakCheck)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Reading
    ) -> StepDecision:
        async with self.services.post("/leak-detection/checks", json=asdict(input)) as response:
            response.raise_for_status()
            await response.json()

        completed = COMPLETED.get(context) + 1
        COMPLETED.set(context, completed)
        return force_complete_if_channels_empty(
            completed, StepMovement.of(TakeReading, None), READINGS
        )


# dex:group group-id:queue group-label:"Take next reading"
# dex:explanation text:"Take the oldest queued reading and pass it to the consumption Step."
class TakeReading(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(READINGS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(AddConsumption, READINGS.results(context)[0])


# dex:group group-id:consumption group-label:"Record consumption"
# dex:explanation text:"Pause before restarting an exhausted consumption retry cycle."
class RetryConsumption(Step[Reading]):
    def wait_for(self, context: Context, input: Reading) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: Reading) -> StepDecision:
        return go_to(AddConsumption, input)


# dex:group group-id:leaks group-label:"Check for leaks"
# dex:explanation text:"Pause before restarting an exhausted leak check retry cycle."
class RetryLeakCheck(Step[Reading]):
    def wait_for(self, context: Context, input: Reading) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(minutes=1)))

    def execute(self, context: Context, input: Reading) -> StepDecision:
        return go_to(CheckForLeaks, input)


class MeterReadings(Flow[Reading]):
    def __init__(self, services: ClientSession) -> None:
        self.add_consumption = AddConsumption(services)
        self.check_for_leaks = CheckForLeaks(services)
        self.take_reading = TakeReading()
        self.retry_consumption = RetryConsumption()
        self.retry_leak_check = RetryLeakCheck()

    def get_steps(self) -> StepList[Reading]:
        return StepList.start_step(self.add_consumption).other_steps(
            self.check_for_leaks,
            self.take_reading,
            self.retry_consumption,
            self.retry_leak_check,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(READINGS, METER_ID, ADMITTED, COMPLETED)

    @rpc(lock_attributes=(METER_ID.lock(),))
    def enqueue_reading(self, context: Context, input: Reading) -> RPCResult[bool]:
        if input.meter_id != METER_ID.get(context):
            raise ValueError("reading belongs to a different meter")
        sequence = str(input.sequence)
        if not ADMITTED.get(context, sequence):
            READINGS.publish(context, input)
            ADMITTED.set(context, sequence, True)
        return RPCResult(True)
