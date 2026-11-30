"""Minimal controller: starts the assistant's Flow, triggers every user action, reads its state.

Library use:   c = Controller(); await c.start("alice"); await c.send("alice", "find a flight"); ...
Command line:  python controller.py <command> <employee> [args]
  start | send TEXT | stop | approve CALL_ID | reject CALL_ID | model fast|careful
  view | history [PAGE] | watch
"""

import asyncio
import json
import os
import sys
import uuid
from dataclasses import asdict
from datetime import timedelta

from dex import (
    AsyncClient,
    BlobCacheConfig,
    ClientOptions,
    FlowAlreadyStartedError,
    RpcLockConflictError,
    RPCInvokeOptions,
    StartFlowOptions,
    open_blob_cache,
)

from app import make_registry, server_address
from travel_flow import (
    ANSWER,
    CHUNK_SIZE,
    HISTORY,
    STATE,
    TAIL,
    ApprovalInput,
    MessageList,
    ModelInput,
    SendInput,
    State,
    StopInput,
    chunk_key,
)


def flow_id(employee: str) -> str:
    return f"travel-{employee}"  # one conversation per employee, for years


class Controller:
    def __init__(self, address: str | None = None) -> None:
        self.registry, self.flow = make_registry()
        self.cache = open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE_CLIENT", ".dex-blob-cache-client"), 1 << 28))
        self.client = AsyncClient(self.registry, self.cache, ClientOptions(server_address=address or server_address()))

    async def close(self) -> None:
        await self.client.close()
        self.cache.close()

    async def _rpc(self, method, employee: str, *args, request_id: str | None = None):
        """Invoke an RPC; a lock conflict (Flow busy committing) is retried with backoff."""
        options = RPCInvokeOptions(request_id=request_id) if request_id else RPCInvokeOptions()
        delay = 0.05
        for _ in range(12):
            try:
                return await self.client.invoke_rpc(method, flow_id(employee), *args, options=options)
            except RpcLockConflictError:
                await asyncio.sleep(delay)
                delay = min(delay * 2, 1.0)
        raise TimeoutError("conversation is busy, try again")

    # ---- actions
    async def start(self, employee: str) -> str:
        """Start the employee's conversation Flow (idempotent: a second call returns the same run)."""
        options = StartFlowOptions(ignore_already_started=True, request_id=f"start-{employee}").with_attribute(
            STATE, State()
        )
        try:
            return await self.client.start_flow(self.flow, flow_id(employee), None, options)
        except FlowAlreadyStartedError:
            return ""

    async def send(self, employee: str, text: str, message_id: str | None = None):
        mid = message_id or uuid.uuid4().hex
        return await self._rpc(self.flow.send_message, employee, SendInput(text, mid), request_id=f"send-{mid}")

    async def stop(self, employee: str, turn: int = -1):
        return await self._rpc(self.flow.stop, employee, StopInput(turn))

    async def approve(self, employee: str, call_id: str):
        return await self._rpc(self.flow.decide_approval, employee, ApprovalInput(call_id, True), request_id=f"decide-{call_id}")

    async def reject(self, employee: str, call_id: str):
        return await self._rpc(self.flow.decide_approval, employee, ApprovalInput(call_id, False), request_id=f"decide-{call_id}")

    async def set_model(self, employee: str, model: str):
        return await self._rpc(self.flow.set_model, employee, ModelInput(model))

    # ---- reads
    async def view(self, employee: str):
        """Status, waiting approval, queued (not yet answered) messages, model in use / selected."""
        return await self._rpc(self.flow.get_view, employee)

    async def history_page(self, employee: str, page: int | None = None):
        """Full saved history, CHUNK_SIZE messages per page, page 0 oldest. page=None -> newest page.
        Returns (messages, page, total_pages). Read straight from committed state, no Worker involved."""
        fid = flow_id(employee)
        st = (await self.client.get_attributes(fid, STATE)).get(STATE) or State()
        total = max(1, -(-st.next_seq // CHUNK_SIZE))
        p = total - 1 if page is None else page
        if not 0 <= p < total:
            return [], p, total
        sealed = st.next_seq // CHUNK_SIZE  # chunks [0, sealed) are sealed; the open one is TAIL
        read = TAIL if p >= sealed else HISTORY.instance(chunk_key(p))
        vals = await self.client.get_attributes(fid, read)
        ml = vals.get(read) or MessageList()
        return list(ml.items), p, total

    async def watch(self, employee: str, resume_token: str = "", timeout: float = 5.0):
        """Yield live answer deltas (TextDelta) as they are written, until the timeout passes quietly."""
        fid = flow_id(employee)
        while True:
            try:
                msg = await self.client.read_stream(fid, ANSWER, resume_token, timedelta(seconds=timeout))
            except Exception as e:  # long-poll expiry
                if type(e).__name__ == "LongPollTimeoutError":
                    return
                raise
            resume_token = msg.resume_token
            yield msg.value


async def _cli() -> None:
    cmd, employee, *rest = sys.argv[1:]
    c = Controller()
    try:
        if cmd == "start":
            out = await c.start(employee)
        elif cmd == "send":
            out = await c.send(employee, " ".join(rest))
        elif cmd == "stop":
            out = await c.stop(employee)
        elif cmd == "approve":
            out = await c.approve(employee, rest[0])
        elif cmd == "reject":
            out = await c.reject(employee, rest[0])
        elif cmd == "model":
            out = await c.set_model(employee, rest[0])
        elif cmd == "view":
            out = await c.view(employee)
        elif cmd == "history":
            out = await c.history_page(employee, int(rest[0]) if rest else None)
        elif cmd == "watch":
            async for d in c.watch(employee):
                print(d, flush=True)
            return
        else:
            raise SystemExit(__doc__)
        print(json.dumps(out, default=lambda o: asdict(o), indent=1))
    finally:
        await c.close()


if __name__ == "__main__":
    asyncio.run(_cli())
