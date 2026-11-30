from dataclasses import dataclass
from dex import Attribute, Context, Flow, PersistenceSchema, Step, StepDecision, StepList, go_to, graceful_complete

@dataclass(frozen=True)
class Reading:
    meter_id: str
    sequence: int
    volume: float

DONE = Attribute('done', int)
LEAK = Attribute('leak', bool)

# Fixed-result stand-ins. Production consumption must honor (meter_id, sequence)
# as an idempotency key, and leak checking must be safe to retry.
def add_consumption(reading: Reading) -> bool:
    return True

def check_leak(reading: Reading) -> bool:
    return False

# dex:group group-id:readings group-label:"Readings"
# dex:explanation text:"Add the reading to household consumption using its meter and sequence as the reference."
class AddConsumption(Step[Reading]):
    def execute(self, context: Context, input: Reading) -> StepDecision:
        if not add_consumption(input):
            raise RuntimeError('consumption service failed')
        return go_to(CheckLeak, input)

# dex:group group-id:readings group-label:"Readings"
# dex:explanation text:"Check the recorded reading for a leak and finish."
class CheckLeak(Step[Reading]):
    def execute(self, context: Context, input: Reading) -> StepDecision:
        LEAK.set(context, check_leak(input))
        DONE.set(context, 1)
        return graceful_complete(input.sequence)

class MeterReadingFlow(Flow[Reading]):
    def __init__(self) -> None:
        self.add_consumption = AddConsumption()
        self.check_leak = CheckLeak()

    def get_steps(self) -> StepList[Reading]:
        return StepList.start_step(self.add_consumption).other_steps(self.check_leak)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(DONE, LEAK)
