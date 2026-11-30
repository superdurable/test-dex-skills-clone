"""Minimal controller: starts the process, triggers every action, reads state.

Requires a Dex Server:  dexcli dev   (default 127.0.0.1:8801)
Run:                    uv run python -m gymdex.controller [server_address]
"""
from __future__ import annotations

import asyncio
import sys
import tempfile

from dex import (
    AsyncClient, AsyncWorker, BlobCacheConfig, ClientOptions, PullWorkerOptions,
    Registry, WorkerOptions, open_blob_cache,
)

from .desk import GymDesk, MemberBusyError
from .gym_flow import GymFlow


async def run(server_address: str, gym_id: str) -> None:
    flow = GymFlow()
    with tempfile.TemporaryDirectory() as cache_dir:
        cache = open_blob_cache(BlobCacheConfig(cache_dir, 1 << 28))
        registry = Registry([flow], allow_async_handlers=True)
        worker = AsyncWorker(registry, cache, WorkerOptions(
            server_address=server_address, pull=PullWorkerOptions(max_concurrent_tasks=8)))
        client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
        task = asyncio.create_task(worker.start())
        try:
            await worker.wait_pull_registered(timeout=30)
            await scenario(GymDesk(client, flow), gym_id)
        finally:
            await worker.close()
            await task
            await client.close()
            cache.close()


async def scenario(desk: GymDesk, gym: str) -> None:
    print("open gym:", await desk.open_gym(gym))
    print("register:", await desk.register_member(gym, " abc-12345", "Ada Lovelace", "gold", "2026-01-15"))
    print("register again:", (await desk.register_member(gym, "ABC-12345", "X", "basic", "2026-01-15")).status)
    # different members at the same moment
    outs = await asyncio.gather(*[
        desk.register_member(gym, f"m-{i:05d}", f"Member {i}", "basic", "2026-02-01") for i in range(20)])
    print("20 concurrent registrations:", sorted({o.status for o in outs}))
    print("update:", await desk.update_member(gym, "abc-12345", belay_certified=True, tier="platinum"))
    # same member at the same moment: nothing lost; a loser may be told to retry
    results = await asyncio.gather(
        desk.update_member(gym, "ABC-12345", name="Ada L."),
        desk.update_member(gym, "ABC-12345", waiver_signed_on="2026-06-01"),
        return_exceptions=True)
    print("concurrent updates:", [r.status if not isinstance(r, MemberBusyError) else "busy" for r in results])
    print("lookup:", await desk.get_member(gym, "  Abc-12345 "))
    print("lookup unknown:", await desk.get_member(gym, "zzz-1"))
    for i in range(250):
        await desk.check_in(gym, f"m-{i % 20:05d}", f"2026-03-01T08:{i // 60:02d}:{i % 60:02d}+00:00")
    await asyncio.sleep(2)  # let the log consumer drain (demo only)
    page = await desk.get_check_in_page(gym)
    print("newest page:", len(page.entries), page.entries[0].sequence, "..", page.entries[-1].sequence)
    again = await desk.get_check_in_page(gym)
    assert again == page
    older = await desk.get_check_in_page(gym, page.older_page_token)
    print("older page :", len(older.entries), older.entries[0].sequence, "..", older.entries[-1].sequence)
    last = await desk.get_check_in_page(gym, older.older_page_token)
    print("last page  :", len(last.entries), last.older_page_token)
    await desk.close_gym(gym)
    print("gym closed")


if __name__ == "__main__":
    import uuid
    asyncio.run(run(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801", f"demo-{uuid.uuid4().hex[:8]}"))
