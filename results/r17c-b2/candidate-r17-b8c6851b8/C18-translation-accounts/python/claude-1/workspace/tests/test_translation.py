"""Integration tests against a real Dex server (DEX_SERVER_ADDRESS) and the provided vendor service."""
import asyncio
import os
import time

import pytest
import pytest_asyncio

from translation_app import config
from translation_app.controller import TranslationController

SERVER = os.environ.get("DEX_SERVER_ADDRESS", "127.0.0.1:8801")


@pytest_asyncio.fixture(scope="session", loop_scope="session")
async def ctl(tmp_path_factory):
    c = TranslationController(SERVER, str(tmp_path_factory.mktemp("cache")))
    await c.start(run_worker=True)
    yield c
    await c.stop()


async def until(predicate, timeout=300, step=1.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        value = await predicate()
        if value:
            return value
        await asyncio.sleep(step)
    raise AssertionError("condition not reached")


@pytest.mark.asyncio(loop_scope="session")
async def test_document_is_translated_and_counts_visible(ctl):
    number = await ctl.submit_document("cust-a", "a.pdf", "de")
    account = config.account_for_customer("cust-a")
    assert account == config.account_for_customer("cust-a")

    async def seen_running():
        s = await ctl.account_status(account)
        return s.running >= 1

    await until(seen_running, 60)

    async def done():
        v = await ctl.get_translation(number)
        return v if v and v.run_status == "completed" else None

    view = await until(done, 600)
    assert view.vendor_job_id and view.state == "translated"


@pytest.mark.asyncio(loop_scope="session")
async def test_capacity_and_close(ctl):
    customer = "cust-cap"
    account = config.account_for_customer(customer)
    numbers = [await ctl.submit_document(customer, f"d{i}.pdf", "fr") for i in range(30)]

    async def full():
        s = await ctl.account_status(account)
        return s if s.running == 25 and s.waiting >= 1 else None

    s = await until(full, 120)
    assert s.running <= 25
    assert await ctl.close_account_intake(account) is True

    async def closing_state():
        s = await ctl.account_status(account)
        return s.state in ("closing", "shut_down")

    await until(closing_state, 30)
    # everything is eventually translated: waiting documents were handed back and reopen the account
    async def all_done():
        views = [await ctl.get_translation(n) for n in numbers]
        return all(v and v.run_status == "completed" for v in views)

    await until(all_done, 1500, 5)
