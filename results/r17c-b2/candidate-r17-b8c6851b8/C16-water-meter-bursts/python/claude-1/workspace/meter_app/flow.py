"""Per-meter reading pipeline.

One Flow per meter (Flow ID = meter ID). The run lives only while readings are
pending: it drains its Channel and closes with force_complete_if_channels_empty.
"""
import os
from dataclasses import dataclass
from datetime import timedelta

import httpx

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
    RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions, Wait, go_to,
    force_complete_if_channels_empty, rpc,
)


@dataclass(frozen=True)
class Reading:
    meter_id: str
    sequence: int
    volume_liters: float


@dataclass(frozen=True)
class Progress:
    handled: int
    queued: int
    leaks_suspected: int
    last_sequence: int


READINGS = Channel("readings", Reading)
HANDLED = Attribute("handled-count", int)
LEAKS = Attribute("leak-suspected-count", int)
LAST_SEQ = Attribute("last-handled-sequence", int)

_STEP_OPTS = StepOptions(
    execute_method_timeout=timedelta(seconds=30),
    heartbeat_timeout=timedelta(seconds=40),
    execute_retry=RetryPolicy(total_duration=timedelta(hours=24)),
)


def _base() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


class TakeReading(Step[Reading | None]):
    """Takes the next reading: the start input, else the next queued message."""

    def wait_for(self, context: Context, input: Reading | None) -> Wait:
        if input is not None:
            return Wait.skip_immediately()
        return Wait.until(READINGS.for_one())

    def execute(self, context: Context, input: Reading | None) -> StepDecision:
        reading = input if input is not None else READINGS.results(context)[0]
        return go_to(AddConsumption, reading)


class AddConsumption(Step[Reading]):
    def get_step_options(self) -> StepOptions:
        return _STEP_OPTS

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Reading
    ) -> StepDecision:
        async with httpx.AsyncClient(timeout=20) as http:
            r = await http.post(f"{_base()}/consumption/readings", json={
                "reference": f"{input.meter_id}:{input.sequence}",
                "meter_id": input.meter_id,
                "sequence": input.sequence,
                "volume_liters": input.volume_liters,
            })
            r.raise_for_status()
        return go_to(CheckLeak, input)


class CheckLeak(Step[Reading]):
    def get_step_options(self) -> StepOptions:
        return _STEP_OPTS

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Reading
    ) -> StepDecision:
        async with httpx.AsyncClient(timeout=20) as http:
            r = await http.post(f"{_base()}/leak-detection/checks", json={
                "meter_id": input.meter_id,
                "sequence": input.sequence,
                "volume_liters": input.volume_liters,
            })
            r.raise_for_status()
            suspected = bool(r.json().get("leak_suspected"))
        HANDLED.set(context, HANDLED.get(context) + 1)
        LAST_SEQ.set(context, input.sequence)
        if suspected:
            LEAKS.set(context, LEAKS.get(context) + 1)
        # Atomically close if nothing is queued; otherwise take the next reading.
        return force_complete_if_channels_empty(
            None, StepMovement.of(TakeReading, None), READINGS
        )


class MeterReadingFlow(Flow[Reading]):
    def __init__(self) -> None:
        self.take = TakeReading()
        self.add = AddConsumption()
        self.check = CheckLeak()

    def get_steps(self) -> StepList[Reading]:
        return StepList.start_step(self.take).other_steps(self.add, self.check)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(READINGS, HANDLED, LEAKS, LAST_SEQ)

    @rpc(timeout=timedelta(seconds=10))
    def submit_reading(self, context: Context, reading: Reading) -> RPCResult[bool]:
        READINGS.publish(context, reading)
        return RPCResult(True)

    @rpc(timeout=timedelta(seconds=10), load_channels=(READINGS,))
    def get_progress(self, context: Context) -> RPCResult[Progress]:
        return RPCResult(Progress(
            handled=HANDLED.get(context),
            queued=len(READINGS.pending_messages(context)),
            leaks_suspected=LEAKS.get(context),
            last_sequence=LAST_SEQ.get(context),
        ))
