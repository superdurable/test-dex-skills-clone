"""End-to-end walk through every user action against a local `dexcli dev` server.

    dexcli dev -dex-port 18801 -web-port 18802 -open=false
    .venv/bin/python demo.py 127.0.0.1:18801

The vendor is a stand-in that holds translations until released, so the
25-running / waiting / closed-intake behavior is visible.
"""

import asyncio
import sys
from uuid import uuid4

from translation_service import translation_job_flow
from translation_service.app import run_application
from translation_service.controller import TranslationController
from translation_service.models import account_for_customer
from translation_service.vendor import VendorService, VendorState, VendorStatus


class HoldingVendor(VendorService):
    def __init__(self) -> None:
        self.released = False

    async def get_translation_status(self, account_id: str, vendor_job_id: str) -> VendorStatus:
        if not self.released:
            return VendorStatus(VendorState.RUNNING)
        return await super().get_translation_status(account_id, vendor_job_id)


async def until(check, what: str, seconds: float = 40) -> None:
    for _ in range(int(seconds / 0.25)):
        if await check():
            return
        await asyncio.sleep(0.25)
    raise AssertionError(f"timed out waiting for: {what}")


async def main(server: str) -> None:
    translation_job_flow.VENDOR_POLL_INTERVAL = translation_job_flow.timedelta(milliseconds=200)
    vendor = HoldingVendor()
    run = uuid4().hex[:6]
    customer = f"customer-{run}"
    account = account_for_customer(customer)

    async with run_application(server, vendor, f"/tmp/dexrun/cache-{run}") as app:
        controller = TranslationController(app)

        async def load():
            return await controller.get_account_load(account)

        ids = [await controller.submit_document(customer, f"doc-{i}") for i in range(30)]
        print("submission numbers returned at once:", ids[:2], "...")
        await until(lambda: _is(load, 25, 5), "25 translating, 5 waiting")
        print("load:", await load())

        print("close intake:", await controller.close_account_intake(account))
        refused_id = await controller.submit_document(customer, "doc-late")
        await until(lambda: _refused(controller, refused_id), "late document refused")
        print("late document:", await controller.get_submission(refused_id))

        vendor.released = True
        await until(lambda: _is(load, 0, 5), "running finished, 5 still waiting (intake closed)")
        print("drained but nothing lost:", await load())

        reopen_id = await controller.submit_document(customer, "doc-reopen")
        await until(lambda: _is(load, 0, 0), "everything translated after reopening")
        print("after reopening:", await load())
        print("submission:", await controller.get_submission(reopen_id))
        print("all accounts:", await controller.get_all_account_loads())


async def _is(load, translating: int, waiting: int) -> bool:
    current = await load()
    return current.translating == translating and current.waiting == waiting


async def _refused(controller: TranslationController, submission_id: str) -> bool:
    view = await controller.get_submission(submission_id)
    return view is not None and view.status.startswith("refused")


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:18801"))
