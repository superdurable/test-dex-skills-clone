"""Minimal controller: starts the app, triggers every user action, reads state.

usage: python -m gymdir.controller [server_address]   (default localhost:8801)
"""
from __future__ import annotations

import asyncio
import sys
import uuid
from datetime import datetime, timezone

from .app import Busy, GymDirectoryApp
from .flows import RegisterMember, UpdateMember


async def wait_count(app: GymDirectoryApp, gym: str, n: int) -> None:
    for _ in range(200):
        if await app.checkin_count(gym) >= n:
            return
        await asyncio.sleep(0.05)
    raise TimeoutError("check-ins not applied")


async def main(addr: str) -> None:
    app = GymDirectoryApp(addr)
    await app.start()
    gym = "demo-" + uuid.uuid4().hex[:8]
    try:
        await app.open_gym(gym)                                              # gym joins
        print(await app.register_member(gym, RegisterMember(" abc-12345", "Ada", "standard", "2026-01-05")))
        print((await app.register_member(gym, RegisterMember("ABC-12345", "Dup"))).status)  # exists
        print(await app.get_member(gym, "abc -12345"))                       # same member
        # two desks update the same member at the same time
        res = await asyncio.gather(
            app.update_member(gym, UpdateMember("abc-12345", belay_certified=True)),
            app.update_member(gym, UpdateMember("ABC-12345", tier="premium")),
            return_exceptions=True)
        print([r if isinstance(r, Busy) else r.status for r in res])
        print(await app.get_member(gym, "ABC-12345"))
        # check-ins
        now = datetime.now(timezone.utc).isoformat()
        await asyncio.gather(*[app.check_in(gym, " abc-12345" if i % 2 else "xyz-1", now) for i in range(250)])
        await wait_count(app, gym, 250)
        p1 = await app.log_page(gym)
        p2 = await app.log_page(gym, p1.next_cursor)
        p3 = await app.log_page(gym, p2.next_cursor)
        print(len(p1.entries), p1.entries[0].seq, len(p2.entries), len(p3.entries), p3.next_cursor)
        assert p2 == await app.log_page(gym, p1.next_cursor)                 # same page, same entries
    finally:
        await app.close_gym(gym)                                             # gym leaves
        await app.stop()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "localhost:8801"))
