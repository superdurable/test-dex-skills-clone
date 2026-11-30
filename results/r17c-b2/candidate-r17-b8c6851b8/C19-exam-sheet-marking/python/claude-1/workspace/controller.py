"""Minimal controller: starts a session, sends sheets, reads session state.

Usage:
  python controller.py start SESSION [sheet_id:candidate ...]
  python controller.py send SESSION SHEET_ID CANDIDATE
  python controller.py status SESSION
The Worker (`python -m marking.app`) must be running.
"""
from __future__ import annotations

import asyncio
import sys
from dataclasses import dataclass

from dex import (
    AsyncClient, BlobCacheConfig, ClientOptions, FlowAlreadyStartedError, FlowClosingError,
    FlowNotActiveOrNotFoundError, FlowNotFoundError, FlowStatus, RPCInvokeOptions,
    RpcLockConflictError, StartFlowOptions, open_blob_cache,
)

from marking.app import BLOB_DIR, SERVER_ADDRESS, build_registry
from marking.flows import (
    ADMITTED, COUNTERS, MAX_WAITING, SESSION_FLOW, Counters, SessionStart, Sheet,
    session_flow_id, sheet_key,
)


@dataclass(frozen=True)
class SessionState:
    session_number: str
    open: bool
    graded: int
    grading: int
    waiting: int
    failed: int  # sheets whose grading job closed without a score


class MarkingController:
    def __init__(self) -> None:
        self._cache = open_blob_cache(BlobCacheConfig(BLOB_DIR + "-controller", 1 << 28))
        self._client = AsyncClient(build_registry(), self._cache, ClientOptions(server_address=SERVER_ADDRESS))

    async def close(self) -> None:
        await self._client.close()
        self._cache.close()

    async def start_session(self, session_number: str, first_batch: list[Sheet]) -> str:
        """Returns 'started', 'already_started', or raises ValueError for an oversized batch."""
        unique = list({s.sheet_id: s for s in first_batch}.values())
        if len(unique) > MAX_WAITING:
            raise ValueError(f"first batch exceeds the {MAX_WAITING} waiting sheets a session keeps")
        try:
            await self._client.start_flow(
                SESSION_FLOW, session_flow_id(session_number), SessionStart(session_number, unique),
                StartFlowOptions(request_id=f"open-{session_number}", ignore_already_started=True),
            )
        except FlowAlreadyStartedError:
            return "already_started"
        return "started"

    async def send_sheet(self, session_number: str, sheet: Sheet) -> str:
        """'accepted' | 'duplicate' | 'full' (send again later) | 'session_ended' | 'unknown_session'."""
        flow_id = session_flow_id(session_number)
        try:
            result = await self._client.invoke_rpc(
                SESSION_FLOW.submit_sheet, flow_id, sheet,
                options=RPCInvokeOptions(load_attribute_map_instances=(ADMITTED.load(sheet_key(sheet.sheet_id)),)),
            )
        except RpcLockConflictError:
            return "full"  # session busy: station sends again later
        except (FlowNotActiveOrNotFoundError, FlowClosingError, FlowNotFoundError):
            try:
                await self._client.describe_flow(flow_id)
            except FlowNotFoundError:
                return "unknown_session"
            return "session_ended"
        return result.outcome

    async def session_state(self, session_number: str) -> SessionState:
        flow_id = session_flow_id(session_number)
        info = await self._client.describe_flow(flow_id)
        values = await self._client.get_attributes(flow_id, COUNTERS)
        c = values.get(COUNTERS) or Counters()
        return SessionState(
            session_number, info.status is FlowStatus.RUNNING, c.graded, c.grading, c.waiting, c.failed
        )


async def _main(argv: list[str]) -> None:
    controller = MarkingController()
    try:
        cmd = argv[0]
        if cmd == "start":
            sheets = [Sheet(*a.split(":", 1)) for a in argv[2:]]
            print(await controller.start_session(argv[1], sheets))
        elif cmd == "send":
            print(await controller.send_sheet(argv[1], Sheet(argv[2], argv[3])))
        elif cmd == "status":
            print(await controller.session_state(argv[1]))
        else:
            print(__doc__)
    finally:
        await controller.close()


if __name__ == "__main__":
    asyncio.run(_main(sys.argv[1:]))
