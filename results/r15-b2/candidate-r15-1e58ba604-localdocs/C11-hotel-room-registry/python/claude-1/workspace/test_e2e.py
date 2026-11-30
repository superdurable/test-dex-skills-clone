"""Run: ROOM_ATTRIBUTE_STORES= DEX_SERVER_ADDRESS=127.0.0.1:18801 .venv/bin/python test_e2e.py"""
import asyncio, uuid
from hotel.controller import *
from hotel.flow import RoomChange, RoomDetails

async def main():
    hotel = "H" + uuid.uuid4().hex[:6]
    async with running_app() as app:
        d = RoomDetails(hotel, "101", "standard", housekeeping_notes="n")
        v = await app.register_room(d); print("registered", v)
        assert v.registration_number and v.version == 1
        v2 = await app.register_room(d); assert v2.registration_number == v.registration_number
        try: await app.register_room(RoomDetails(hotel, "101", "suite")); raise SystemExit("no conflict")
        except RoomConflict: print("conflict ok")
        seen = []
        async def watcher():
            async for x in app.watch_room(hotel, "101"):
                seen.append(x.version)
                if x.key_card and x.version >= 8: return
        w = asyncio.create_task(watcher())
        async def one(i):
            for _ in range(20):
                try: await app.change_room(hotel, "101", RoomChange(append_note=f"n{i}")); return "ok"
                except TryAgain: await asyncio.sleep(0.1)
            return "fail"
        r = await asyncio.gather(*[one(i) for i in range(6)]); print(r)
        v = await app.get_room(hotel, "101"); print(v)
        assert all(x == "ok" for x in r) and all(f"n{i}" in v.housekeeping_notes for i in range(6))
        await asyncio.wait_for(w, 60); print("seen", seen)
        v = await app.change_room(hotel, "101", RoomChange(mark_cleaned=True)); print(v)
asyncio.run(main())
