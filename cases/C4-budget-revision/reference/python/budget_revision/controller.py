"""A minimal controller: start a revision round and read its report."""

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

from budget_revision.budget_revision_flow import (
    BudgetRevisionFlow,
    RevisionReport,
    RevisionRound,
)
from budget_revision.spreadsheet_service import ApprovalServiceClient, SpreadsheetServiceClient


def round_flow_id(round_id: str) -> str:
    return f"budget-revision-{round_id}"


class BudgetRevisionController:
    def __init__(self, client: Client, flow: BudgetRevisionFlow) -> None:
        self.client = client
        self.flow = flow

    def start_round(self, revision_round: RevisionRound) -> str:
        """Starts one run per round; starting the same round again starts nothing new."""
        flow_id = round_flow_id(revision_round.round_id)
        try:
            self.client.start_flow(self.flow, flow_id, revision_round)
        except FlowAlreadyStartedError:
            pass
        return flow_id

    def read_report(self, round_id: str) -> RevisionReport:
        """Waits for the round to finish and returns its report."""
        result = self.client.wait_for_flow(round_flow_id(round_id))
        return result.single_output(RevisionReport)


def new_budget_revision_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801"),
) -> BudgetRevisionController:
    flow = BudgetRevisionFlow(ApprovalServiceClient(), SpreadsheetServiceClient())
    cache = open_blob_cache(
        BlobCacheConfig(directory=".dex-blob-cache/budget-revision", max_bytes=1 << 28)
    )
    client = Client(Registry([flow]), cache, ClientOptions(server_address=server_address))
    return BudgetRevisionController(client, flow)
