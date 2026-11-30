"""Minimal controller. Needs DEX_TEST_SERVICES_URL; DEX_SERVER_ADDRESS (default 127.0.0.1:8801).

  python controller.py serve                         run a Worker until Ctrl-C
  python controller.py register HOTEL ROOM RATE [--status S] [--notes T]
  python controller.py show HOTEL ROOM
  python controller.py change HOTEL ROOM [--status S] [--rate R] [--notes T] [--version N]
  python controller.py watch HOTEL ROOM              print each new state (front-desk screen)
  python controller.py demo                          worker + every action, end to end
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
from dataclasses import asdict

from hotel.room_flow import RoomChange, RoomDetails
from hotel.service import RegistrationConflict, Runtime, TryAgain


def out(x: object) -> None:
    print(json.dumps(asdict(x) if hasattr(x, "__dataclass_fields__") else x, indent=2))  # type: ignore[arg-type]


async def change(rt: Runtime, a: argparse.Namespace) -> None:
    version = a.version
    if version is None:  # the version the person currently sees
        version = (await rt.rooms.get_room(a.hotel, a.room)).version
    try:
        out(await rt.rooms.change_room(a.hotel, a.room, RoomChange(
            version, status=a.status, rate_class=a.rate, housekeeping_notes=a.notes)))
    except TryAgain as e:
        print(f"NOT APPLIED - try again: {e}")


async def demo(rt: Runtime) -> None:
    h, r = "BER01", "101"
    d = RoomDetails(h, r, "standard", "needs_cleaning", "")
    print("# register (returns once registration number is saved)")
    out(await rt.rooms.register_room(d))
    print("# register again, same details -> same room")
    out(await rt.rooms.register_room(d))
    try:
        await rt.rooms.register_room(RoomDetails(h, r, "suite"))
    except RegistrationConflict as e:
        print("# refused:", e)
    view = await rt.rooms.get_room(h, r)
    print("# two people change the same room at the same moment, same seen version")
    res = await asyncio.gather(
        *[rt.rooms.change_room(h, r, RoomChange(view.version, **kw)) for kw in
          ({"status": "clean_vacant"}, {"housekeeping_notes": "minibar restocked"})],
        return_exceptions=True)
    print([repr(x) for x in res])
    out(await rt.rooms.get_room(h, r))
    print("# watch")
    async def watcher() -> None:
        async for v in rt.rooms.watch_room(h, r):
            print("watch saw version", v.version, v.status, "keycards" if v.key_card_ready else "no keycards")
            if v.key_card_ready:
                return
    await asyncio.wait_for(watcher(), 600)
    out(await rt.rooms.get_room(h, r))


async def main() -> None:
    p = argparse.ArgumentParser()
    sub = p.add_subparsers(dest="cmd", required=True)
    sub.add_parser("serve"); sub.add_parser("demo")
    g = sub.add_parser("register"); g.add_argument("hotel"); g.add_argument("room"); g.add_argument("rate")
    g.add_argument("--status", default="clean_vacant"); g.add_argument("--notes", default="")
    for n in ("show", "watch"):
        s = sub.add_parser(n); s.add_argument("hotel"); s.add_argument("room")
    c = sub.add_parser("change"); c.add_argument("hotel"); c.add_argument("room")
    c.add_argument("--status"); c.add_argument("--rate"); c.add_argument("--notes"); c.add_argument("--version", type=int)
    a = p.parse_args()
    logging.basicConfig(level=logging.INFO)
    rt = Runtime()
    try:
        if a.cmd in ("serve", "demo"):
            await rt.start_worker()
        if a.cmd == "serve":
            await asyncio.Event().wait()
        elif a.cmd == "demo":
            await demo(rt)
        elif a.cmd == "register":
            try:
                out(await rt.rooms.register_room(RoomDetails(a.hotel, a.room, a.rate, a.status, a.notes)))
            except RegistrationConflict as e:
                print("REFUSED:", e)
        elif a.cmd == "show":
            out(await rt.rooms.get_room(a.hotel, a.room))
        elif a.cmd == "change":
            await change(rt, a)
        elif a.cmd == "watch":
            async for v in rt.rooms.watch_room(a.hotel, a.room):
                out(v)
    finally:
        await rt.close()


if __name__ == "__main__":
    try:
        asyncio.run(main())
    except KeyboardInterrupt:
        pass
