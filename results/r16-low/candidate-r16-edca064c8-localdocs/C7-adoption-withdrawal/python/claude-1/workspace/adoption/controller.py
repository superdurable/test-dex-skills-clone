"""Minimal controller: starts applications, triggers every user action, reads state.

Library use:  async with open_app(run_worker=False) as app: ctl = Controller(app); ...
CLI:          python -m adoption.controller worker            # run the Worker (keep it running)
              python -m adoption.controller submit APP-1 "Ann Lee" "Rex"
              python -m adoption.controller state APP-1
              python -m adoption.controller approve|decline APP-1 [--counselor NAME] [--note TEXT]
              python -m adoption.controller withdraw APP-1
              python -m adoption.controller visit-start VISIT-9 [--application A --applicant X --animal Y]
              python -m adoption.controller visit-state|visit-stop VISIT-9
Environment: DEX_SERVER_ADDRESS (host:port of Dex), DEX_TEST_SERVICES_URL.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import sys
from dataclasses import asdict
from typing import Any

from dex import (
    FlowAlreadyStartedError, FlowClosingError, FlowNotActiveOrNotFoundError, FlowNotFoundError,
    IdReusePolicy, RpcLockConflictError, StartFlowOptions,
)

from adoption import application_flow as af
from adoption import visit_flow as vf
from adoption.app import App, open_app, run_worker_forever


class ApplicationExists(Exception):
    """The application number is already used by a different request."""


class Controller:
    def __init__(self, app: App) -> None:
        self.app = app
        self.client = app.client

    # ---- applications -------------------------------------------------
    async def submit_application(self, application_number: str, applicant: str, animal: str) -> str:
        """Start the application flow. Repeating the same submission is safe. Returns the run ID."""
        request = af.ApplicationRequest(application_number, applicant, animal)
        options = (
            StartFlowOptions(
                request_id=f"submit:{application_number}:{applicant}:{animal}",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
            )
            .with_attribute(af.STATUS, af.VISIT_PENDING)
            .with_attribute(af.APPLICANT, applicant)
            .with_attribute(af.ANIMAL, animal)
            .with_attribute(af.VISIT_NUMBER, af.visit_number_for(application_number))
        )
        try:
            return await self.client.start_flow(
                self.app.application_flow, application_number, request, options)
        except FlowAlreadyStartedError as error:
            raise ApplicationExists(application_number) from error

    async def withdraw(self, application_number: str) -> af.Ack:
        """Applicant withdraws. Retries lock conflicts (the flow briefly holds the status lock)."""
        for attempt in range(8):
            try:
                return await self.client.invoke_rpc(
                    self.app.application_flow.withdraw_application, application_number)
            except RpcLockConflictError:
                await asyncio.sleep(0.1 * 2 ** attempt)
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                return af.Ack((await self.get_state(application_number))["status"], False)
        raise TimeoutError("application is busy; try again")

    async def decide(self, application_number: str, approve: bool,
                     counselor: str = "", note: str = "") -> af.Ack:
        try:
            return await self.client.invoke_rpc(
                self.app.application_flow.submit_decision, application_number,
                af.Decision(approve, counselor, note))
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            return af.Ack((await self.get_state(application_number))["status"], False)

    async def get_state(self, application_number: str) -> dict[str, Any]:
        """Staff view: status plus the visit numbers; works after the application has closed."""
        v = await self.client.get_attributes(
            application_number, af.STATUS, af.APPLICANT, af.ANIMAL, af.VISIT_NUMBER,
            af.VISIT_RUN_ID, af.DECISION_NOTE, af.STOPPED_VISIT_NUMBER)
        info = await self.client.describe_flow(application_number)
        return {
            "application_number": application_number,
            "status": v.get(af.STATUS, ""),
            "applicant": v.get(af.APPLICANT, ""),
            "animal": v.get(af.ANIMAL, ""),
            "visit_number": v.get(af.VISIT_NUMBER, ""),
            "stopped_visit_number": v.get(af.STOPPED_VISIT_NUMBER, ""),
            "note": v.get(af.DECISION_NOTE, ""),
            "flow_status": info.status.value,
        }

    # ---- home visits (their own job: also started directly by partner shelters) --------------
    async def start_home_visit(self, visit_number: str, application_number: str = "",
                               applicant: str = "", animal: str = "",
                               request_id: str | None = None) -> str:
        request = vf.VisitRequest(visit_number, application_number, applicant, animal)
        return await self.client.start_flow(
            self.app.visit_flow, visit_number, request, vf.visit_start_options(request, request_id))

    async def stop_home_visit(self, visit_number: str) -> vf.VisitStopAck:
        try:
            return await self.client.invoke_rpc(self.app.visit_flow.stop_visit, visit_number)
        except (FlowNotActiveOrNotFoundError, FlowClosingError):
            return vf.VisitStopAck(False, (await self.get_visit(visit_number))["result"])

    async def get_visit(self, visit_number: str) -> dict[str, Any]:
        v = await self.client.get_attributes(
            visit_number, vf.VISIT_STATUS, vf.VISIT_RESULT, vf.VISIT_INFO)
        info = await self.client.describe_flow(visit_number)
        return {
            "visit_number": visit_number,
            "status": v.get(vf.VISIT_STATUS, ""),
            "result": v.get(vf.VISIT_RESULT, ""),
            "flow_status": info.status.value,
        }


async def _run(args: argparse.Namespace) -> Any:
    async with open_app(run_worker=False) as app:
        c = Controller(app)
        match args.command:
            case "submit":
                return {"run_id": await c.submit_application(args.application, args.applicant, args.animal)}
            case "state":
                return await c.get_state(args.application)
            case "approve" | "decline":
                return asdict(await c.decide(args.application, args.command == "approve",
                                             args.counselor, args.note))
            case "withdraw":
                return asdict(await c.withdraw(args.application))
            case "visit-start":
                return {"run_id": await c.start_home_visit(
                    args.visit, args.application, args.applicant, args.animal)}
            case "visit-state":
                return await c.get_visit(args.visit)
            case "visit-stop":
                return asdict(await c.stop_home_visit(args.visit))
    raise SystemExit(f"unknown command {args.command}")


def main(argv: list[str] | None = None) -> None:
    p = argparse.ArgumentParser(prog="adoption")
    sub = p.add_subparsers(dest="command", required=True)
    sub.add_parser("worker")
    s = sub.add_parser("submit"); s.add_argument("application"); s.add_argument("applicant"); s.add_argument("animal")
    for name in ("state", "withdraw"):
        s = sub.add_parser(name); s.add_argument("application")
    for name in ("approve", "decline"):
        s = sub.add_parser(name); s.add_argument("application")
        s.add_argument("--counselor", default=""); s.add_argument("--note", default="")
    s = sub.add_parser("visit-start"); s.add_argument("visit")
    s.add_argument("--application", default=""); s.add_argument("--applicant", default=""); s.add_argument("--animal", default="")
    for name in ("visit-state", "visit-stop"):
        s = sub.add_parser(name); s.add_argument("visit")
    args = p.parse_args(argv)
    if args.command == "worker":
        asyncio.run(run_worker_forever())
        return
    json.dump(asyncio.run(_run(args)), sys.stdout, indent=2)
    print()


if __name__ == "__main__":
    main()
