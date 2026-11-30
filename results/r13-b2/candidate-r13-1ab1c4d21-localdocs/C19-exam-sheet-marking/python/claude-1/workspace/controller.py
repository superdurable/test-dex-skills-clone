#!/usr/bin/env python3
"""Minimal controller: starts the worker process, triggers every user action, reads state.

  controller.py worker                          run the Dex worker in the foreground
  controller.py start-session S [ID:CAND ...]   start session S with its first batch
  controller.py send S ID CAND                  a scanning station sends one sheet
  controller.py status S                        graded / being graded / waiting counts
  controller.py sheet S ID                      one sheet's grading job (by grading number)
  controller.py regrade S ID                    marker regrades a sheet (job must be idle)

The Dex server address comes from --server or DEX_SERVER_ADDRESS (default localhost:8801).
"""
import argparse
import asyncio
import json
import os
import random
import subprocess
import sys
import time
import uuid
from dataclasses import asdict, dataclass

from dex import (
    BlobCacheConfig, Client, ClientOptions, FlowAlreadyStartedError, FlowClosingError,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus, IdReusePolicy,
    RpcLockConflictError, StartFlowOptions, open_blob_cache,
)

from marking.app import build_flows, build_registry, run_worker
from marking.grade_flow import OUTCOME, REQUEST
from marking.models import (
    MAX_WAITING, Admitted, GradeRequest, Sheet, SessionStart, grading_number,
    session_flow_id, sheet_key,
)
from marking.session_flow import (
    ADMITTED, FAILED, GRADED, GRADING, SESSION, WAITING,
)


@dataclass
class SheetReply:
    result: str   # accepted | duplicate | full (send again later) | session_ended


