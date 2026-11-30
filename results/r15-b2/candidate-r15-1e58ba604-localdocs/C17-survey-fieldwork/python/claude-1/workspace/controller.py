"""Minimal controller: starts the processes, triggers every user action, reads state.

Library use:   async with running_app(with_worker=False) as deps: Controller(deps).start_study(...)
CLI use:       python controller.py <command> ...   (see --help). Needs a running Worker (worker_main.py).
"""
from __future__ import annotations

import argparse
import asyncio
import dataclasses
import json
import uuid
from datetime import timedelta

from dex import FlowClosingError, FlowNotActiveOrNotFoundError

from fieldwork_app.common import MAX_PANELS, fieldwork_number, study_flow_id
from fieldwork_app.fieldwork import (
    DETAIL, PANEL_ID, QUESTIONNAIRE, RESPONSE_COUNT, STATUS, FieldworkInput,
    fieldwork_start_options,
)
from fieldwork_app.study import PROGRESS, RECORDS, REPORT, StudyInput
from fieldwork_app.wiring import running_app


class Controller:
    def __init__(self, deps) -> None:
        self.deps = deps
        self.client = deps.client

    # ---- studies -------------------------------------------------------------------------
    async def start_study(self, study_number: str, questionnaire: str, kind: str, panels: list[str],
                          request_id: str | None = None) -> str:
        if kind not in ("full", "quick"):
            raise ValueError("kind must be 'full' or 'quick'")
        if not 2 <= len(panels) <= MAX_PANELS or len(set(panels)) != len(panels):
            raise ValueError(f"a study needs 2 to {MAX_PANELS} distinct panels")
        from dex import StartFlowOptions
        # A repeated start of the same study number with the same request id is a no-op.
        opts = StartFlowOptions(request_id=request_id or f"start-study:{study_number}",
                                ignore_already_started=True)
        return await self.client.start_flow(self.deps.study_flow, study_flow_id(study_number),
                                            StudyInput(study_number, questionnaire, kind, list(panels)), opts)

    async def get_study(self, study_number: str) -> dict:
        """Progress, per-panel state and (once closed) the report researchers read."""
        fid = study_flow_id(study_number)
        info = await self.client.describe_flow(fid)
        vals = await self.client.get_attributes(fid, PROGRESS, RECORDS, REPORT)
        return _plain({"study_number": study_number, "flow_status": info.status.value,
                       "progress": vals.get(PROGRESS), "panels": vals.get(RECORDS), "report": vals.get(REPORT)})

    async def get_report(self, study_number: str) -> dict | None:
        vals = await self.client.get_attributes(study_flow_id(study_number), REPORT)
        return _plain(vals.get(REPORT))

    async def wait_for_study(self, study_number: str, timeout_s: float = 600) -> dict | None:
        await self.client.wait_for_flow(study_flow_id(study_number), timedelta(seconds=timeout_s))
        return await self.get_report(study_number)

    # ---- fieldwork (own tracked job, usable without a study) -------------------------------
    async def start_fieldwork(self, number: str, panel_id: str, questionnaire: str,
                              request_id: str | None = None) -> str:
        """Start (or restart, once the previous run ended) fieldwork directly. Pass the same
        request_id to repeat one logical start safely; omit it for a deliberate new start."""
        fw = FieldworkInput(number, panel_id, questionnaire, "")
        return await self.client.start_flow(self.deps.fieldwork_flow, number, fw,
                                            fieldwork_start_options(fw, request_id or f"start:{uuid.uuid4()}"))

    async def retry_fieldwork(self, number: str) -> str:
        """Start the same fieldwork again after it ended (reads panel and questionnaire from it)."""
        vals = await self.client.get_attributes(number, PANEL_ID, QUESTIONNAIRE)
        return await self.start_fieldwork(number, vals.get(PANEL_ID, ""), vals.get(QUESTIONNAIRE, ""))

    async def stop_fieldwork(self, number: str) -> str:
        try:
            await self.client.invoke_rpc(self.deps.fieldwork_flow.stop_fieldwork, number, "stopped by user")
            return "stop requested"
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            return "not running (already ended or unknown)"

    async def get_fieldwork(self, number: str) -> dict:
        info = await self.client.describe_flow(number)
        v = await self.client.get_attributes(number, PANEL_ID, QUESTIONNAIRE, STATUS, RESPONSE_COUNT, DETAIL)
        return _plain({"fieldwork_number": number, "flow_status": info.status.value, "run_id": info.run_id,
                       "panel_id": v.get(PANEL_ID), "questionnaire": v.get(QUESTIONNAIRE),
                       "status": v.get(STATUS), "response_count": v.get(RESPONSE_COUNT, 0),
                       "detail": v.get(DETAIL, "")})


def _plain(o):
    if dataclasses.is_dataclass(o) and not isinstance(o, type):
        return {k: _plain(v) for k, v in dataclasses.asdict(o).items()}
    if isinstance(o, list):
        return [_plain(x) for x in o]
    if isinstance(o, dict):
        return {k: _plain(v) for k, v in o.items()}
    return o


async def _main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(description=__doc__)
    sub = p.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("start-study"); s.add_argument("study"); s.add_argument("questionnaire")
    s.add_argument("kind", choices=["full", "quick"]); s.add_argument("panels", nargs="+")
    for name in ("get-study", "study-report"):
        sub.add_parser(name).add_argument("study")
    w = sub.add_parser("wait-study"); w.add_argument("study"); w.add_argument("--timeout", type=float, default=600)
    f = sub.add_parser("start-fieldwork"); f.add_argument("number"); f.add_argument("panel"); f.add_argument("questionnaire")
    for name in ("retry-fieldwork", "stop-fieldwork", "get-fieldwork"):
        sub.add_parser(name).add_argument("number")
    a = p.parse_args(argv)
    async with running_app(with_worker=False) as deps:
        c = Controller(deps)
        match a.cmd:
            case "start-study": out = await c.start_study(a.study, a.questionnaire, a.kind, a.panels)
            case "get-study": out = await c.get_study(a.study)
            case "study-report": out = await c.get_report(a.study)
            case "wait-study": out = await c.wait_for_study(a.study, a.timeout)
            case "start-fieldwork": out = await c.start_fieldwork(a.number, a.panel, a.questionnaire)
            case "retry-fieldwork": out = await c.retry_fieldwork(a.number)
            case "stop-fieldwork": out = await c.stop_fieldwork(a.number)
            case "get-fieldwork": out = await c.get_fieldwork(a.number)
        print(json.dumps(out, indent=2))


if __name__ == "__main__":
    asyncio.run(_main())
