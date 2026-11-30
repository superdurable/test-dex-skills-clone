"""Minimal controller: start, trigger user actions, read state, run the Worker.

Usage: python -m refill_reminders.controller [--server HOST:PORT] COMMAND ...
  worker
  start PRESCRIPTION_ID PHONE "2026-12-01 09:00 Europe/Berlin"
  refill PRESCRIPTION_ID
  stop PRESCRIPTION_ID
  state PRESCRIPTION_ID
"""
from __future__ import annotations

import argparse
import asyncio
import json
from dataclasses import asdict, dataclass

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, IdReusePolicy, PullWorkerOptions,
    Registry, StartFlowOptions, WorkerOptions, open_blob_cache,
)

from . import flow as f

FLOW = f.RefillReminderFlow()  # one instance shared by Registry and Client calls
DEFAULT_SERVER = "127.0.0.1:8801"
REMINDER_TEXT = "Your prescription is due for a refill. Reply STOP to end reminders."


def flow_id_for(prescription_id: str) -> str:
    return f"refill-reminder-{prescription_id}"


@dataclass(frozen=True)
class ReminderState:
    status: str
    reminders_sent: int
    end_reason: str | None        # REFILLED or STOPPED once ended
    first_reminder_at: str | None
    schedule_problem: str | None  # set when the chosen time was unreadable
    last_send_problem: str | None


class Controller:
    def __init__(self, client: AsyncClient) -> None:
        self._client = client

    async def start_reminders(self, prescription_id: str, phone: str, first_reminder_local: str) -> str:
        request = f.ReminderRequest(prescription_id, phone, REMINDER_TEXT, first_reminder_local)
        flow_id = flow_id_for(prescription_id)
        # Safe to repeat: same request ID, so a retried start is not a second run.
        return await self._client.start_flow(
            FLOW, flow_id, request,
            StartFlowOptions(
                request_id=flow_id, ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
            ),
        )

    async def record_refill(self, prescription_id: str) -> str:
        return await self._act(FLOW.record_refill, prescription_id)

    async def record_stop_reply(self, prescription_id: str) -> str:
        return await self._act(FLOW.record_stop_reply, prescription_id)

    async def _act(self, rpc, prescription_id: str) -> str:
        try:
            return await self._client.invoke_rpc(rpc, flow_id_for(prescription_id))
        except FlowNotActiveOrNotFoundError:
            return "already-ended"  # reminders already ended; read state for why

    async def get_state(self, prescription_id: str) -> ReminderState | None:
        try:
            v = await self._client.get_attributes(
                flow_id_for(prescription_id), f.STATUS, f.END_REASON, f.REMINDERS_SENT,
                f.FIRST_REMINDER_AT, f.SCHEDULE_PROBLEM, f.LAST_SEND_PROBLEM,
            )
        except FlowNotFoundError:
            return None
        return ReminderState(
            status=v.get(f.STATUS, "STARTING"),
            reminders_sent=v.get(f.REMINDERS_SENT, 0),
            end_reason=v.get(f.END_REASON) or None,
            first_reminder_at=v.get(f.FIRST_REMINDER_AT) or None,
            schedule_problem=v.get(f.SCHEDULE_PROBLEM) or None,
            last_send_problem=v.get(f.LAST_SEND_PROBLEM) or None,
        )


async def _main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    p.add_argument("--server", default=DEFAULT_SERVER)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    s = sub.add_parser("start"); s.add_argument("prescription_id"); s.add_argument("phone"); s.add_argument("first_reminder")
    for name in ("refill", "stop", "state"):
        sub.add_parser(name).add_argument("prescription_id")
    a = p.parse_args()

    cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache", 1 << 28))
    registry = Registry([FLOW], allow_async_handlers=True)
    client = AsyncClient(registry, cache, ClientOptions(server_address=a.server))
    try:
        if a.cmd == "worker":
            worker = AsyncWorker(registry, cache, WorkerOptions(
                server_address=a.server, pull=PullWorkerOptions(max_concurrent_tasks=8)))
            task = asyncio.create_task(worker.start())
            try:
                await worker.wait_pull_registered(timeout=30)
                print("worker ready", flush=True)
                await task
            finally:
                await worker.close()
                await asyncio.gather(task, return_exceptions=True)
            return
        c = Controller(client)
        if a.cmd == "start":
            print(await c.start_reminders(a.prescription_id, a.phone, a.first_reminder))
        elif a.cmd == "refill":
            print(await c.record_refill(a.prescription_id))
        elif a.cmd == "stop":
            print(await c.record_stop_reply(a.prescription_id))
        else:
            st = await c.get_state(a.prescription_id)
            print(json.dumps(asdict(st) if st else None, indent=2))
    finally:
        await client.close()
        cache.close()


if __name__ == "__main__":
    asyncio.run(_main())
