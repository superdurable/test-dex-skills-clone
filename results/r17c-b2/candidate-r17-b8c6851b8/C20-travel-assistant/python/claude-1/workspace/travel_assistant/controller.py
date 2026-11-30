"""Minimal controller: starts the conversation Flow, triggers every user action, reads state.

CLI:  python -m travel_assistant.controller <command> --employee ada [...]
Commands: start | send TEXT | stop | approve REQUEST_ID | decline REQUEST_ID | model fast|careful
          | view | history [--page N] | live [--seconds S]
"""
from __future__ import annotations

import argparse
import asyncio
import dataclasses
import json
from datetime import timedelta

from dex import AsyncClient, ClientOptions, FlowAlreadyStartedError, StartFlowOptions

from .app import FLOW, REGISTRY, open_cache, server_address
from .flow import HISTORY, LIVE, META, TAIL, TURN, page_key
from .models import CHUNK_SIZE, Decision, Meta, SendInput


def flow_id(employee: str) -> str:
    return f"travel-assistant-{employee}"


class TravelController:
    def __init__(self, address: str | None = None) -> None:
        self._cache = open_cache()
        self.client = AsyncClient(REGISTRY, self._cache, ClientOptions(server_address=address or server_address()))

    async def close(self) -> None:
        await self.client.close()
        self._cache.close()

    # -- actions --
    async def start(self, employee: str) -> str:
        """Start (or find) the employee's single, permanent conversation. Idempotent."""
        return await self.client.start_flow(FLOW, flow_id(employee), None, StartFlowOptions(
            request_id=f"start-{employee}", ignore_already_started=True))

    async def send(self, employee: str, text: str, message_id: str = "") -> str:
        return await self.client.invoke_rpc(FLOW.send_message, flow_id(employee), SendInput(text, message_id))

    async def stop(self, employee: str) -> str:
        return await self.client.invoke_rpc(FLOW.stop, flow_id(employee))

    async def approve(self, employee: str, request_id: str) -> str:
        return await self.client.invoke_rpc(FLOW.decide_approval, flow_id(employee), Decision(request_id, True))

    async def decline(self, employee: str, request_id: str) -> str:
        return await self.client.invoke_rpc(FLOW.decide_approval, flow_id(employee), Decision(request_id, False))

    async def set_model(self, employee: str, model: str) -> str:
        return await self.client.invoke_rpc(FLOW.set_model, flow_id(employee), model)

    # -- reads --
    async def view(self, employee: str) -> dict:
        """Everything a reloaded screen needs besides history: status, waiting approval, queued messages."""
        return dataclasses.asdict(await self.client.invoke_rpc(FLOW.get_view, flow_id(employee)))

    async def history(self, employee: str, page: int | None = None) -> dict:
        """One page (CHUNK_SIZE messages, oldest first). page=None is the newest page; walk back with page-1."""
        fid = flow_id(employee)
        meta = (await self.client.get_attributes(fid, META)).get(META) or Meta()
        pages = max(1, meta.sealed_chunks + 1)
        page = pages - 1 if page is None else page
        if page < meta.sealed_chunks:
            inst = HISTORY.instance(page_key(page))
            msgs = (await self.client.get_attributes(fid, inst)).get(inst) or []
        else:
            msgs = (await self.client.get_attributes(fid, TAIL)).get(TAIL) or []
        return {"page": page, "pages": pages, "page_size": CHUNK_SIZE, "total": meta.next_seq - 1,
                "messages": [dataclasses.asdict(m) for m in msgs]}

    async def live(self, employee: str, resume: str = "", wait: float = 5.0):
        """Next live-answer event (text delta / end / stopped) after `resume`; returns (event, token)."""
        try:
            m = await self.client.read_stream(flow_id(employee), LIVE, resume, timedelta(seconds=wait))
        except Exception as exc:  # long-poll expiry: nothing new
            if type(exc).__name__ == "LongPollTimeoutError":
                return None, resume
            raise
        return dataclasses.asdict(m.value), m.resume_token


async def _main() -> None:
    ap = argparse.ArgumentParser(prog="controller")
    ap.add_argument("command", choices=["start", "send", "stop", "approve", "decline", "model", "view", "history", "live"])
    ap.add_argument("arg", nargs="?", help="text / request id / model name")
    ap.add_argument("--employee", required=True)
    ap.add_argument("--page", type=int)
    ap.add_argument("--seconds", type=float, default=10)
    a = ap.parse_args()
    c = TravelController()
    try:
        e = a.employee
        if a.command == "start":
            out = await c.start(e)
        elif a.command == "send":
            out = await c.send(e, a.arg or "")
        elif a.command == "stop":
            out = await c.stop(e)
        elif a.command == "approve":
            out = await c.approve(e, a.arg or "")
        elif a.command == "decline":
            out = await c.decline(e, a.arg or "")
        elif a.command == "model":
            out = await c.set_model(e, a.arg or "")
        elif a.command == "view":
            out = await c.view(e)
        elif a.command == "history":
            out = await c.history(e, a.page)
        else:
            token, end = "", asyncio.get_running_loop().time() + a.seconds
            while asyncio.get_running_loop().time() < end:
                ev, token = await c.live(e, token, 2)
                if ev:
                    print(json.dumps(ev), flush=True)
            return
        print(json.dumps(out, indent=2, default=str))
    finally:
        await c.close()


if __name__ == "__main__":
    asyncio.run(_main())
