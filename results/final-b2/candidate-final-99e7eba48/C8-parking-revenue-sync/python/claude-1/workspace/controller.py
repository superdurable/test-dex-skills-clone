"""Minimal controller: starts the agreement, triggers every operator action, reads state.

Library use:  controller = Controller(flow, client);  await controller.start("agr-1", 360)
CLI (worker + controller in one process for local demos):  python controller.py --help
"""

from __future__ import annotations

import argparse
import asyncio
from dataclasses import dataclass, field

from dex import (
    AsyncClient, FlowAlreadyStartedError, FlowNotFoundError, IdReusePolicy, StartFlowOptions,
)

from meter_sync.app import build
from meter_sync.flow import (
    FAILED, PROGRESS, AgreementRequest, FailedExport, ParkingTreasurySyncFlow,
)


@dataclass
class AgreementStatus:
    total_exports: int
    exports_done: int  # booked + skipped
    booked: int
    skipped: int
    slots_reached: int
    booked_cents: int
    failed_awaiting_decision: list[FailedExport] = field(default_factory=list)
    finished: bool = False


def flow_id_for(agreement_id: str) -> str:
    return f"parking-treasury-sync-{agreement_id}"


class Controller:
    def __init__(self, flow: ParkingTreasurySyncFlow, client: AsyncClient) -> None:
        self._flow, self._client = flow, client

    async def start(self, agreement_id: str, total_exports: int = 360) -> str:
        """Start the agreement. Safe to repeat for the same agreement."""
        options = StartFlowOptions(
            request_id=f"start-{agreement_id}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        return await self._client.start_flow(
            self._flow, flow_id_for(agreement_id),
            AgreementRequest(agreement_id, total_exports), options,
        )

    async def export_now(self, agreement_id: str) -> str:
        return await self._client.invoke_rpc(self._flow.request_export_now, flow_id_for(agreement_id))

    async def skip_next_export(self, agreement_id: str) -> str:
        return await self._client.invoke_rpc(self._flow.request_skip_next_export, flow_id_for(agreement_id))

    async def retry_failed_export(self, agreement_id: str, number: int) -> str:
        return await self._client.invoke_rpc(self._flow.retry_failed_export, flow_id_for(agreement_id), number)

    async def skip_failed_export(self, agreement_id: str, number: int) -> str:
        return await self._client.invoke_rpc(self._flow.skip_failed_export, flow_id_for(agreement_id), number)

    async def status(self, agreement_id: str) -> AgreementStatus | None:
        flow_id = flow_id_for(agreement_id)
        try:
            values = await self._client.get_attributes(flow_id, PROGRESS, FAILED)
        except FlowNotFoundError:
            return None
        progress = values.get(PROGRESS)
        failed = values.get(FAILED)
        if progress is None:  # start Step has not committed yet
            return None
        waiting = [f for f in (failed.items if failed else []) if f.decision is None]
        return AgreementStatus(
            total_exports=progress.total, exports_done=progress.done, booked=progress.booked,
            skipped=progress.skipped, slots_reached=progress.dispatched,
            booked_cents=progress.booked_cents, failed_awaiting_decision=waiting,
            finished=progress.done >= progress.total,
        )


async def _main() -> None:
    parser = argparse.ArgumentParser(description="Demo controller (also runs the Worker).")
    parser.add_argument("action", choices=[
        "run", "start", "export-now", "skip-next", "retry", "skip-failed", "status"])
    parser.add_argument("--agreement", default="demo")
    parser.add_argument("--total", type=int, default=360)
    parser.add_argument("--export", type=int, help="export number for retry / skip-failed")
    args = parser.parse_args()
    flow, worker, client = build()
    controller = Controller(flow, client)
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        if args.action == "run":
            print("worker running; Ctrl-C to stop")
            await task
            return
        actions = {
            "start": lambda: controller.start(args.agreement, args.total),
            "export-now": lambda: controller.export_now(args.agreement),
            "skip-next": lambda: controller.skip_next_export(args.agreement),
            "retry": lambda: controller.retry_failed_export(args.agreement, args.export),
            "skip-failed": lambda: controller.skip_failed_export(args.agreement, args.export),
            "status": lambda: controller.status(args.agreement),
        }
        print(await actions[args.action]())
    finally:
        await worker.close()
        await task


if __name__ == "__main__":
    asyncio.run(_main())
