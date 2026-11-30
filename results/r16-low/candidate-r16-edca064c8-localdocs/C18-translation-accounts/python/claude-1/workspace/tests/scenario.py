"""Real-server scenario: run with DEX_SERVER_ADDRESS pointing at a running Dex server."""
import asyncio
import time

from translation_app import config
from translation_app.controller import TranslationController


async def until(fn, timeout=90):
    end = time.time() + timeout
    while time.time() < end:
        v = await fn()
        if v:
            return v
        await asyncio.sleep(1)
    raise TimeoutError


async def main() -> None:
    c = await TranslationController.start()
    try:
        acct = config.account_for_customer("cust-A")
        nums = [await c.submit_document("cust-A", f"doc{i}.txt", "de") for i in range(5)]
        print("submitted", nums, "account", acct)
        for n in nums:
            t = config.translation_number(n)
            r = await until(lambda: _done(c, t))
            print(t, r)
        print(await c.accounts_status())
        print("close:", await c.close_account_intake(acct))
        await until(lambda: _closed(c, acct))
        print("closed", await c.account_status(acct))
        n = await c.submit_document("cust-A", "late.txt", "fr")
        t = config.translation_number(n)
        print(await until(lambda: _done(c, t)))
        print(await c.account_status(acct))
        # stop/retry on a finished job is a no-op / new run
        print(await c.submission_status(n))
    finally:
        await c.close()


async def _done(c, t):
    s = await c.translation_status(t)
    return s if s.get("run_status") in ("completed", "failed") else None


async def _closed(c, a):
    s = await c.account_status(a)
    return s if not s["open"] else None


asyncio.run(main())
