"""Minimal controller: runs the Worker and triggers/reads everything over the Dex Client.

  fieldwork-controller worker
  fieldwork-controller start-study 1001 "Q-brand" quick north south east west
  fieldwork-controller report 1001
  fieldwork-controller start-fieldwork FW-1001-north north "Q-brand"
  fieldwork-controller stop-fieldwork FW-1001-north
  fieldwork-controller get-fieldwork FW-1001-north
"""
import argparse
import asyncio
import dataclasses
import json
import sys

from dex import FlowNotFoundError

from .app import App
from .fieldwork_flow import FW_REQUEST, FW_RESULT, FieldworkRequest, fieldwork_start_options
from .study_flow import STUDY_STATE, StudyRequest, build_report


def _json(obj) -> str:
    return json.dumps(dataclasses.asdict(obj) if dataclasses.is_dataclass(obj) else obj, indent=2)


async def start_study(app: App, number: str, questionnaire: str, kind: str, panels: list[str]) -> dict:
    if kind not in ("full", "quick"):
        raise ValueError("kind must be full or quick")
    if not 2 <= len(panels) <= 500 or len(set(panels)) != len(panels):
        raise ValueError("a study needs 2 to 500 distinct panels")
    request = StudyRequest(number, questionnaire, kind, panels)
    from dex import StartFlowOptions
    run_id = await app.client.start_flow(
        app.study, f"study-{number}", request,
        StartFlowOptions(request_id=f"start-study:{number}", ignore_already_started=True),
    )
    return {"study_flow_id": f"study-{number}", "run_id": run_id}


async def read_report(app: App, number: str) -> dict:
    values = await app.client.get_attributes(f"study-{number}", STUDY_STATE)
    state = values.get(STUDY_STATE)
    if state is None:
        return {"study_number": number, "status": "starting"}
    return dataclasses.asdict(build_report(state))


async def start_fieldwork(app: App, number: str, panel_id: str, questionnaire: str) -> dict:
    """Direct start by another team. A running number is not replaced (already-started error)."""
    import uuid
    details = FieldworkRequest(number, panel_id, questionnaire)
    opts = fieldwork_start_options(f"direct:{uuid.uuid4()}").with_attribute(FW_REQUEST, details)
    run_id = await app.client.start_flow(app.fieldwork, number, details, opts)
    return {"fieldwork_number": number, "run_id": run_id}


async def stop_fieldwork(app: App, number: str) -> str:
    return await app.client.invoke_rpc(app.fieldwork.stop_fieldwork, number)


async def get_fieldwork(app: App, number: str) -> dict:
    try:
        info = await app.client.describe_flow(number)
    except FlowNotFoundError:
        return {"fieldwork_number": number, "status": "not found"}
    values = await app.client.get_attributes(number, FW_REQUEST, FW_RESULT, run_id=info.run_id)
    result = values.get(FW_RESULT)
    return {"fieldwork_number": number, "run_id": info.run_id, "job_status": info.status.value,
            "request": dataclasses.asdict(values.get(FW_REQUEST)) if values.get(FW_REQUEST) else None,
            "result": dataclasses.asdict(result) if result else None}


async def amain(argv: list[str]) -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--dex-address", default=None)
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    s = sub.add_parser("start-study")
    s.add_argument("number"); s.add_argument("questionnaire"); s.add_argument("kind"); s.add_argument("panels", nargs="+")
    s = sub.add_parser("report"); s.add_argument("number")
    s = sub.add_parser("start-fieldwork")
    s.add_argument("number"); s.add_argument("panel_id"); s.add_argument("questionnaire")
    for name in ("stop-fieldwork", "get-fieldwork"):
        s = sub.add_parser(name); s.add_argument("number")
    a = p.parse_args(argv)
    app = App(a.dex_address)
    try:
        if a.cmd == "worker":
            await app.run_worker()
        elif a.cmd == "start-study":
            print(_json(await start_study(app, a.number, a.questionnaire, a.kind, a.panels)))
        elif a.cmd == "report":
            print(_json(await read_report(app, a.number)))
        elif a.cmd == "start-fieldwork":
            print(_json(await start_fieldwork(app, a.number, a.panel_id, a.questionnaire)))
        elif a.cmd == "stop-fieldwork":
            print(await stop_fieldwork(app, a.number))
        elif a.cmd == "get-fieldwork":
            print(_json(await get_fieldwork(app, a.number)))
    finally:
        await app.close()


def main() -> None:
    try:
        asyncio.run(amain(sys.argv[1:]))
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()
