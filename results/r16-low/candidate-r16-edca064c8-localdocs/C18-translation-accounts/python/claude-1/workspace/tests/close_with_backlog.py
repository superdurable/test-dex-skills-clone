import asyncio, time
from translation_app import config
from translation_app.controller import TranslationController

async def main():
    c = await TranslationController.start()
    try:
        acct = config.account_for_customer("cust-B")
        subs = [await c.submit_document("cust-B", f"d{i}", "de") for i in range(60)]
        await asyncio.sleep(0.5)
        print("close:", await c.close_account_intake(acct), await c.account_status(acct))
        end = time.time() + 150
        while time.time() < end:
            sts = [await c.translation_status(config.translation_number(s)) for s in subs]
            done = sum(1 for s in sts if s.get("run_status") == "completed")
            if done == len(subs): break
            await asyncio.sleep(3)
        print("completed", done, "of", len(subs), await c.account_status(acct))
    finally:
        await c.close()
asyncio.run(main())
