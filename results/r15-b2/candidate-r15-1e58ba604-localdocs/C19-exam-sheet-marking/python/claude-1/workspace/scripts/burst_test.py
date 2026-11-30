"""Concurrent bursts at capacity: python scripts/burst_test.py 127.0.0.1:18801"""
import asyncio, sys, uuid
sys.path.insert(0, ".")
from marking.app import MarkingApp
from marking.controller import MarkingController
from marking.flows import Sheet

async def main(addr):
    ctl = MarkingController(MarkingApp(addr))
    await ctl.start_worker()
    sid = "B-" + uuid.uuid4().hex[:6]
    await ctl.start_session(sid, [Sheet(f"i{i}", "C") for i in range(20)])
    res = await asyncio.gather(*[ctl.send_sheets(sid, [Sheet(f"s{k}-{i}", "C") for i in range(150)]) for k in range(20)])
    acc = sum(r.accepted for r in res)
    st = await ctl.session_state(sid)
    print("accepted", acc, "state", st, "total seen", st.graded + st.grading + st.waiting + st.failed, "(expect 20+accepted)")
    print({r.status for r in res})
    await ctl.close()
asyncio.run(main(sys.argv[1]))
