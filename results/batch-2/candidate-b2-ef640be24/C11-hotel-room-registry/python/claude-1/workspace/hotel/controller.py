"""Minimal controller: starts the process, triggers every user action, reads state.

Needs a Dex Server (e.g. `dexcli dev --attribute-store-config attribute-store.yaml`)."""
import asyncio
import sys
from datetime import datetime, timezone

from app import HotelRooms, RoomConflictError, TryAgainError
from room_flow import OCCUPIED, CLEAN_VACANT, NEEDS_CLEANING, RoomChange, RoomDetails


async def main(server: str, hotel: str, number: str) -> None:
    rooms = HotelRooms(server)
    await rooms.start()
    try:
        details = RoomDetails(hotel, number, "deluxe", "extra towels")
        room_id = await rooms.register_room(details)                       # manager
        print("registered", room_id)
        assert await rooms.register_room(details) == room_id               # same details: same room
        try:
            await rooms.register_room(RoomDetails(hotel, number, "suite"))  # different: refused
        except RoomConflictError:
            print("conflicting registration refused")

        seen: list[int] = []
        async def front_desk() -> None:                                    # front-desk screen
            async for view in rooms.watch_room(room_id):
                seen.append(view.version)
                print("screen:", view)
                if view.status == CLEAN_VACANT and view.version >= 4:
                    return
        watcher = asyncio.create_task(front_desk())

        async def change(**fields) -> None:
            """What a device does: change from the loaded view; on 'try again', reload and retry."""
            for _ in range(5):
                view = await rooms.get_room(room_id)
                try:
                    await rooms.change_room(room_id, RoomChange(view.version, **fields))
                    return
                except TryAgainError as error:
                    print("try again:", error.reason, fields)
            raise RuntimeError("gave up")

        await change(status=OCCUPIED)                                       # front desk
        # Two people change the same room at the same moment, from the same view.
        view = await rooms.get_room(room_id)
        results = await asyncio.gather(
            rooms.change_room(room_id, RoomChange(view.version, status=NEEDS_CLEANING)),
            rooms.change_room(room_id, RoomChange(view.version, housekeeping_notes="deep clean")),
            return_exceptions=True,
        )
        print("concurrent results:", results)  # one applied, the other told to try again
        if any(isinstance(r, TryAgainError) for r in results):
            await change(housekeeping_notes="deep clean")
        await change(status=CLEAN_VACANT, cleaned_at=datetime.now(timezone.utc))  # housekeeper
        await asyncio.wait_for(watcher, 30)
        print("final:", await rooms.get_room(room_id))
    finally:
        await rooms.close()


if __name__ == "__main__":
    asyncio.run(main(*(sys.argv[1:4] or ["localhost:8801", "H1", "101"])))
