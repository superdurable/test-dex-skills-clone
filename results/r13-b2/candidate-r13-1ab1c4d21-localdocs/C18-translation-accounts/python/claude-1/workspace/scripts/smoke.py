import asyncio, sys
sys.path.insert(0, ".")
from translation_app.controller import TranslationApp

async def main():
    async with TranslationApp("127.0.0.1:28801") as app:
        nums = [await app.submit_document(f"cust-{i}", f"doc{i}.docx", "de") for i in range(8)]
        print(nums)
        for _ in range(10):
            await asyncio.sleep(2)
            print(await app.all_accounts())
        for n in nums:
            print(await app.get_translation(n))
        n = await app.submit_document("cust-0", "late.docx", "fr")
        print("close", await app.close_account(0))
        await asyncio.sleep(5)
        print(await app.all_accounts())
        for _ in range(12):
            await asyncio.sleep(5)
            print(await app.get_translation(n), (await app.account_status(0)))
asyncio.run(main())
