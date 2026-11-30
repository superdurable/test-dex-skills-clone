"""Minimal controller: starts the process and exposes every user action and the state read.

Actions: start_session, send_sheets, session_state.  CLI: see `--help`.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import uuid
from dataclasses import asdict, dataclass
from datetime import timedelta

import grpc

from dex import (
    DexServiceError, FlowAlreadyStartedError, FlowClosingError,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, RPCInvokeOptions, StartFlowOptions,
)

from .app import MarkingApp
from .flows import OPENED, Counts, SendResult, SessionStart, Sheet, SheetBurst


@dataclass(frozen=True)
class SendOutcome:
    status: str  # "accepted" | "partial_full" | "full" | "session_ended" | "unknown_session"
    accepted: int = 0
    # Sheets from index `accepted` on were not taken; send them again later when status is *full*.


@dataclass(frozen=True)
class SessionState:
    session_number: str
    status: str  # running | completed | failed | ...
    graded: int
    grading: int
    waiting: int
    failed: int = 0


class MarkingController:
    def __init__(self, app: MarkingApp) -> None:
        self.app = app

    async def start_worker(self) -> None:
        await self.app.start_worker()

    async def close(self) -> None:
        await self.app.close()

    async def start_session(self, session_number: str, sheets: list[Sheet], request_id: str | None = None) -> bool:
        """Open a session with its first batch. False if the number was already used.

        Pass a stable request_id to retry one logical open safely (returns True again)."""
        try:
            await self.app.client.start_flow(
                self.app.session_flow, session_number, SessionStart(session_number, sheets),
                StartFlowOptions(request_id=request_id or uuid.uuid4().hex, ignore_already_started=True),
            )
        except FlowAlreadyStartedError:
            return False
        # Return once the first batch is queued, so stations can send right away.
        for _ in range(100):
            try:
                v = await self.app.client.get_attributes(session_number, OPENED)
            except (FlowNotFoundError, FlowNotActiveOrNotFoundError):
                break
            if v.get(OPENED) or (await self.app.client.describe_flow(session_number)).status.value != "running":
                break
            await asyncio.sleep(0.1)
        return True

    async def send_sheets(self, session_number: str, sheets: list[Sheet], burst_id: str | None = None) -> SendOutcome:
        """A station sends a burst. Stable burst_id makes a re-send of the same burst safe."""
        burst_id = burst_id or uuid.uuid4().hex
        options = RPCInvokeOptions(request_id=f"{burst_id}")
        for attempt in range(4):
            try:
                r: SendResult = await self.app.client.invoke_rpc(
                    self.app.session_flow.send_sheets, session_number, SheetBurst(burst_id, sheets), options=options)
            except (FlowNotActiveOrNotFoundError, FlowClosingError):
                return SendOutcome("session_ended")
            except FlowNotFoundError:
                return SendOutcome("unknown_session")
            except DexServiceError as e:
                if e.code == grpc.StatusCode.RESOURCE_EXHAUSTED:
                    # A concurrent burst filled the channel: nothing of this call committed.
                    options = RPCInvokeOptions(request_id=f"{burst_id}-r{attempt + 1}")
                    await asyncio.sleep(0.05 * (attempt + 1))
                    continue
                raise
            if r.full:
                return SendOutcome("partial_full" if r.accepted else "full", r.accepted)
            return SendOutcome("accepted", r.accepted)
        return SendOutcome("full", 0)

    async def session_state(self, session_number: str) -> SessionState | None:
        try:
            info = await self.app.client.describe_flow(session_number)
        except FlowNotFoundError:
            return None
        c: Counts = await self.app.client.invoke_rpc(self.app.session_flow.get_counts, session_number, None)
        return SessionState(session_number, info.status.value, c.graded, c.grading, c.waiting, c.failed)


def _sheets(spec: str) -> list[Sheet]:
    """'SH-1:C-1,SH-2:C-2' or 'N' (generates N sheets)."""
    if spec.isdigit():
        tag = uuid.uuid4().hex[:6]
        return [Sheet(f"SH-{tag}-{i}", f"C-{i}") for i in range(int(spec))]
    return [Sheet(*p.split(":", 1)) for p in spec.split(",") if p]


async def _amain() -> None:
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--address", default=os.environ.get("DEX_ADDRESS", "127.0.0.1:8801"))
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve", help="run the Worker (the process) until interrupted")
    s = sub.add_parser("start-session"); s.add_argument("session"); s.add_argument("sheets")
    s = sub.add_parser("send"); s.add_argument("session"); s.add_argument("sheets")
    s = sub.add_parser("status"); s.add_argument("session")
    args = p.parse_args()
    app = MarkingApp(args.address)
    ctl = MarkingController(app)
    try:
        if args.cmd == "serve":
            await ctl.start_worker()
            print("worker ready", flush=True)
            await asyncio.Event().wait()
        elif args.cmd == "start-session":
            print(await ctl.start_session(args.session, _sheets(args.sheets)))
        elif args.cmd == "send":
            print(json.dumps(asdict(await ctl.send_sheets(args.session, _sheets(args.sheets)))))
        elif args.cmd == "status":
            st = await ctl.session_state(args.session)
            print(json.dumps(asdict(st) if st else None))
    finally:
        await ctl.close()


if __name__ == "__main__":
    asyncio.run(_amain())
