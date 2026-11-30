"""Minimal controller: `reminders worker|start|refill|stop|state`."""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from datetime import timedelta

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
    Registry, StartFlowOptions, WorkerOptions, open_blob_cache,
)

from dex import FlowClosingError, FlowNotActiveOrNotFoundError

from .flow import (
    FIRST_DUE, LAST_SENT, SENT_COUNT, STOP_REASON, TIME_NOTE, TIME_STATUS,
    PrescriptionReminderFlow, ReminderRequest,
)

FLOW = PrescriptionReminderFlow()
ADDRESS = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
CACHE_DIR = os.environ.get("REMINDERS_BLOB_CACHE", ".dex-blob-cache")


def _make():
    cache = open_blob_cache(BlobCacheConfig(CACHE_DIR, 1 << 28))
    registry = Registry([FLOW], allow_async_handlers=True)
    return cache, registry


async def run_worker() -> None:
    cache, registry = _make()
    worker = AsyncWorker(registry, cache, WorkerOptions(
        server_address=ADDRESS, pull=PullWorkerOptions(max_concurrent_tasks=16)))
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        await task
    finally:
        await worker.close()
        cache.close()


async def state(client: AsyncClient, flow_id: str) -> dict:
    v = await client.get_attributes(flow_id, SENT_COUNT, STOP_REASON, TIME_STATUS,
                                    TIME_NOTE, FIRST_DUE, LAST_SENT)
    info = await client.describe_flow(flow_id)
    reason = v.get(STOP_REASON, "")
    return {
        "flow_status": str(info.status) if hasattr(info, "status") else str(info),
        "reminders_sent": v.get(SENT_COUNT, 0),
        "ended_by": reason or None,  # refilled | patient_stopped | None while active
        "chosen_time": v.get(TIME_STATUS, "pending"),  # ok | unreadable
        "unreadable_time_text": v.get(TIME_NOTE, "") or None,
        "first_reminder_epoch": v.get(FIRST_DUE, None),
        "last_message_id": v.get(LAST_SENT, "") or None,
    }


async def _ending(client, method, fid):
    try:
        return await client.invoke_rpc(method, fid)
    except (FlowNotActiveOrNotFoundError, FlowClosingError):
        return "already ended (see state)"


async def run_client(args) -> None:
    cache, registry = _make()
    client = AsyncClient(registry, cache, ClientOptions(server_address=ADDRESS))
    try:
        fid = f"rx-{args.prescription}" if hasattr(args, "prescription") else ""
        if args.cmd == "start":
            run = await client.start_flow(
                FLOW, fid, ReminderRequest(args.phone, args.time, args.text),
                StartFlowOptions(request_id=f"start-{fid}", ignore_already_started=True))
            print(json.dumps({"flow_id": fid, "run_id": run}))
        elif args.cmd == "refill":
            print(await _ending(client, FLOW.prescription_refilled, fid))
        elif args.cmd == "stop":
            print(await _ending(client, FLOW.patient_replied_stop, fid))
        elif args.cmd == "state":
            print(json.dumps(await state(client, fid), indent=2))
    finally:
        await client.close()
        cache.close()


def main() -> None:
    p = argparse.ArgumentParser(prog="reminders")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    s = sub.add_parser("start")
    s.add_argument("prescription"); s.add_argument("phone")
    s.add_argument("time", help='e.g. "2026-12-01 09:00 Europe/Berlin"')
    s.add_argument("--text", default="Time to refill your prescription.")
    for name in ("refill", "stop", "state"):
        sub.add_parser(name).add_argument("prescription")
    args = p.parse_args()
    asyncio.run(run_worker() if args.cmd == "worker" else run_client(args))


if __name__ == "__main__":
    main()
