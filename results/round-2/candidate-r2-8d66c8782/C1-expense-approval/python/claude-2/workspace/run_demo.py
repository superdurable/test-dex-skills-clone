"""Run against `dexcli dev` (default 127.0.0.1:8801): python run_demo.py"""
import asyncio
from expense_claims.controller import ExpenseClaimController


async def main() -> None:
    c = ExpenseClaimController()
    await c.start()
    try:
        print(await c.submit_claim("DEMO-1", "alice", "bob", "120.00", "taxi"))
        print(await c.submit_claim("DEMO-2", "alice", "bob", "900.00", "conference"))
        print(await c.decide_as_manager("DEMO-2", "bob", True, "ok"))
        print(await c.decide_as_manager("DEMO-2", "bob", False))
        await asyncio.sleep(2)
        print(await c.get_claim("DEMO-2"))
    finally:
        await c.close()


asyncio.run(main())
