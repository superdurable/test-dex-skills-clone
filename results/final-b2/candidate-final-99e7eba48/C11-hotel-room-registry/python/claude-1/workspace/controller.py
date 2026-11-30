"""Minimal controller: starts the process, triggers every user action, reads state.

Usage: python controller.py [server_address]     (default localhost:8801, from `dexcli dev`)
"""

from __future__ import annotations

import asyncio
import sys
from dataclasses import replace
from datetime import datetime, timezone

from room_app.flow import ChangeOutcome, RoomChange, RoomDetails, RoomStatus
from room_app.service import RoomRegistrationConflict, RoomService


async def main(server_address: str) -> None:
    service = RoomService(server_address)
    await service.start()
    try:
        hotel, number = "NYC1", "1204"
        details = RoomDetails(hotel, number, rate_class="deluxe", housekeeping_notes="")

        # Front-desk screen: runs in the background and prints every state it is shown.
        async def screen() -> None:
            async for view in service.watch_room(hotel, number):
                print(f"[screen] rev={view.revision} status={view.status} rate={view.rate_class} "
                      f"notes={view.housekeeping_notes!r} keycards={view.key_card_status}")

        screen_task: asyncio.Task[None] | None = None

        # Manager registers a room: returns before key-card setup finishes.
        room = await service.register_room(details)
        print("registered:", room)
        screen_task = asyncio.create_task(screen())

        # Same details again: existing room, no second key-card setup.
        again = await service.register_room(details)
        print("re-registered with same details -> revision", again.revision)

        # Different details: refused.
        try:
            await service.register_room(replace(details, rate_class="suite"))
        except RoomRegistrationConflict as error:
            print("refused different details for", error)

        # Two people change the same room from the same revision at the same moment.
        now = datetime.now(timezone.utc)  # the device's clock: a caller-supplied fact
        seen = (await service.get_room(hotel, number)).revision
        results = await asyncio.gather(
            service.change_room(hotel, number, RoomChange(seen, now, status=RoomStatus.OCCUPIED)),
            service.change_room(hotel, number, RoomChange(seen, now, housekeeping_notes="extra towels")),
        )
        print("concurrent changes:", [(r.outcome.value, r.revision) for r in results])
        for index, result in enumerate(results):
            if result.outcome is not ChangeOutcome.APPLIED:  # told to try again: re-read, retry
                fresh = (await service.get_room(hotel, number)).revision
                change = (
                    RoomChange(fresh, now, status=RoomStatus.OCCUPIED)
                    if index == 0
                    else RoomChange(fresh, now, housekeeping_notes="extra towels")
                )
                print("retry:", await service.change_room(hotel, number, change))

        # Guest leaves; housekeeping cleans.
        fresh = (await service.get_room(hotel, number)).revision
        await service.change_room(hotel, number, RoomChange(fresh, now, status=RoomStatus.NEEDS_CLEANING))
        fresh = (await service.get_room(hotel, number)).revision
        print("cleaned:", await service.change_room(
            hotel, number, RoomChange(fresh, now, status=RoomStatus.CLEAN_VACANT)))

        await asyncio.sleep(2)  # let the screen print the latest state
        print("final state:", await service.get_room(hotel, number))
        screen_task.cancel()
    finally:
        await service.close()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "localhost:8801"))
