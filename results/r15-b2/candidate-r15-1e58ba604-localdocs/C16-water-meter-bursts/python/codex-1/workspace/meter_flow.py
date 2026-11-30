"""Durable FIFO processing for an active water meter."""

from dataclasses import asdict, dataclass
from datetime import timedelta
from hashlib import sha256
from math import isfinite

import httpx
from dex import (
    AsyncContext,
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RPCResult,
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

    def validate(self) -> None:
        if not isinstance(self.meter_id, str) or not self.meter_id:
            raise ValueError("meter_id must be a nonempty string")
        if type(self.sequence) is not int:
            raise ValueError("sequence must be an integer")
        if type(self.volume_liters) not in (int, float) or not isfinite(self.volume_liters):
            raise ValueError("volume_liters must be a finite number")


def meter_flow_id(meter_id: str) -> str:
    return f"water-meter-{sha256(meter_id.encode('utf-8')).hexdigest()}"


FIRST_SEQUENCE = Attribute("first-sequence", int)
COMPLETED = Attribute("completed-readings", int)
READINGS = Channel("readings", Reading)
SERVICE_STEP_OPTIONS = StepOptions(
    execute_durability=StepDurability.SYNC,
    execute_method_timeout=timedelta(seconds=15),
)


# dex:group group-id:process group-label:"Process reading"
# dex:explanation text:"Add the reading to the household consumption record."
class RecordConsumption(Step[Reading]):
    def __init__(self, services: httpx.AsyncClient) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        # Keep accepted work on this Step even if an outage exceeds Dex's retry window.
        return SERVICE_STEP_OPTIONS.on_execute_failure_proceed_to(RetryConsumption)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Reading
    ) -> StepDecision:
        payload = asdict(input)
        payload["reference"] = f"{input.meter_id}:{input.sequence}"
        response = await self.services.post("/consumption/readings", json=payload)
        response.raise_for_status()
        return go_to(CheckForLeak, input)


# dex:group group-id:process group-label:"Process reading"
# dex:explanation text:"Check for a leak and advance the count once the check succeeds."
class CheckForLeak(Step[Reading]):
    def __init__(self, services: httpx.AsyncClient) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return SERVICE_STEP_OPTIONS.on_execute_failure_proceed_to(RetryLeakCheck)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Reading
    ) -> StepDecision:
        response = await self.services.post("/leak-detection/checks", json=asdict(input))
        response.raise_for_status()

        completed = COMPLETED.get(context) + 1
        COMPLETED.set(context, completed)
        return force_complete_if_channels_empty(
            completed, StepMovement.of(TakeNextReading, None), READINGS
        )


# dex:group group-id:queue group-label:"Reading queue"
# dex:explanation text:"Take the next reading from the meter's FIFO."
class TakeNextReading(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(READINGS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(RecordConsumption, READINGS.results(context)[0])


# dex:group group-id:process group-label:"Process reading"
# dex:explanation text:"Pause before retrying consumption after Dex's retry window expires."
class RetryConsumption(Step[Reading]):
    def wait_for(self, context: Context, input: Reading) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=30)))

    def execute(self, context: Context, input: Reading) -> StepDecision:
        return go_to(RecordConsumption, input)


# dex:group group-id:process group-label:"Process reading"
# dex:explanation text:"Pause before retrying the leak check after Dex's retry window expires."
class RetryLeakCheck(Step[Reading]):
    def wait_for(self, context: Context, input: Reading) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=30)))

    def execute(self, context: Context, input: Reading) -> StepDecision:
        return go_to(CheckForLeak, input)


class MeterReadingsFlow(Flow[Reading]):
    def __init__(self, services: httpx.AsyncClient) -> None:
        self.record_consumption = RecordConsumption(services)
        self.check_for_leak = CheckForLeak(services)
        self.take_next_reading = TakeNextReading()
        self.retry_consumption = RetryConsumption()
        self.retry_leak_check = RetryLeakCheck()

    def get_steps(self) -> StepList[Reading]:
        return StepList.start_step(self.record_consumption).other_steps(
            self.check_for_leak, self.take_next_reading, self.retry_consumption, self.retry_leak_check
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(FIRST_SEQUENCE, COMPLETED, READINGS)

    @rpc(is_transactional=True)
    def enqueue_reading(self, context: Context, input: Reading) -> RPCResult[str]:
        input.validate()
        if meter_flow_id(input.meter_id) != context.flow_id:
            raise ValueError("reading belongs to a different meter")
        if input.sequence != FIRST_SEQUENCE.get(context):
            READINGS.publish(context, input)
        return RPCResult(context.run_id)
