"""A minimal controller: start an agreement, send every operator action, and read its status."""

from __future__ import annotations

import os

from dex import (
    BlobCacheConfig,
    Client,
    ClientOptions,
    FlowAlreadyStartedError,
    Registry,
    open_blob_cache,
)

from parking_revenue_sync.parking_revenue_sync_flow import (
    ParkingRevenueSyncFlow,
    SyncAgreement,
    SyncStatus,
    failed_export_decision_options,
)
from parking_revenue_sync.parking_services import ParkingMeterService, TreasuryLedger


def agreement_flow_id(agreement_id: str) -> str:
    return f"parking-sync-{agreement_id}"


class ParkingRevenueSyncController:
    def __init__(self, client: Client, flow: ParkingRevenueSyncFlow) -> None:
        self.client = client
        self.flow = flow

    def start_agreement(self, agreement: SyncAgreement) -> str:
        """Starts one run per agreement; starting the same agreement again starts nothing new."""
        flow_id = agreement_flow_id(agreement.agreement_id)
        try:
            self.client.start_flow(self.flow, flow_id, agreement)
        except FlowAlreadyStartedError:
            pass
        return flow_id

    def export_now(self, agreement_id: str) -> None:
        self.client.invoke_rpc(self.flow.export_now, agreement_flow_id(agreement_id))

    def skip_next_export(self, agreement_id: str) -> None:
        self.client.invoke_rpc(self.flow.skip_next_export, agreement_flow_id(agreement_id))

    def retry_failed_export(self, agreement_id: str, export_number: int) -> bool:
        """Returns False when that export does not wait for a decision."""
        return self.client.invoke_rpc(
            self.flow.retry_failed_export,
            agreement_flow_id(agreement_id),
            export_number,
            options=failed_export_decision_options(export_number),
        )

    def skip_failed_export(self, agreement_id: str, export_number: int) -> bool:
        """Returns False when that export does not wait for a decision."""
        return self.client.invoke_rpc(
            self.flow.skip_failed_export,
            agreement_flow_id(agreement_id),
            export_number,
            options=failed_export_decision_options(export_number),
        )

    def read_sync_status(self, agreement_id: str) -> SyncStatus:
        return self.client.invoke_rpc(self.flow.get_sync_status, agreement_flow_id(agreement_id))


def new_parking_revenue_sync_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
) -> ParkingRevenueSyncController:
    flow = ParkingRevenueSyncFlow(ParkingMeterService(), TreasuryLedger())
    cache = open_blob_cache(
        BlobCacheConfig(directory=".dex-blob-cache/parking-revenue-sync", max_bytes=1 << 28)
    )
    client = Client(Registry([flow]), cache, ClientOptions(server_address=server_address))
    return ParkingRevenueSyncController(client, flow)


def run_parking_revenue_sync_demo(controller: ParkingRevenueSyncController) -> SyncStatus:
    """Example session: start, run now, skip, decide failed exports, and read the status."""
    agreement_id = "city-meters-2027"
    controller.start_agreement(SyncAgreement(agreement_id, export_count=360))
    controller.export_now(agreement_id)
    controller.skip_next_export(agreement_id)
    controller.retry_failed_export(agreement_id, 12)
    controller.skip_failed_export(agreement_id, 15)
    return controller.read_sync_status(agreement_id)
