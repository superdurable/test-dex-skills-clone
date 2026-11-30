"""Minimal controller: starts the gym process, triggers every action, reads state.

Needs a Dex Server:  dexcli dev   (gRPC on 127.0.0.1:8801)
Run:                 .venv/bin/python controller.py [server_address]
"""
import asyncio
import sys
import tempfile

from gymapp.gym_flow import RegisterMember, UpdateMember
from gymapp.gym_service import GymService, TryAgain


async def main(address: str) -> None:
    gym = "demo-" + tempfile.mktemp(prefix="")[-8:]  # unique per run
    svc = GymService(address, tempfile.mkdtemp(prefix="gym-cache-"))
    await svc.start()
    try:
        await svc.open_gym(gym, "Demo Gym")
        print("register:", await svc.register_member(
            gym, RegisterMember(" abc-12345", "Ada", "standard", "2026-01-05", False)))
        print("duplicate:", (await svc.register_member(
            gym, RegisterMember("ABC-12345", "Ada", "standard"))).status)
        print("lookup:", await svc.get_member(gym, "ABC-12345 "))

        async def update(i: int):
            try:
                return (await svc.update_member(
                    gym, UpdateMember("abc-12345", tier="premium", belay_certified=(i % 2 == 0)))).status
            except TryAgain:
                return "try_again"
        print("concurrent updates:", await asyncio.gather(*(update(i) for i in range(4))))
        print("after:", await svc.get_member(gym, "abc-12345"))

        for i in range(250):
            await svc.record_check_in(gym, "abc-12345", f"2026-02-01T10:{i // 60:02d}:{i % 60:02d}+00:00")
        # check-ins are applied asynchronously; poll briefly for the log to settle
        for _ in range(100):
            page = await svc.get_check_in_page(gym)
            older = page.next_token
            if older and len((await svc.get_check_in_page(gym, older)).entries) == 100 and \
                    (await svc.get_check_in_page(gym, (await svc.get_check_in_page(gym, older)).next_token)).entries and len(page.entries) == 50:
                break
            await asyncio.sleep(0.2)
        page, n = await svc.get_check_in_page(gym), 1
        while True:
            print(f"page {n}: {len(page.entries)} entries, newest {page.entries[0].at if page.entries else None}")
            if not page.next_token:
                break
            page, n = await svc.get_check_in_page(gym, page.next_token), n + 1
        print("same page again equal:",
              await svc.get_check_in_page(gym, page.next_token or "000000000000")
              == await svc.get_check_in_page(gym, page.next_token or "000000000000"))
        await svc.close_gym(gym)
        print("gym closed")
    finally:
        await svc.close()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"))
