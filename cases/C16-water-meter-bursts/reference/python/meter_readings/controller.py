"""A minimal controller: accept readings from the meter gateway and read a meter's progress."""

from __future__ import annotations

import os

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    FlowAlreadyStartedError,
    FlowNotActiveOrNotFoundError,
    FlowNotFoundError,
    IdReusePolicy,
    Registry,
    StartFlowOptions,
    open_blob_cache,
)

from meter_readings.meter_reading_flow import (
    READINGS_DONE,
    MeterReading,
    MeterReadingFlow,
    PendingMeterReading,
)
from meter_readings.meter_services import ConsumptionService, LeakDetectionService

# A start can lose a race with another start or with the run completing; then publish again.
MAXIMUM_ACCEPT_ATTEMPTS = 3


def meter_flow_id(meter_id: str) -> str:
    return f"meter-{meter_id}"


class MeterReadingController:
    def __init__(self, client: Client, flow: MeterReadingFlow) -> None:
        self.client = client
        self.flow = flow

    def accept_reading(self, reading: MeterReading) -> None:
        """Publishes the reading to the meter's run, or starts a new run with it."""
        flow_id = meter_flow_id(reading.meter_id)
        for _ in range(MAXIMUM_ACCEPT_ATTEMPTS):
            try:
                self.client.invoke_rpc(self.flow.submit_meter_reading, flow_id, reading)
                return
            except (FlowNotActiveOrNotFoundError, FlowNotFoundError):
                pass
            try:
                self.client.start_flow(
                    self.flow,
                    flow_id,
                    PendingMeterReading(start_reading=reading),
                    StartFlowOptions(
                        # A quiet meter's run has completed; its next reading starts a new run.
                        id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING,
                        request_id=f"meter-reading-{reading.meter_id}-{reading.sequence}",
                        # A resend of the reading that started the latest run is already accepted.
                        ignore_already_started=True,
                    ),
                )
                return
            except FlowAlreadyStartedError:
                pass
        raise RuntimeError(
            f"could not accept reading {reading.sequence} of meter {reading.meter_id}"
        )

    def read_readings_done(self, meter_id: str) -> int:
        """Reads how many readings the meter's current or latest run has handled."""
        values = self.client.get_attributes(meter_flow_id(meter_id), READINGS_DONE)
        return values.get(READINGS_DONE) or 0


def new_meter_reading_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
) -> MeterReadingController:
    flow = MeterReadingFlow(ConsumptionService(), LeakDetectionService())
    cache = open_blob_cache(
        BlobCacheConfig(directory=".dex-blob-cache/meter-readings", max_bytes=1 << 28)
    )
    client = Client(Registry([flow]), cache, ClientOptions(server_address=server_address))
    return MeterReadingController(client, flow)
