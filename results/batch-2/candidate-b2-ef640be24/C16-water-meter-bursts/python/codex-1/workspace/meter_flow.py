"""A short-lived, sequential drain of one meter's received readings."""
from dataclasses import dataclass
from datetime import timedelta

from dex import (Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
                 Step, StepDecision, StepList, StepMovement, Wait,
                 force_complete_if_channels_empty, go_to, rpc)


@dataclass(frozen=True)
class Reading:
    meter_id: str
    sequence: int
    volume: float


# The stubs stand in for the two service calls. A real consumption service
# must honor (meter_id, sequence) as its idempotency reference.
def add_consumption(reading: Reading) -> bool:
    return True


def check_for_leaks(reading: Reading) -> bool:
    return False


READINGS = Channel("readings", Reading)
DONE = Attribute("done", int)


# dex:group group-id:readings group-label:"Readings"
# dex:explanation text:"Take the next reading in arrival order."
class TakeReading(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(READINGS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(AddConsumption, READINGS.results(context)[0])


# dex:group group-id:readings group-label:"Readings"
# dex:explanation text:"Add the reading to consumption with its stable reference."
class AddConsumption(Step[Reading]):
    def execute(self, context: Context, input: Reading) -> StepDecision:
        if not add_consumption(input):
            raise RuntimeError("consumption service did not accept the reading")
        return go_to(CheckLeak, input)


# dex:group group-id:readings group-label:"Readings"
# dex:explanation text:"Check for leaks and count the completed reading."
class CheckLeak(Step[Reading]):
    def execute(self, context: Context, input: Reading) -> StepDecision:
        check_for_leaks(input)
        DONE.set(context, (DONE.get(context) or 0) + 1)
        return force_complete_if_channels_empty(
            None, StepMovement.of(TakeReading, None), READINGS
        )


class MeterReadings(Flow[Reading]):
    def __init__(self) -> None:
        self.first = AddConsumption()
        self.leak = CheckLeak()
        self.take = TakeReading()

    def get_steps(self) -> StepList[Reading]:
        return StepList.start_step(self.first).other_steps(self.leak, self.take)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(READINGS, DONE)

    @rpc(timeout=timedelta(seconds=10))
    def submit_reading(self, context: Context, input: Reading) -> RPCResult[bool]:
        READINGS.publish(context, input)
        return RPCResult(True)