class MarkingController:
    def __init__(self, server_address: str | None = None):
        self.server = server_address or os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801")
        self.deps = build_flows()
        self.cache = open_blob_cache(BlobCacheConfig(".dex-blob-cache-controller", 1 << 28))
        self.client = Client(build_registry(self.deps), self.cache,
                             ClientOptions(server_address=self.server))

    def close(self) -> None:
        self.client.close()
        self.cache.close()

    # -- process -------------------------------------------------------
    def launch_worker(self) -> subprocess.Popen:
        """Start the worker process; the caller owns (and records) its PID."""
        return subprocess.Popen(
            [sys.executable, os.path.abspath(__file__), "--server", self.server, "worker"])

    # -- user actions --------------------------------------------------
    def start_session(self, session: str, sheets: list[Sheet]) -> list[Sheet]:
        """Open a session with its first batch. Returns the sheets that did not fit
        (batch beyond 2000): the stations must send those again later."""
        seen, batch = set(), []
        for s in sheets:
            if s.sheet_id not in seen:
                seen.add(s.sheet_id)
                batch.append(s)
        overflow, batch = batch[MAX_WAITING:], batch[:MAX_WAITING]
        opts = (StartFlowOptions(request_id=f"start:{session}", ignore_already_started=True,
                                 id_reuse_policy=IdReusePolicy.DISALLOW)
                .with_attribute(SESSION, session)
                .with_attribute(WAITING, len(batch)))
        for s in batch:
            opts = opts.with_attribute(ADMITTED, sheet_key(s.sheet_id), Admitted(s.candidate_number))
        self.client.start_flow(self.deps.session_flow, session_flow_id(session),
                               SessionStart(session, batch), opts)
        return overflow

    def send_sheet(self, session: str, sheet: Sheet, attempts: int = 12) -> SheetReply:
        fid = session_flow_id(session)
        for i in range(attempts):
            try:
                res = self.client.invoke_rpc(
                    self.deps.session_flow.submit_sheet, fid, sheet,
                    options=self._load(sheet))
                return SheetReply(res.status)
            except RpcLockConflictError:
                time.sleep(min(0.05 * 2 ** i, 1.0) * (0.5 + random.random()))
            except (FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError):
                return SheetReply("session_ended")
        return SheetReply("full")   # busy: station sends again later

    def send_burst(self, session: str, sheets: list[Sheet]) -> dict[str, list[str]]:
        out: dict[str, list[str]] = {}
        for s in sheets:
            out.setdefault(self.send_sheet(session, s).result, []).append(s.sheet_id)
        return out

    @staticmethod
    def _load(sheet: Sheet):
        from dex import RPCInvokeOptions
        return RPCInvokeOptions(load_attribute_map_instances=(ADMITTED.load(sheet_key(sheet.sheet_id)),))

    def regrade(self, session: str, sheet_id: str, candidate: str | None = None) -> str:
        """A marker regrades a sheet by its grading number (new run of its own job)."""
        gid = grading_number(session, sheet_id)
        old = self.client.get_attributes(gid, REQUEST).get(REQUEST)
        req = old or GradeRequest(session_flow_id(session), session, sheet_id, candidate or "")
        opts = (StartFlowOptions(request_id=f"regrade:{uuid.uuid4()}",
                                 ignore_already_started=True,
                                 id_reuse_policy=IdReusePolicy.ALLOW_IF_NOT_RUNNING)
                .with_attribute(REQUEST, req))
        return self.client.start_flow(self.deps.grade_flow, gid, req, opts)

    # -- reads ---------------------------------------------------------
    def session_status(self, session: str) -> dict:
        fid = session_flow_id(session)
        info = self.client.describe_flow(fid)
        v = self.client.get_attributes(fid, WAITING, GRADING, GRADED, FAILED)
        return {
            "session": session,
            "state": "open" if info.status is FlowStatus.RUNNING else "ended",
            "graded": v.get(GRADED, 0),
            "being_graded": v.get(GRADING, 0),
            "waiting": v.get(WAITING, 0),
            "failed": v.get(FAILED, 0),
        }

    def sheet_status(self, session: str, sheet_id: str) -> dict:
        gid = grading_number(session, sheet_id)
        info = self.client.describe_flow(gid)
        out = self.client.get_attributes(gid, OUTCOME).get(OUTCOME)
        return {"grading_number": gid, "job": info.status.value,
                "outcome": asdict(out) if out else None}

    def wait_session_ended(self, session: str, timeout: float = 600) -> dict:
        end = time.time() + timeout
        while time.time() < end:
            st = self.session_status(session)
            if st["state"] == "ended":
                return st
            time.sleep(1)
        raise TimeoutError(session)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--server", default=os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801"))
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("worker")
    p = sub.add_parser("start-session"); p.add_argument("session"); p.add_argument("sheets", nargs="*")
    p = sub.add_parser("send"); p.add_argument("session"); p.add_argument("sheet_id"); p.add_argument("candidate")
    p = sub.add_parser("status"); p.add_argument("session")
    p = sub.add_parser("sheet"); p.add_argument("session"); p.add_argument("sheet_id")
    p = sub.add_parser("regrade"); p.add_argument("session"); p.add_argument("sheet_id")
    a = ap.parse_args()
    if a.cmd == "worker":
        asyncio.run(run_worker(a.server))
        return
    c = MarkingController(a.server)
    try:
        if a.cmd == "start-session":
            sheets = [Sheet(*x.split(":", 1)) for x in a.sheets]
            print(json.dumps({"overflow": [s.sheet_id for s in c.start_session(a.session, sheets)]}))
        elif a.cmd == "send":
            print(json.dumps(asdict(c.send_sheet(a.session, Sheet(a.sheet_id, a.candidate)))))
        elif a.cmd == "status":
            print(json.dumps(c.session_status(a.session)))
        elif a.cmd == "sheet":
            print(json.dumps(c.sheet_status(a.session, a.sheet_id)))
        elif a.cmd == "regrade":
            print(c.regrade(a.session, a.sheet_id))
    finally:
        c.close()


if __name__ == "__main__":
    main()
