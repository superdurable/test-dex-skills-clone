"""Durable handling of smart-meter readings: one short Flow run per burst of one meter."""
from __future__ import annotations

import os
from dataclasses import dataclass
from datetime import timedelta

import httpx
from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema, RPCResult,
    Step, StepDecision, StepList, StepMovement, Wait, force_complete_if_channels_empty, go_to, rpc,
)


@dataclass(frozen=True)
class Reading:
    meter_id: str
    sequence: int
    volume_liters: float


@dataclass(frozen=True)
class BurstResult:
    handled: int


# Readings waiting to be handled, in arrival order. Only the RPC publishes; only Steps consume.
READINGS = Channel("readings", Reading)
# Written only by CheckLeak (single writer); operators read them.
HANDLED_COUNT = Attribute("handled-count", int)
LEAKS_SUSPECTED = Attribute("leaks-suspected", int)

_HTTP_TIMEOUT = httpx.Timeout(15.0)


def _services_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


async def _post(path: str, body: dict) -> dict:
    async with httpx.AsyncClient(timeout=_HTTP_TIMEOUT) as http:
        response = await http.post(_services_url() + path, json=body)
        response.raise_for_status()  # a failure is retried by Dex
        return response.json()


class TakeNextReading(Step[None]):
    """Waits for (and consumes) the next queued reading, then starts handling it."""

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(READINGS.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(AddConsumption, READINGS.results(context)[0])


class AddConsumption(Step[Reading]):
    """Call 1: add the reading to the consumption record (reference makes repeats harmless)."""

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Reading
    ) -> StepDecision:
        await _post("/consumption/readings", {
            "reference": f"{input.meter_id}:{input.sequence}",
            "meter_id": input.meter_id,
            "sequence": input.sequence,
            "volume_liters": input.volume_liters,
        })
        return go_to(CheckLeak, input)


class CheckLeak(Step[Reading]):
    """Call 2: leak check, count the reading done, close when nothing is queued."""

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: Reading
    ) -> StepDecision:
        result = await _post("/leak-detection/checks", {
            "meter_id": input.meter_id,
            "sequence": input.sequence,
            "volume_liters": input.volume_liters,
        })
        handled = HANDLED_COUNT.get(context) + 1
        HANDLED_COUNT.set(context, handled)
        if result.get("leak_suspected"):
            LEAKS_SUSPECTED.set(context, LEAKS_SUSPECTED.get(context) + 1)
        # Atomic check at commit: complete only if no reading is pending or being consumed.
        return force_complete_if_channels_empty(BurstResult(handled), StepMovement.of(TakeNextReading, None), READINGS)


class MeterReadingsFlow(Flow[Reading]):
    """Flow ID = meter ID. The start input is the first reading of a burst."""

    def __init__(self) -> None:
        self.take_next = TakeNextReading()
        self.add_consumption = AddConsumption()
        self.check_leak = CheckLeak()

    def get_steps(self) -> StepList[Reading]:
        return StepList.start_step(self.add_consumption).other_steps(self.check_leak, self.take_next)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(READINGS, HANDLED_COUNT, LEAKS_SUSPECTED)

    @rpc(timeout=timedelta(seconds=10))
    def submit_reading(self, context: Context, reading: Reading) -> RPCResult[None]:
        READINGS.publish(context, reading)  # no lock, no other state: concurrent calls never conflict
        return RPCResult(None)
