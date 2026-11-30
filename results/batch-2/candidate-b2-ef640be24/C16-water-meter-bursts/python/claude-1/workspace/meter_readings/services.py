"""Stand-ins for the two external services. Both return fixed results."""

from dataclasses import dataclass
from typing import Protocol


@dataclass(frozen=True)
class LeakCheckResult:
    leak_suspected: bool


class MeterServices(Protocol):
    async def add_consumption(self, reference: str, meter_id: str, volume_liters: float) -> None:
        """Consumption service. `reference` (meter ID + sequence) makes repeats no-ops."""

    async def check_leak(self, meter_id: str, volume_liters: float) -> LeakCheckResult: ...


class FixedServices:
    async def add_consumption(self, reference: str, meter_id: str, volume_liters: float) -> None:
        return None

    async def check_leak(self, meter_id: str, volume_liters: float) -> LeakCheckResult:
        return LeakCheckResult(leak_suspected=False)
