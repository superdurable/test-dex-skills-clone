"""MeterReadingFlow: one short run per meter that handles its readings in arrival order."""

from __future__ import annotations

from dataclasses import dataclass, field

from dex import (
    Attribute,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    Wait,
    force_complete_if_channels_empty,
    rpc,
)

from meter_readings.meter_services import ConsumptionService, LeakDetectionService


@dataclass(frozen=True)
class MeterReading:
    """One reading from the meter gateway."""

    meter_id: str = field(metadata={"dex_json_name": "meterId"})
    sequence: int
    volume_liters: float = field(metadata={"dex_json_name": "volumeLiters"})


@dataclass(frozen=True)
class PendingMeterReading:
    """Start input: the reading that started the run, or none when the Step waits for the Channel."""

    start_reading: MeterReading | None = field(
        default=None, metadata={"dex_json_name": "startReading"}
    )


# Only ApplyMeterReading consumes this Channel, so readings are handled in publish order.
METER_READINGS = Channel("meterReadings", MeterReading)
READINGS_DONE = Attribute("readings-done", int)


# dex:group group-id:readings group-label:"Readings"
# dex:explanation text:"Add one reading to the consumption record, check it for leaks, and complete once no reading waits."
class ApplyMeterReading(Step[PendingMeterReading]):
    def __init__(
        self, consumption: ConsumptionService, leaks: LeakDetectionService
    ) -> None:
        self.consumption = consumption
        self.leaks = leaks

    def wait_for(self, context: Context, input: PendingMeterReading) -> Wait:
        if input.start_reading is not None:
            return Wait.skip_immediately()
        return Wait.until(METER_READINGS.for_one())

    def execute(self, context: Context, input: PendingMeterReading) -> StepDecision:
        reading = input.start_reading
        if reading is None:
            consumed = METER_READINGS.results(context)
            if not consumed:
                raise RuntimeError("no meter reading was consumed")
            reading = consumed[0]
        # The reference makes a resent or retried reading harmless.
        self.consumption.add_to_consumption_record(
            reading, f"{reading.meter_id}-{reading.sequence}"
        )
        self.leaks.check_for_leak(reading)
        READINGS_DONE.set(context, (READINGS_DONE.get(context) or 0) + 1)
        return force_complete_if_channels_empty(
            None,
            StepMovement.of(ApplyMeterReading, PendingMeterReading()),
            METER_READINGS,
        )


class MeterReadingFlow(Flow[PendingMeterReading]):
    def __init__(
        self, consumption: ConsumptionService, leaks: LeakDetectionService
    ) -> None:
        self.apply_meter_reading = ApplyMeterReading(consumption, leaks)

    def get_steps(self) -> StepList[PendingMeterReading]:
        return StepList.start_step(self.apply_meter_reading)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(METER_READINGS, READINGS_DONE)

    @rpc
    def submit_meter_reading(self, context: Context, reading: MeterReading) -> None:
        """Validates a reading and queues it; the Step does all the work."""
        if not reading.meter_id.strip() or reading.volume_liters < 0:
            raise ValueError(f"invalid meter reading {reading}")
        METER_READINGS.publish(context, reading)
