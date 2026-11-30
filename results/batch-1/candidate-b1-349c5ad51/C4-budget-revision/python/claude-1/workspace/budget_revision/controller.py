"""Minimal controller: start a round, read its state, read its report.

    python -m budget_revision.controller start ROUND_ID ADJUSTMENTS.json
    python -m budget_revision.controller state ROUND_ID
    python -m budget_revision.controller report ROUND_ID

ADJUSTMENTS.json is a list such as
[{"department": "Sales", "amount_cents": 5000, "obsolete": false}].
The controller supplies only business facts and a round ID; the Flow decides.
"""

import asyncio
import json
import sys
from dataclasses import dataclass
from datetime import timedelta

from dex import AsyncClient, ClientOptions, FlowResult, LongPollTimeoutError, StartFlowOptions

from .app import DEFAULT_SERVER_ADDRESS, build_flow, build_registry, open_cache
from .budget_revision_flow import (
    OUTCOMES,
    ROUND_REPORT,
    ROUND_STATUS,
    Adjustment,
    BudgetRevisionRoundFlow,
    DepartmentOutcome,
    RoundRequest,
)


@dataclass(frozen=True)
class RoundState:
    status: str
    outcomes: list[DepartmentOutcome]
    report: str


class RevisionController:
    def __init__(self, client: AsyncClient, flow: BudgetRevisionRoundFlow) -> None:
        self.client = client
        self.flow = flow

    async def start_round(self, round_id: str, adjustments: list[Adjustment]) -> str:
        """Start the round; the round ID is the Flow ID. Returns the run ID."""
        return await self.client.start_flow(
            self.flow, round_id, RoundRequest(adjustments=adjustments), StartFlowOptions(request_id=f"start-{round_id}")
        )

    async def read_state(self, round_id: str) -> RoundState:
        values = await self.client.get_attributes(round_id, ROUND_STATUS, OUTCOMES, ROUND_REPORT)
        book = values.get(OUTCOMES)
        return RoundState(
            status=values.get(ROUND_STATUS, ""),
            outcomes=list(book.entries) if book is not None else [],
            report=values.get(ROUND_REPORT, ""),
        )

    async def wait_for_report(self, round_id: str, timeout: timedelta) -> FlowResult:
        return await self.client.wait_for_flow(round_id, timeout)


async def _main(argv: list[str]) -> int:
    if len(argv) < 2 or argv[0] not in ("start", "state", "report"):
        print(__doc__)
        return 2
    command, round_id = argv[0], argv[1]
    flow = build_flow()
    cache = open_cache(".dex-blob-cache-controller")
    client = AsyncClient(build_registry(flow), cache, ClientOptions(server_address=DEFAULT_SERVER_ADDRESS))
    controller = RevisionController(client, flow)
    try:
        if command == "start":
            with open(argv[2]) as handle:
                adjustments = [Adjustment(**item) for item in json.load(handle)]
            print("run id:", await controller.start_round(round_id, adjustments))
        elif command == "state":
            state = await controller.read_state(round_id)
            print(state.status)
            for entry in state.outcomes:
                print(f"  {entry.department}: {entry.outcome} {entry.detail}")
        else:
            try:
                await controller.wait_for_report(round_id, timedelta(seconds=30))
            except LongPollTimeoutError:
                print("round still running")
                return 1
            print((await controller.read_state(round_id)).report)
    finally:
        await client.close()
        cache.close()
    return 0


if __name__ == "__main__":
    sys.exit(asyncio.run(_main(sys.argv[1:])))
