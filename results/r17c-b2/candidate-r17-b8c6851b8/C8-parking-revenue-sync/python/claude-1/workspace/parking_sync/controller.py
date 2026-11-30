"""Minimal controller: start an agreement, trigger every operator action, read state.

CLI:  python -m parking_sync.controller start AGREEMENT_ID TOTAL [INTERVAL_SECONDS]
      ... now|skip-next|status AGREEMENT_ID
      ... retry|skip AGREEMENT_ID EXPORT_NUMBER
"""
from __future__ import annotations

import asyncio
import json
import sys
from dataclasses import asdict

from dex import AsyncClient, ClientOptions, StartFlowOptions

from .app import FLOW, new_cache, new_registry, server_address
from .flow import SYNC_STATE, AgreementInput, DEFAULT_INTERVAL_SECONDS, SyncState


class Controller:
    def __init__(self) -> None:
        self._cache = new_cache()
        self.client = AsyncClient(new_registry(), self._cache, ClientOptions(server_address=server_address()))

    async def close(self) -> None:
        await self.client.close()
        self._cache.close()

    async def start(self, agreement_id: str, total_exports: int,
                    interval_seconds: int = DEFAULT_INTERVAL_SECONDS) -> str:
        """Start an agreement; the Flow ID is the agreement ID. Idempotent per agreement."""
        state = SyncState(agreement_id=agreement_id, total_exports=total_exports,
                          interval_seconds=interval_seconds)
        options = (StartFlowOptions()
                   .with_attribute(SYNC_STATE, state))
        return await self.client.start_flow(
            FLOW, agreement_id, AgreementInput(agreement_id, total_exports, interval_seconds), options)

    async def export_now(self, agreement_id: str) -> str:
        return await self._call(FLOW.export_now, agreement_id)

    async def skip_next_export(self, agreement_id: str) -> str:
        return await self._call(FLOW.skip_next_export, agreement_id)

    async def retry_failed_export(self, agreement_id: str, export_number: int) -> str:
        return await self._call(FLOW.retry_failed_export, agreement_id, export_number)

    async def skip_failed_export(self, agreement_id: str, export_number: int) -> str:
        return await self._call(FLOW.skip_failed_export, agreement_id, export_number)

    async def _call(self, method, agreement_id: str, *args):
        return await self.client.invoke_rpc(method, agreement_id, *args)

    async def status(self, agreement_id: str) -> dict:
        values = await self.client.get_attributes(agreement_id, SYNC_STATE)
        s = values.get(SYNC_STATE)
        if s is None:
            raise LookupError(f"no agreement {agreement_id}")
        return {
            "agreement_id": s.agreement_id,
            "total_exports": s.total_exports,
            "exports_done": s.exports_done,
            "booked": s.booked,
            "skipped": s.skipped,
            "in_flight": list(s.in_flight),
            "failed_awaiting_decision": [asdict(f) for f in s.failed],
            "all_exports_issued": s.scheduler_finished,
            "finished": s.finished,
        }


async def _main(argv: list[str]) -> None:
    cmd, rest = argv[0], argv[1:]
    c = Controller()
    try:
        if cmd == "start":
            out = await c.start(rest[0], int(rest[1]), int(rest[2]) if len(rest) > 2 else DEFAULT_INTERVAL_SECONDS)
        elif cmd == "now":
            out = await c.export_now(rest[0])
        elif cmd == "skip-next":
            out = await c.skip_next_export(rest[0])
        elif cmd == "retry":
            out = await c.retry_failed_export(rest[0], int(rest[1]))
        elif cmd == "skip":
            out = await c.skip_failed_export(rest[0], int(rest[1]))
        elif cmd == "status":
            out = await c.status(rest[0])
        else:
            raise SystemExit(__doc__)
        print(json.dumps(out, default=str, indent=2))
    finally:
        await c.close()


def main() -> None:
    asyncio.run(_main(sys.argv[1:]))


if __name__ == "__main__":
    main()
