"""E2E run against a running dexcli dev + po.app worker (DEX_SERVER_ADDRESS)."""
import asyncio, uuid
from po.controller import PurchaseOrderController

async def main():
    c = PurchaseOrderController(); u = uuid.uuid4().hex[:6]
    try:
        a = f"PO-A{u}"; await c.place(a)
        print("confirm", await c.confirm(a, "ok"), await c.wait_final(a))
        print("late decline", await c.decline(a, "no"))
        b = f"PO-B{u}"; await c.place(b)
        print("decline", await c.decline(b, "no stock"), await c.wait_final(b))
        print("late confirm", await c.confirm(b))
        d = f"PO-C{u}"; await c.place(d)
        print("cancel", await c.cancel(d, "changed mind"), await c.wait_final(d))
        t = f"PO-T{u}"; await c.place(t, 3)
        print("timeout", await c.wait_final(t, 20))
        print("late confirm", await c.confirm(t))
        s = f"PO-S{u}"; await c.place(s)
        r = await asyncio.gather(c.decline(s), c.confirm(s))
        print("race", r, await c.wait_final(s))
        print("dup start", await c.place(s))
    finally:
        await c.close()
asyncio.run(main())
