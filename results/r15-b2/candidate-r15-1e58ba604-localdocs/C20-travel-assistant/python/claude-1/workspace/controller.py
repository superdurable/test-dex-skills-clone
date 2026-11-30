"""Minimal controller: starts the process, triggers every user action, reads its state.

Library use:  c = Controller(); c.start("alice"); c.send("alice", "find flights SFO to JFK") ...
CLI use:      python controller.py <command> <employee> [args]   (env DEX_SERVER_ADDRESS)
Commands: start | send TEXT | stop | approve CALL_ID | decline CALL_ID | model fast|careful
          | state | history [BEFORE_SEQ] [SIZE] | watch [SECONDS]
"""
import json
import os
import sys
import time
import uuid
from dataclasses import asdict
from datetime import timedelta

from dex import (BlobCacheConfig, Client, ClientOptions, LongPollTimeoutError, Registry,
                 RpcLockConflictError, StartFlowOptions, open_blob_cache)

from travel.flow import (ANSWER, CHUNKS, CHUNK_SIZE, CONV, MODEL_CHOICE, RECENT, TAIL, TURN,
                         TravelConversationFlow)
from travel.models import Approval, Employee, StopRequest, UserMessage


def flow_id(employee: str) -> str:
    return f"travel-{employee}"  # one conversation per employee, for years


class Controller:
    def __init__(self, server_address: str | None = None) -> None:
        self.flow = TravelConversationFlow()
        self.registry = Registry([self.flow], allow_async_handlers=True)
        self.cache = open_blob_cache(BlobCacheConfig(os.environ.get("DEX_BLOB_CACHE", ".dex-blob-cache-ctl"), 1 << 26))
        self.client = Client(self.registry, self.cache, ClientOptions(
            server_address=server_address or os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")))

    def close(self) -> None:
        self.client.close()
        self.cache.close()

    # ---- actions ----
    def start(self, employee: str) -> str:
        """Start the employee's conversation; calling again returns the same run."""
        return self.client.start_flow(self.flow, flow_id(employee), Employee(employee), StartFlowOptions(
            request_id=f"start-{employee}", ignore_already_started=True))

    def send(self, employee: str, text: str, message_id: str | None = None) -> dict:
        r = self.client.invoke_rpc(self.flow.send_message, flow_id(employee),
                                   UserMessage(message_id or uuid.uuid4().hex, text))
        return asdict(r)

    def _locked(self, call):  # RPCs never wait for a lock: retry with backoff
        for delay in (0.05, 0.1, 0.2, 0.4, 0.8, 1.6, 3.2):
            try:
                return call()
            except RpcLockConflictError:
                time.sleep(delay)
        return call()

    def stop(self, employee: str, turn: int = 0) -> dict:
        return asdict(self._locked(lambda: self.client.invoke_rpc(
            self.flow.stop_turn, flow_id(employee), StopRequest(turn))))

    def approve(self, employee: str, call_id: str) -> dict:
        return asdict(self._locked(lambda: self.client.invoke_rpc(
            self.flow.decide_approval, flow_id(employee), Approval(call_id, True))))

    def decline(self, employee: str, call_id: str) -> dict:
        return asdict(self._locked(lambda: self.client.invoke_rpc(
            self.flow.decide_approval, flow_id(employee), Approval(call_id, False))))

    def set_model(self, employee: str, model: str) -> dict:
        return asdict(self.client.invoke_rpc(self.flow.set_model, flow_id(employee), model))

    # ---- reads ----
    def state(self, employee: str, recent: int = 20) -> dict:
        fid = flow_id(employee)
        v = self.client.get_attributes(fid, CONV, RECENT, TURN, MODEL_CHOICE)
        turn, conv = v.get(TURN), v.get(CONV)
        queued = self.client.invoke_rpc(self.flow.get_queued_messages, fid).queued
        pending = None
        if turn and turn.call.status == "awaiting_approval":
            pending = asdict(turn.call)
        return {
            "phase": turn.phase if turn else "none",
            "turn": turn.turn_id if turn else 0,
            "answering_model": turn.model if turn else None,
            "next_answer_model": (v.get(MODEL_CHOICE) or "fast"),
            "pending_approval": pending,
            "queued_messages": [asdict(q) for q in queued],
            "message_count": conv.next_seq if conv else 0,
            "summary": conv.summary if conv else "",
            "recent_messages": [asdict(m) for m in (v.get(RECENT) or [])[-recent:]],
        }

    def history(self, employee: str, before_seq: int | None = None, size: int = 50) -> dict:
        """One page of the full saved history, newest first. Pass `next_before` back for older pages."""
        fid = flow_id(employee)
        base = self.client.get_attributes(fid, CONV, TAIL)
        total = base.get(CONV).next_seq if base.get(CONV) else 0
        before = total if before_seq is None else min(before_seq, total)
        lo = max(0, before - size)
        reads = [CHUNKS.instance(f"{c:08d}") for c in range(lo // CHUNK_SIZE, (before - 1) // CHUNK_SIZE + 1)] if before > 0 else []
        got = self.client.get_attributes(fid, TAIL, *reads) if reads else base
        msgs = {m.seq: m for m in (got.get(TAIL) or [])}
        for r in reads:
            chunk = got.get(r)
            if chunk:
                msgs.update({m.seq: m for m in chunk.messages})
        page = [asdict(msgs[s]) for s in range(before - 1, lo - 1, -1) if s in msgs]
        return {"messages": page, "next_before": lo if lo > 0 else None, "total": total}

    def watch(self, employee: str, seconds: float = 30, resume: str = "") -> tuple[list[dict], str]:
        """Read live answer deltas (best effort). Returns (deltas, resume_token)."""
        end, out = time.time() + seconds, []
        while time.time() < end:
            try:
                m = self.client.read_stream(flow_id(employee), ANSWER, resume,
                                            timedelta(seconds=min(5, max(1, end - time.time()))))
            except LongPollTimeoutError:
                continue
            resume = m.resume_token
            out.append(asdict(m.value))
        return out, resume


def main() -> None:
    cmd, employee, *rest = sys.argv[1:] or ["state", "demo"]
    c = Controller()
    try:
        if cmd == "start": out = c.start(employee)
        elif cmd == "send": out = c.send(employee, " ".join(rest))
        elif cmd == "stop": out = c.stop(employee)
        elif cmd == "approve": out = c.approve(employee, rest[0])
        elif cmd == "decline": out = c.decline(employee, rest[0])
        elif cmd == "model": out = c.set_model(employee, rest[0])
        elif cmd == "history": out = c.history(employee, int(rest[0]) if rest else None, int(rest[1]) if len(rest) > 1 else 50)
        elif cmd == "watch": out = c.watch(employee, float(rest[0]) if rest else 30)[0]
        else: out = c.state(employee)
        print(json.dumps(out, indent=2))
    finally:
        c.close()


if __name__ == "__main__":
    main()
