"""Command line for the controller.

    python -m travel_assistant --server HOST:PORT serve            # the Worker (fake services inside)
    python -m travel_assistant --server HOST:PORT start emp1
    python -m travel_assistant --server HOST:PORT send emp1 "find flights"
    python -m travel_assistant --server HOST:PORT stop emp1 TURN_ID
    python -m travel_assistant --server HOST:PORT approve emp1 CALL_ID     (or: reject)
    python -m travel_assistant --server HOST:PORT model emp1 careful
    python -m travel_assistant --server HOST:PORT snapshot emp1
    python -m travel_assistant --server HOST:PORT history emp1 [TOKEN]
    python -m travel_assistant --server HOST:PORT tail emp1 [RESUME_TOKEN]  # live answer text
"""

from __future__ import annotations

import argparse
import asyncio
import dataclasses
import json
import tempfile

from dex import LongPollTimeoutError

from .app import open_client, run_worker
from .controller import TravelController


def show(value: object) -> None:
    print(json.dumps(dataclasses.asdict(value) if dataclasses.is_dataclass(value) else value, indent=2))  # type: ignore[arg-type]


async def main() -> None:
    p = argparse.ArgumentParser(prog="travel_assistant")
    p.add_argument("--server", default="127.0.0.1:8801", help="Dex Server address printed by `dexcli dev`")
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve")
    for name, args in {
        "start": ["employee"], "send": ["employee", "text"], "stop": ["employee", "turn_id"],
        "approve": ["employee", "call_id"], "reject": ["employee", "call_id"],
        "model": ["employee", "model"], "snapshot": ["employee"],
    }.items():
        s = sub.add_parser(name)
        for a in args:
            s.add_argument(a)
    for name in ("history", "tail"):
        s = sub.add_parser(name)
        s.add_argument("employee")
        s.add_argument("token", nargs="?", default=None)
    a = p.parse_args()

    with tempfile.TemporaryDirectory() as cache_dir:
        if a.cmd == "serve":
            async with run_worker(a.server, cache_dir):
                print("worker ready; Ctrl-C to stop", flush=True)
                await asyncio.Event().wait()
            return
        client, flow, cache = open_client(a.server, cache_dir)
        c = TravelController(client, flow)
        try:
            if a.cmd == "start":
                print(await c.start_conversation(a.employee))
            elif a.cmd == "send":
                show(await c.send_message(a.employee, a.text))
            elif a.cmd == "stop":
                show(await c.stop(a.employee, a.turn_id))
            elif a.cmd == "approve":
                show(await c.approve(a.employee, a.call_id))
            elif a.cmd == "reject":
                show(await c.reject(a.employee, a.call_id))
            elif a.cmd == "model":
                show(await c.set_model(a.employee, a.model))
            elif a.cmd == "snapshot":
                show(await c.snapshot(a.employee))
            elif a.cmd == "history":
                show(await c.history_page(a.employee, a.token or "current"))
            elif a.cmd == "tail":
                token = a.token or ""
                try:
                    while True:
                        msg = await c.read_answer_text(a.employee, token)
                        token = msg.resume_token if hasattr(msg, "resume_token") else token
                        print(msg.value, end="", flush=True)
                except LongPollTimeoutError:
                    print()
        finally:
            await client.close()
            cache.close()  # type: ignore[attr-defined]


if __name__ == "__main__":
    asyncio.run(main())
