"""Demo: python -m gymapp [server_address]"""
import asyncio
import sys

from .controller import GymController


async def main(addr: str) -> None:
    c = GymController(addr)
    await c.start()
    try:
        await c.open_gym("downtown")
        print(await c.register_member("downtown", " abc-12345", "Ada", "standard", "2026-01-02"))
        print(await c.update_member("downtown", "ABC-12345", belay_certified=True))
        print(await c.get_member("downtown", "abc-12345"))
        for _ in range(3):
            await c.check_in("downtown", "abc-12345")
        print(await c.get_log_page("downtown"))
        await c.close_gym("downtown")
    finally:
        await c.stop()


asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"))
