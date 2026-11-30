"""Minimal controller: start a digitization, stop it, read its state."""
import asyncio
from dataclasses import dataclass
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, Registry,
    StartFlowOptions, WorkerOptions, open_blob_cache,
)

from archive.flow import (
    BOX_TOTAL, COLOR_BOXES_DONE, COLOR_STATUS, OCR_BOXES_DONE, OCR_STATUS,
    DigitizationFlow, DigitizationRequest, LaneStatus, StopResult,
)
from archive.services import fake_color_correction_service, fake_ocr_service


@dataclass(frozen=True)
class LaneState:
    boxes_done: int
    status: LaneStatus
    stopped_early: bool


@dataclass(frozen=True)
class DigitizationState:
    box_total: int
    ocr: LaneState
    color_correction: LaneState


def flow_id_for(collection_id: str) -> str:
    return f"digitization-{collection_id}"


class DigitizationController:
    def __init__(self, client: AsyncClient, flow: DigitizationFlow) -> None:
        self.client = client
        self._flow = flow

    async def start_digitization(self, request: DigitizationRequest) -> str:
        """Start (or re-confirm) the digitization of a collection; returns the Flow ID.

        One digitization per collection: the Flow ID and request ID derive from
        the collection, so a repeated or retried start never creates a second
        run, and a finished collection is never digitized again.
        """
        flow_id = flow_id_for(request.collection_id)
        await self.client.start_flow(
            self._flow, flow_id, request,
            StartFlowOptions(
                request_id=f"{flow_id}-start",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
            ),
        )
        return flow_id

    async def stop_digitization(self, collection_id: str) -> StopResult | None:
        """Stop both kinds after their current box. None if the digitization already closed."""
        try:
            return await self.client.invoke_rpc(
                self._flow.stop_digitization, flow_id_for(collection_id)
            )
        except FlowNotActiveOrNotFoundError:
            return None

    async def get_state(self, collection_id: str) -> DigitizationState | None:
        """Boxes done and stopped-early flag per kind; None if never started."""
        try:
            v = await self.client.get_attributes(
                flow_id_for(collection_id),
                BOX_TOTAL, OCR_BOXES_DONE, OCR_STATUS, COLOR_BOXES_DONE, COLOR_STATUS,
            )
        except FlowNotFoundError:
            return None

        def lane(done_attr, status_attr) -> LaneState:
            status = v.get(status_attr, LaneStatus.RUNNING)
            return LaneState(v.get(done_attr, 0), status, status is LaneStatus.STOPPED_EARLY)

        return DigitizationState(
            v.get(BOX_TOTAL, 0), lane(OCR_BOXES_DONE, OCR_STATUS),
            lane(COLOR_BOXES_DONE, COLOR_STATUS),
        )

    async def wait_until_finished(self, collection_id: str, timeout: timedelta):
        return await self.client.wait_for_flow(flow_id_for(collection_id), timeout)


async def run(
    server_address: str,
    blob_cache_dir: str = ".dex-blob-cache",
    ocr_service=fake_ocr_service,
    color_correction_service=fake_color_correction_service,
):
    """Start a Worker and Client; returns (controller, close). Used by the CLI and tests."""
    flow = DigitizationFlow(ocr_service, color_correction_service)
    cache = open_blob_cache(BlobCacheConfig(blob_cache_dir, 1 << 28))
    registry = Registry([flow], allow_async_handlers=True)
    worker = AsyncWorker(registry, cache, WorkerOptions(server_address=server_address))
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    task = asyncio.create_task(worker.start())
    await worker.wait_pull_registered(timeout=30)

    async def close() -> None:
        await worker.close()
        await task
        await client.close()
        cache.close()

    return DigitizationController(client, flow), close
