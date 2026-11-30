"""Composition (Registry, Worker, Client) and a minimal controller.

    python app.py worker                                  # run the Worker
    python app.py start RX-1 +15550100 "2026-12-01 09:00 Europe/Berlin"
    python app.py refill RX-1                             # prescription was refilled
    python app.py stop RX-1                               # patient replied STOP
    python app.py state RX-1                              # what the pharmacist sees
"""
import asyncio
import json
import os
import sys
from dataclasses import asdict
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError,
    Registry, StartFlowOptions, WorkerOptions, open_blob_cache,
)

import flow as f

SERVER_ADDRESS = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
CACHE_DIR = os.environ.get("DEX_BLOB_CACHE", ".dex-blob-cache")

REMINDER_FLOW = f.PrescriptionReminderFlow()  # one instance, shared by Registry and Client calls
REGISTRY = Registry([REMINDER_FLOW], allow_async_handlers=True)


def flow_id_for(prescription_id: str) -> str:
    return f"prescription-reminder-{prescription_id}"


class Controller:
    """Starts the process, triggers each user action, and reads its state."""

    def __init__(self, client: AsyncClient) -> None:
        self.client = client

    async def start_reminders(self, prescription_id: str, patient_phone: str, first_reminder_at: str,
                              message: str = "Time to refill your prescription.") -> str:
        # Stable Flow ID + request ID: a retried start returns the same run.
        try:
            return await self.client.start_flow(
                REMINDER_FLOW, flow_id_for(prescription_id),
                f.ReminderRequest(patient_phone, first_reminder_at, message),
                StartFlowOptions(request_id=f"start-{prescription_id}", ignore_already_started=True),
            )
        except FlowAlreadyStartedError:
            return "already-started"

    async def record_refill(self, prescription_id: str) -> f.EndAnswer:
        return await self.client.invoke_rpc(REMINDER_FLOW.record_refill, flow_id_for(prescription_id))

    async def record_stop_reply(self, prescription_id: str) -> f.EndAnswer:
        return await self.client.invoke_rpc(REMINDER_FLOW.record_stop_reply, flow_id_for(prescription_id))

    async def get_state(self, prescription_id: str) -> dict:
        v = await self.client.get_attributes(
            flow_id_for(prescription_id), f.STATUS, f.END_REASON, f.REMINDERS_SENT, f.FAILED_REMINDERS,
            f.FIRST_REMINDER_INPUT, f.FIRST_REMINDER_UTC, f.TIME_UNREADABLE,
        )
        return {
            "status": v.get(f.STATUS, ""),
            "end_reason": v.get(f.END_REASON, ""),  # REFILLED or PATIENT_REPLIED_STOP once ended
            "reminders_sent": v.get(f.REMINDERS_SENT, 0),
            "failed_reminders": v.get(f.FAILED_REMINDERS, 0),
            "first_reminder_as_entered": v.get(f.FIRST_REMINDER_INPUT, ""),
            "first_reminder_utc": v.get(f.FIRST_REMINDER_UTC, ""),
            "first_reminder_time_unreadable": v.get(f.TIME_UNREADABLE, False),
        }


def open_client() -> AsyncClient:
    cache = open_blob_cache(BlobCacheConfig(CACHE_DIR, 1 << 28))
    return AsyncClient(REGISTRY, cache, ClientOptions(server_address=SERVER_ADDRESS))


async def run_worker() -> None:
    cache = open_blob_cache(BlobCacheConfig(CACHE_DIR, 1 << 28))
    worker = AsyncWorker(REGISTRY, cache, WorkerOptions(server_address=SERVER_ADDRESS))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        await task
    finally:
        await worker.close()
        cache.close()


async def main(argv: list[str]) -> None:
    if argv[:1] == ["worker"]:
        await run_worker()
        return
    client = open_client()
    try:
        c = Controller(client)
        cmd, args = argv[0], argv[1:]
        if cmd == "start":
            out = await c.start_reminders(*args)
        elif cmd == "refill":
            out = asdict(await c.record_refill(args[0]))
        elif cmd == "stop":
            out = asdict(await c.record_stop_reply(args[0]))
        elif cmd == "state":
            out = await c.get_state(args[0])
        else:
            raise SystemExit(__doc__)
        print(json.dumps(out, indent=2) if not isinstance(out, str) else out)
    finally:
        await client.close()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1:]))
