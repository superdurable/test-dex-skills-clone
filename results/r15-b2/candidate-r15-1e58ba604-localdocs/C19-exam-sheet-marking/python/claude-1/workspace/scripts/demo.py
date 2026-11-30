"""End-to-end run against a real Dex server: python scripts/demo.py 127.0.0.1:18801"""
import asyncio, sys, uuid
sys.path.insert(0, ".")
from marking.app import MarkingApp
from marking.controller import MarkingController
from marking.flows import Sheet


async def main(addr: str) -> None:
    ctl = MarkingController(MarkingApp(addr))
    await ctl.start_worker()
    sid = "S-" + uuid.uuid4().hex[:6]
    mk = lambda tag, n: [Sheet(f"{tag}-{i}", f"C{i}") for i in range(n)]
    print("start", await ctl.start_session(sid, mk("a", 25)))
    print("dup start", await ctl.start_session(sid, mk("a", 1)))
    print("send", await ctl.send_sheets(sid, mk("b", 5)))
    for _ in range(300):
        st = await ctl.session_state(sid)
        print(st)
        if st.status != "running": break
        await asyncio.sleep(2)
    print("late send", await ctl.send_sheets(sid, mk("c", 2)))
    print("unknown", await ctl.send_sheets("nope-" + sid, mk("c", 2)))
    # capacity: start with 2600 sheets -> 2000 kept
    sid2 = "S-" + uuid.uuid4().hex[:6]
    await ctl.start_session(sid2, mk("x", 1990))
    print("fill", await ctl.send_sheets(sid2, mk("y", 30)))
    print(await ctl.session_state(sid2))
    await ctl.close()

asyncio.run(main(sys.argv[1]))
