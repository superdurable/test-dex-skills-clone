"""python tests/smoke.py <server_address>  (needs a running Dex Server)"""
import asyncio, sys
from uuid import uuid4
from gymapp.controller import GymController, BusyError


async def main(addr):
    c = GymController(addr)
    await c.start()
    g = "t" + uuid4().hex[:8]
    try:
        await c.open_gym(g)
        await asyncio.gather(*[c.register_member(g, f"m-{i}", f"N{i}") for i in range(20)])
        assert (await c.register_member(g, " M-1", "dup")).status == "exists"
        # concurrent updates of one member: different fields, none lost
        r = await asyncio.gather(
            c.update_member(g, "m-1", tier="premium"),
            c.update_member(g, "M-1", belay_certified=True),
            c.update_member(g, " m-1 ", waiver_signed="2026-03-04"),
            return_exceptions=True)
        assert all(not isinstance(x, BusyError) for x in r), r
        m = await c.get_member(g, "m-1")
        assert (m.tier, m.belay_certified, m.waiver_signed) == ("premium", True, "2026-03-04"), m
        # concurrent check-ins across a chunk boundary
        res = await asyncio.gather(*[c.check_in(g, f"m-{i % 20}") for i in range(230)])
        assert sorted(e.seq for e in res) == list(range(230))
        p1 = await c.get_log_page(g)
        assert [e.seq for e in p1.entries] == list(range(229, 129, -1)), len(p1.entries)
        p2 = await c.get_log_page(g, p1.next_cursor)
        p3 = await c.get_log_page(g, p2.next_cursor)
        assert [e.seq for e in p2.entries] == list(range(129, 29, -1))
        assert [e.seq for e in p3.entries] == list(range(29, -1, -1)) and p3.next_cursor is None
        await c.check_in(g, "m-1")
        assert (await c.get_log_page(g, p1.next_cursor)).entries == p2.entries
        await c.close_gym(g)
        print("OK")
    finally:
        await c.stop()

asyncio.run(main(sys.argv[1]))
