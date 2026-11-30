"""Stand-ins for the two external services. They return fixed results."""
from dataclasses import dataclass


@dataclass(frozen=True)
class LeakVerdict:
    leak_suspected: bool


class ConsumptionService:
    """Adds a reading to the household consumption record.

    The real service dedupes on `reference` (meter ID + sequence number)."""

    async def add_reading(self, reference: str, volume_liters: float) -> bool:
        return True


class LeakDetectionService:
    async def check_for_leak(self, meter_id: str, sequence: int, volume_liters: float) -> LeakVerdict:
        return LeakVerdict(leak_suspected=False)
