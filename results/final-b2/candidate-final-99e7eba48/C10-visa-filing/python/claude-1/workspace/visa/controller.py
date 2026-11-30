"""Minimal controller: starts the Flow, triggers user actions, reads state.

Run `python controller.py` against a Dex Server (e.g. `dexcli dev`) for a demo.
"""
import asyncio
from collections.abc import AsyncIterator
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
    FlowNotFoundError, LongPollTimeoutError, PullWorkerOptions, Registry,
    WorkerOptions, open_blob_cache,
)

from flow import (
    CHECK_STATUS, CHECK_STATUS_CHANGES, PICKUP_SLOT, STATUS, ApplicationRequest, Document,
    SlotRequest, Traveler, VisaApplicationFlow, start_options,
)
from services import ConsulatePortal, Notifier


def flow_id_for(application_number: str) -> str:
    return f"visa-application-{application_number}"


class VisaController:
    def __init__(self, flow: VisaApplicationFlow, client: AsyncClient) -> None:
        self.flow = flow
        self.client = client

    async def start_application(self, request: ApplicationRequest) -> str:
        """Start (or re-attach to) the application; returns its Flow ID."""
        flow_id = flow_id_for(request.application_number)
        # A repeated start for the same application is one submission, not an error.
        await self.client.start_flow(self.flow, flow_id, request, start_options(request))
        return flow_id

    async def choose_pickup_slot(self, application_number: str, slot: str) -> bool:
        return await self.client.invoke_rpc(
            self.flow.choose_pickup_slot, flow_id_for(application_number), SlotRequest(slot)
        )

    async def get_state(self, application_number: str) -> dict[str, str | None]:
        """Current state; works for open and closed applications."""
        try:
            values = await self.client.get_attributes(
                flow_id_for(application_number), STATUS, CHECK_STATUS, PICKUP_SLOT
            )
        except FlowNotFoundError:
            return {}
        return {
            "status": values.get(STATUS),
            "check_status": values.get(CHECK_STATUS),
            "pickup_slot": values.get(PICKUP_SLOT),
        }

    async def watch_check_status(
        self, application_number: str, poll_timeout: timedelta = timedelta(seconds=20)
    ) -> AsyncIterator[str]:
        """Yield the current check status, then every change as it happens.

        The Attribute is the record; the Stream is the live feed. After each
        quiet long poll the Attribute is re-read, so a lost message cannot
        leave a viewer stale. Stops after a final status.
        """
        flow_id = flow_id_for(application_number)
        last = ""
        token = ""
        while True:
            current = (await self.get_state(application_number)).get("check_status") or ""
            if current and current != last:
                last = current
                yield current
            if last in ("approved", "refused"):
                return
            try:
                message = await self.client.read_stream(
                    flow_id, CHECK_STATUS_CHANGES, token, poll_timeout
                )
            except LongPollTimeoutError:
                continue
            token = message.resume_token
            if message.value != last:
                last = message.value
                yield last
                if last in ("approved", "refused"):
                    return


async def main() -> None:
    address = "127.0.0.1:8801"
    flow = VisaApplicationFlow(ConsulatePortal(), Notifier())
    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    registry = Registry([flow], allow_async_handlers=True)
    worker = AsyncWorker(
        registry, cache,
        WorkerOptions(server_address=address, pull=PullWorkerOptions(max_concurrent_tasks=8)),
    )
    client = AsyncClient(registry, cache, ClientOptions(server_address=address))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        controller = VisaController(flow, client)
        request = ApplicationRequest(
            "APP-1001", Traveler("Ada Traveler", "P1234567", "ada@example.com"),
            [Document("photo", "doc-1")],
        )
        await controller.start_application(request)
        async for status in controller.watch_check_status("APP-1001"):
            print("check status:", status)
        print("slot accepted:", await controller.choose_pickup_slot("APP-1001", "2026-12-01T10:00"))
        print(await controller.get_state("APP-1001"))
    finally:
        await worker.close()
        await task
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(main())
