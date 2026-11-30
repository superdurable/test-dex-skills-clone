"""Integration tests against a real Dex Server (`dexcli dev`). Set DEX_SERVER, e.g. 127.0.0.1:18801."""

from __future__ import annotations

import asyncio
import os
from collections.abc import AsyncIterator
from uuid import uuid4

import pytest
import pytest_asyncio

from translation_service.app import run_application
from translation_service.controller import TranslationController
from translation_service.models import (
    AccountPolicy,
    TranslationRequest,
    account_id_for_customer,
)
from translation_service.vendor import FixedResultVendor, VendorProgress, VendorTicket

SERVER = os.environ.get("DEX_SERVER", "127.0.0.1:18801")


class GatedVendor(FixedResultVendor):
    """Translations finish only after the test opens the gate."""

    def __init__(self) -> None:
        self.gate = asyncio.Event()

    async def get_translation_progress(self, account_id: str, ticket: VendorTicket) -> VendorProgress:
        if not self.gate.is_set():
            await asyncio.wait_for(self.gate.wait(), timeout=300)
        return await super().get_translation_progress(account_id, ticket)


@pytest_asyncio.fixture(loop_scope="session")
async def env(tmp_path) -> AsyncIterator[tuple[TranslationController, GatedVendor, str]]:
    # One account per test (unique prefix is not possible for fixed account IDs), so use
    # a single-account policy and a unique customer; accounts are closed at the end.
    vendor = GatedVendor()
    policy = AccountPolicy(account_count=1, max_running=2, max_waiting=2)
    async with run_application(SERVER, policy, vendor, str(tmp_path / "cache")) as app:
        controller = TranslationController(app)
        yield controller, vendor, account_id_for_customer("x", 1)
        vendor.gate.set()


def request(customer: str) -> TranslationRequest:
    return TranslationRequest(customer, f"doc-{uuid4().hex}", "de", "en", "hello")


async def until(predicate, timeout: float = 60):
    async def loop():
        while not await predicate():
            await asyncio.sleep(0.3)

    await asyncio.wait_for(loop(), timeout)


async def test_limits_refusal_close_and_reopen(env) -> None:
    controller, vendor, account = env
    numbers = [await controller.submit_document(request("c")) for _ in range(5)]

    async def loaded() -> bool:
        load = await controller.get_account_load(account)
        return (load.running, load.waiting) == (2, 2)

    await until(loaded)  # 2 translating, 2 waiting, the 5th refused and kept by its job

    async def statuses() -> list[str]:
        return sorted([(await controller.get_translation(n)).job_status for n in numbers])

    async def settled() -> bool:
        return await statuses() == ["offering", "translating", "translating", "waiting", "waiting"]

    await until(settled)

    # close: running ones finish, waiting ones go back, the account shuts down
    assert await controller.close_account_intake(account)
    vendor.gate.set()

    async def closed() -> bool:
        return (await controller.get_account_load(account)).state == "closed"

    await until(closed)
    done = [n for n in numbers if (await controller.get_translation(n)).job_status == "done"]
    assert len(done) == 2

    # a document sent after the close opens the account again; returned ones follow
    # once their re-offer timer fires (real 5 min; skipped in the other test)
    late = await controller.submit_document(request("c"))

    async def late_done() -> bool:
        return (await controller.get_translation(late)).job_status == "done"

    await until(late_done)


async def test_operator_can_stop_a_translation_by_its_number(env) -> None:
    controller, vendor, account = env
    vendor.gate.clear()
    number = await controller.submit_document(request("d"))

    async def running() -> bool:
        view = await controller.get_translation(number)
        return view is not None and view.job_status == "translating"

    await until(running)
    assert await controller.stop_translation(number)
    assert (await controller.get_translation(number)).flow_status == "canceled"
    # The account frees the stopped job's slot at its next periodic check (10 min timer,
    # not waited for here).
    vendor.gate.set()
