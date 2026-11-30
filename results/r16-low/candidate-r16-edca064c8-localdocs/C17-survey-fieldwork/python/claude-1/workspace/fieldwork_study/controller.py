"""Composition root and a minimal command-line controller.

  python -m fieldwork_study.controller worker
  python -m fieldwork_study.controller start-study STUDY QUESTIONNAIRE full|quick PANEL PANEL ...
  python -m fieldwork_study.controller report STUDY
  python -m fieldwork_study.controller start-fieldwork NUMBER PANEL QUESTIONNAIRE
  python -m fieldwork_study.controller retry-fieldwork NUMBER
  python -m fieldwork_study.controller stop-fieldwork NUMBER
  python -m fieldwork_study.controller fieldwork NUMBER

DEX_SERVER_ADDRESS (default 127.0.0.1:8801) selects the Dex server.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import os
import tempfile
from dataclasses import asdict, dataclass

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, FlowNotFoundError, IdReusePolicy,
    PullWorkerOptions, Registry, StartFlowOptions, WorkerOptions, open_blob_cache,
)

from .fieldwork_client import ClientHolder, read_fieldwork, request_stop, retry_fieldwork, start_fieldwork
from .fieldwork_flow import FieldworkFlow
from .models import FieldworkRequest, StudyRequest, study_flow_id
from .panel import PanelService
from .study_flow import REPORT, StudyFlow


@dataclass
class App:
    client: AsyncClient
    fieldwork: FieldworkFlow
    study: StudyFlow
    registry: Registry
    cache: object

    async def close(self) -> None:
        await self.client.close()
        self.cache.close()  # type: ignore[attr-defined]


def build(server: str | None = None) -> tuple[App, Registry]:
    server = server or os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    holder = ClientHolder()
    fieldwork = FieldworkFlow(PanelService())
    study = StudyFlow(holder, fieldwork)
    registry = Registry([fieldwork, study], allow_async_handlers=True)
    cache = open_blob_cache(BlobCacheConfig(tempfile.mkdtemp(prefix="fieldwork-blobs-"), 1 << 28))
    client = AsyncClient(registry, cache, ClientOptions(server_address=server))
    holder.client = client
    return App(client, fieldwork, study, registry, cache), registry


async def run_worker(server: str | None = None) -> None:
    server = server or os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")
    app, registry = build(server)
    worker = AsyncWorker(
        registry, app.cache,
        WorkerOptions(server_address=server, pull=PullWorkerOptions(max_concurrent_tasks=64)),
    )
    task = asyncio.create_task(worker.start())
    try:
        await worker.wait_pull_registered(timeout=30)
        print("worker ready", flush=True)
        await task
    finally:
        await worker.close()
        await app.close()


# ---- user actions -------------------------------------------------------------------

def validate_study(req: StudyRequest) -> None:
    if req.kind not in ("full", "quick"):
        raise ValueError("kind must be full or quick")
    if not 2 <= len(req.panels) <= 500:
        raise ValueError("a study has 2 to 500 panels")
    if len(set(req.panels)) != len(req.panels):
        raise ValueError("panels must be distinct")


async def start_study(app: App, req: StudyRequest) -> str:
    validate_study(req)
    return await app.client.start_flow(
        app.study, study_flow_id(req.study_number), req,
        StartFlowOptions(request_id=f"study:{req.study_number}", ignore_already_started=True),
    )


async def get_report(app: App, study_number: str):
    values = await app.client.get_attributes(study_flow_id(study_number), REPORT)
    return values.get(REPORT)


async def start_direct(app: App, number: str, panel_id: str, questionnaire: str):
    return await start_fieldwork(app.client, app.fieldwork, FieldworkRequest(number, panel_id, questionnaire))


async def main_async(args: argparse.Namespace) -> None:
    if args.cmd == "worker":
        await run_worker()
        return
    app, _ = build()
    try:
        if args.cmd == "start-study":
            req = StudyRequest(args.study, args.questionnaire, args.kind, args.panels)
            print(await start_study(app, req))
        elif args.cmd == "report":
            print(json.dumps(asdict(await get_report(app, args.study)), indent=2))
        elif args.cmd == "start-fieldwork":
            print(await start_direct(app, args.number, args.panel, args.questionnaire))
        elif args.cmd == "retry-fieldwork":
            print(await retry_fieldwork(app.client, app.fieldwork, args.number))
        elif args.cmd == "stop-fieldwork":
            print(await request_stop(app.client, app.fieldwork, args.number))
        elif args.cmd == "fieldwork":
            print(await read_fieldwork(app.client, args.number))
    finally:
        await app.close()


def main() -> None:
    p = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    s = sub.add_parser("start-study")
    s.add_argument("study"); s.add_argument("questionnaire"); s.add_argument("kind")
    s.add_argument("panels", nargs="+")
    sub.add_parser("report").add_argument("study")
    s = sub.add_parser("start-fieldwork")
    s.add_argument("number"); s.add_argument("panel"); s.add_argument("questionnaire")
    for c in ("retry-fieldwork", "stop-fieldwork", "fieldwork"):
        sub.add_parser(c).add_argument("number")
    asyncio.run(main_async(p.parse_args()))


if __name__ == "__main__":
    main()
