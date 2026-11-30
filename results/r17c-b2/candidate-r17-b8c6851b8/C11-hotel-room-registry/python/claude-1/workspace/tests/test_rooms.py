"""Integration tests against a real Dex Server (DEX_SERVER_ADDRESS) and the provided services."""
import asyncio
import time
from uuid import uuid4

import pytest
import pytest_asyncio

from hotel_rooms.controller import Controller, RoomConflictError, TryAgainError


@pytest_asyncio.fixture(scope="module", loop_scope="module")
async def ctl():
    c = await Controller.start()
    yield c
    await c.stop()


pytestmark = pytest.mark.asyncio(loop_scope="module")


async def test_register_idempotent_conflict_and_keycards(ctl):
    hotel = "H" + uuid4().hex[:6]
    t = time.time()
    room = await ctl.register_room(hotel, "101", "deluxe", "note")
    assert room.registration_number and room.status == "clean_vacant"
    first_return = time.time() - t
    again = await ctl.register_room(hotel, "101", "deluxe", "note")
    assert again.registration_number == room.registration_number
    with pytest.raises(RoomConflictError):
        await ctl.register_room(hotel, "101", "suite", "note")
    # key cards arrive later and are added to the record
    for _ in range(600):
        state = await ctl.get_room(hotel, "101")
        if state.key_card:
            break
        await asyncio.sleep(1)
    assert state.key_card and state.key_card.setup_id
    print("register returned after", first_return)


async def test_concurrent_changes_and_watch(ctl):
    hotel = "H" + uuid4().hex[:6]
    room = await ctl.register_room(hotel, "7", "std")
    room = await ctl.change_room(hotel, "7", status="needs_cleaning") and await ctl.get_room(hotel, "7")
    watcher = asyncio.create_task(ctl.watch_room(hotel, "7", room.revision, timeout=__import__("datetime").timedelta(seconds=20)))
    await asyncio.sleep(0.5)
    results = await asyncio.gather(
        *[ctl.change_room(hotel, "7", housekeeping_notes=f"n{i}") for i in range(10)],
        ctl.change_room(hotel, "7", status="occupied"),
        return_exceptions=True,
    )
    applied = [r for r in results if not isinstance(r, Exception)]
    assert all(isinstance(r, TryAgainError) for r in results if isinstance(r, Exception))
    seen = await watcher
    assert seen is not None and seen.revision > room.revision
    final = await ctl.get_room(hotel, "7")
    assert final.revision >= room.revision + len(applied)
    with pytest.raises(TryAgainError):
        await ctl.change_room(hotel, "7", expected_revision=room.revision, status="occupied")
    await ctl.change_room(hotel, "7", expected_revision=final.revision, status="clean_vacant")
    assert (await ctl.get_room(hotel, "7")).last_cleaned_at is not None
