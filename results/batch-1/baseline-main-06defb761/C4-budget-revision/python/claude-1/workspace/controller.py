"""Minimal controller: starts the process, triggers every user action, reads its state.

The only user action is "start a revision round" with the list of adjustments.
Run `python controller.py` against a Dex server (default 127.0.0.1:8801) for a demo.
"""

import asyncio
import sys
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    IdReusePolicy, LongPollTimeoutError, PullWorkerOptions, Registry, StartFlowOptions,
    WorkerOptions, open_blob_cache,
)

from budget_round.flow import (
    OUTCOMES, REPORT, BudgetRevisionRoundFlow, DepartmentOutcome, RoundReport, RoundRequest,
)
from budget_round.services import Adjustment


class RoundController:
    def __init__(self, client: AsyncClient, flow: BudgetRevisionRoundFlow) -> None:
        self.client = client
        self.flow = flow

    async def start_round(self, round_id: str, adjustments: list[Adjustment]) -> str:
        """User action: start the quarterly revision round. Safe to repeat for the same round_id."""
        options = StartFlowOptions(
            request_id=f"start-{round_id}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        try:
            return await self.client.start_flow(
                self.flow, round_id, RoundRequest(adjustments), options
            )
        except FlowAlreadyStartedError as error:
            raise ValueError(f"round {round_id} already exists") from error

    async def get_progress(self, round_id: str) -> list[DepartmentOutcome]:
        """Outcomes recorded so far (departments still in progress are not listed yet)."""
        values = await self.client.get_attributes(round_id, OUTCOMES)
        return list(values.get(OUTCOMES, []))

    async def get_report(self, round_id: str) -> RoundReport | None:
        """The final report, or None while the round is still running."""
        values = await self.client.get_attributes(round_id, REPORT)
        return values.get(REPORT)

    async def wait_for_report(self, round_id: str, timeout: timedelta) -> RoundReport:
        loop = asyncio.get_running_loop()
        deadline = loop.time() + timeout.total_seconds()
        while True:
            remaining = deadline - loop.time()
            if remaining <= 0:
                raise TimeoutError(f"round {round_id} not finished")
            try:
                await self.client.wait_for_flow(round_id, timedelta(seconds=min(remaining, 30)))
                break
            except LongPollTimeoutError:
                continue
        report = await self.get_report(round_id)
        assert report is not None
        return report


async def main(server_address: str = "127.0.0.1:8801") -> None:
    flow = BudgetRevisionRoundFlow()
    registry = Registry([flow], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    worker = AsyncWorker(
        registry, cache,
        WorkerOptions(server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=8)),
    )
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    worker_task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        controller = RoundController(client, flow)
        round_id = "budget-revision-demo-" + str(int(asyncio.get_running_loop().time() * 1000))
        await controller.start_round(round_id, [
            Adjustment("Sales", 50_000),
            Adjustment("Marketing", -20_000, obsolete=True),
            Adjustment("Support", 10_000, fail_open_draft=True),
            Adjustment("Logistics", 5_000, fail_save=True),
        ])
        print((await controller.wait_for_report(round_id, timedelta(minutes=2))).text)
    finally:
        await worker.close()
        await worker_task
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(main(*sys.argv[1:2]))
