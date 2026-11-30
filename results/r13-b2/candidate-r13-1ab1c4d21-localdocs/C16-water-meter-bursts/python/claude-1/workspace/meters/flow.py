"""Per-meter reading Flow: one short run per burst of readings of one meter.

Flow ID = meter. Readings are published to a Channel (FIFO = arrival order).
Each reading goes AddConsumption -> LeakCheck. After the last queued reading the
run closes atomically (force_complete_if_channels_empty), so a quiet meter
has no running Flow and nothing open.
"""
import os
from dataclasses import dataclass
from datetime import timedelta

import httpx
from dex import (
    Attribute, Channel, Context, Flow, PersistenceSchema, RetryPolicy, RPCResult,
    Step, StepDecision, StepList, StepMovement, StepOptions, Wait, go_to,
    force_complete_if_channels_empty, rpc, AsyncContext,
)


@dataclass(frozen=True)
class Reading:
    meter_id: str
    sequence: int
    volume_liters: float


@dataclass(frozen=True)
class BurstSummary:
    meter_id: str
    done: int


READINGS = Channel("readings", Reading)
RECEIVED = Attribute("received-count", int)   # written only by start/RPC (under lock)
DONE = Attribute("done-count", int)           # written only by LeakCheck (serialized)
LEAKS = Attribute("leaks-suspected", int)     # written only by LeakCheck
LAST_DONE_SEQ = Attribute("last-done-sequence", int)

_HTTP: httpx.AsyncClient | None = None


def _http() -> httpx.AsyncClient:
    global _HTTP
    if _HTTP is None:
        _HTTP = httpx.AsyncClient(base_url=os.environ["DEX_TEST_SERVICES_URL"], timeout=20)
    return _HTTP


_OPTS = StepOptions(
    execute_method_timeout=timedelta(seconds=60),
    heartbeat_timeout=timedelta(seconds=90),
    execute_retry=RetryPolicy(total_duration=timedelta(hours=24)),
)


class AddConsumption(Step[Reading]):
    """Idempotent: the consumption service dedupes on meter:sequence."""

    def get_step_options(self) -> StepOptions:
        return _OPTS

    async def execute(self, context: AsyncContext, input: Reading) -> StepDecision:  # type: ignore[override]
        r = await _http().post("/consumption/readings", json={
            "reference": f"{input.meter_id}:{input.sequence}",
            "meter_id": input.meter_id,
            "sequence": input.sequence,
            "volume_liters": input.volume_liters,
        })
        r.raise_for_status()
        return go_to(LeakCheck, input)


class LeakCheck(Step[Reading]):
    def __init__(self) -> None:
        self.next_reading: "NextReading | None" = None

    def get_step_options(self) -> StepOptions:
        return _OPTS

    async def execute(self, context: AsyncContext, input: Reading) -> StepDecision:  # type: ignore[override]
        r = await _http().post("/leak-detection/checks", json={
            "meter_id": input.meter_id,
            "sequence": input.sequence,
            "volume_liters": input.volume_liters,
        })
        r.raise_for_status()
        if r.json().get("leak_suspected"):
            LEAKS.set(context, LEAKS.get(context) + 1)
        done = DONE.get(context) + 1
        DONE.set(context, done)
        LAST_DONE_SEQ.set(context, input.sequence)
        assert self.next_reading is not None
        return force_complete_if_channels_empty(
            BurstSummary(input.meter_id, done),
            StepMovement.of(self.next_reading, None),
            READINGS,
        )


class NextReading(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(READINGS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(AddConsumption, READINGS.results(context)[0])


class FirstReading(Step[Reading]):
    def execute(self, context: Context, input: Reading) -> StepDecision:
        return go_to(AddConsumption, input)


class MeterReadingsFlow(Flow[Reading]):
    def __init__(self) -> None:
        self.first = FirstReading()
        self.add = AddConsumption()
        self.leak = LeakCheck()
        self.next = NextReading()
        self.leak.next_reading = self.next

    def get_steps(self) -> StepList[Reading]:
        return StepList.start_step(self.first).other_steps(self.add, self.leak, self.next)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(READINGS, RECEIVED, DONE, LEAKS, LAST_DONE_SEQ)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(RECEIVED.lock(),))
    def submit_reading(self, context: Context, reading: Reading) -> RPCResult[None]:
        READINGS.publish(context, reading)
        RECEIVED.set(context, RECEIVED.get(context) + 1)
        return RPCResult(None)
