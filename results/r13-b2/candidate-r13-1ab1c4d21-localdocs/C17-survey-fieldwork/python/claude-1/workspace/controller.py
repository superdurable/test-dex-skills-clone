"""Minimal controller.

  python controller.py --address HOST:PORT worker
  python controller.py --address HOST:PORT start-study STUDY QUESTIONNAIRE full|quick PANEL [PANEL ...]
  python controller.py ... report STUDY            (study state + report)
  python controller.py ... start-fieldwork FW PANEL QUESTIONNAIRE   (start/retry/reopen one fieldwork)
  python controller.py ... fieldwork FW            (fieldwork state)
  python controller.py ... stop-fieldwork FW
Worker and actions use the same code; actions need a running worker (RPCs run there).
"""
import argparse
import asyncio
import dataclasses
import json
import uuid

from dex import FlowAlreadyStartedError, StartFlowOptions, DexServiceError

from app.flows import (ENDED, JOB, OUTCOME, REPORT, STOPPED, STUDY_STATUS, FieldworkJob,
                       StudyInput, fieldwork_start_options)
from app.wiring import App


def show(x) -> None:
    print(json.dumps(x, indent=2, default=lambda o: dataclasses.asdict(o) if dataclasses.is_dataclass(o) else str(o)))


async def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--address", default="127.0.0.1:8801")
    ap.add_argument("--cache-dir", default=".local/cache")
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    s = sub.add_parser("start-study")
    s.add_argument("study"); s.add_argument("questionnaire"); s.add_argument("kind"); s.add_argument("panels", nargs="+")
    sub.add_parser("report").add_argument("study")
    s = sub.add_parser("start-fieldwork")
    s.add_argument("fw"); s.add_argument("panel"); s.add_argument("questionnaire")
    sub.add_parser("fieldwork").add_argument("fw")
    sub.add_parser("stop-fieldwork").add_argument("fw")
    a = ap.parse_args()
    app = App(a.address, a.cache_dir)
    if a.cmd == "worker":
        await app.run_worker()
        return
    c = app.client
    try:
        if a.cmd == "start-study":
            study = StudyInput(a.study, a.questionnaire, a.kind, a.panels)
            if not 2 <= len(a.panels) <= 500 or a.kind not in ("full", "quick"):
                raise SystemExit("need 2-500 panels and kind full|quick")
            opts = StartFlowOptions(request_id=f"study:{a.study}", ignore_already_started=True
                                    ).with_attribute(STUDY_STATUS, "running")
            show({"run_id": await c.start_flow(app.study, a.study, study, opts)})
        elif a.cmd == "report":
            v = await c.get_attributes(a.study, STUDY_STATUS, ENDED, STOPPED, REPORT)
            show({"status": v.get(STUDY_STATUS), "ended_so_far": v.get(ENDED), "stopped": v.get(STOPPED),
                  "report": v.get(REPORT)})
        elif a.cmd == "start-fieldwork":
            job = FieldworkJob(a.fw, a.panel, a.questionnaire)
            try:
                show({"run_id": await c.start_flow(app.fieldwork, a.fw, job,
                                                   fieldwork_start_options(job, f"manual:{uuid.uuid4()}"))})
            except FlowAlreadyStartedError:
                show({"joined_running": a.fw})
        elif a.cmd == "fieldwork":
            v = await c.get_attributes(a.fw, JOB, OUTCOME)
            show({"job": v.get(JOB), "outcome": v.get(OUTCOME) or "running"})
        elif a.cmd == "stop-fieldwork":
            try:
                show({"stop_requested": await c.invoke_rpc(app.fieldwork.stop_fieldwork, a.fw)})
            except DexServiceError as e:
                show({"not_active": str(e)})
    finally:
        await app.close()


asyncio.run(main())
