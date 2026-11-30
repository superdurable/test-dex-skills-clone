"""Run the controller's integration checks against an isolated local Dex."""

import asyncio
import os
from pathlib import Path
from uuid import uuid4

from dex import FlowNotActiveOrNotFoundError, FlowStatus, RpcLockConflictError

from controller import serve_controller
from gym_flow import Member, MemberChangeStatus, MemberPatch


async def verify(address: str) -> None:
    suffix = uuid4().hex
    gym_id = f"verify-{suffix}"
    cache = Path(".local/verify-cache")
    async with serve_controller(address, cache) as controller:
        gym = await controller.join(gym_id)
        other = await controller.join(f"other-{suffix}")
        assert (await controller.status(gym_id)).status is FlowStatus.RUNNING
        empty_page = await controller.check_in_page(gym)
        assert empty_page.entries == []

        member = Member(" abc-12345 ", "Morgan Lee", "Standard", "2026-01-15", True)
        assert (await controller.register_member(gym, member)).status is MemberChangeStatus.SAVED
        assert (await controller.register_member(gym, member)).status is MemberChangeStatus.ALREADY_REGISTERED
        assert (await controller.lookup_member(gym, "ABC-12345")).name == "Morgan Lee"
        assert await controller.lookup_member(other, "ABC-12345") is None

        registrations = await asyncio.gather(*(
            controller.register_member(gym, Member(f"desk-{i}", f"Member {i}", "Standard", "2026-01-15", False))
            for i in range(12)
        ))
        assert all(item.status is MemberChangeStatus.SAVED for item in registrations)
        updated = await asyncio.gather(*(
            controller.update_member(gym, MemberPatch(f"DESK-{i}", tier="Plus"))
            for i in range(12)
        ))
        assert all(item.member.tier == "Plus" for item in updated)
        missing = await controller.update_member(gym, MemberPatch("missing", tier="Plus"))
        assert missing.status is MemberChangeStatus.NOT_FOUND

        patches = (
            MemberPatch("ABC-12345", name="Morgan Chen"),
            MemberPatch(" aBc -12345 ", belay_certified=False),
        )
        results = await asyncio.gather(*(
            controller.update_member(gym, patch) for patch in patches
        ), return_exceptions=True)
        for patch, result in zip(patches, results):
            if isinstance(result, RpcLockConflictError):
                result = await controller.update_member(gym, patch)
            if isinstance(result, BaseException):
                raise result
            assert result.status is MemberChangeStatus.SAVED
        morgan = await controller.lookup_member(gym, "abc-12345")
        assert (morgan.name, morgan.belay_certified) == ("Morgan Chen", False)

        first = await controller.check_in(gym, "abc-12345", request_id="check-in-1")
        assert await controller.check_in(gym, "ABC-12345", request_id="check-in-1") == first
        assert first.sequence == 1
        concurrent = await asyncio.gather(*(
            controller.check_in(gym, "abc-12345") for _ in range(12)
        ))
        assert sorted(item.sequence for item in concurrent) == list(range(2, 14))
        for _ in range(92):
            await controller.check_in(gym, "abc-12345")
        page = await controller.check_in_page(gym)
        older = await controller.check_in_page(gym, page.older)
        assert [item.sequence for item in page.entries] == list(range(105, 5, -1))
        assert [item.sequence for item in older.entries] == list(range(5, 0, -1))
        assert older.older is None
        assert (await controller.check_in_page(other)).entries == []
        assert await controller.check_in_page(gym, empty_page.cursor) == empty_page
        await controller.leave(other)

    # A replacement Worker reads the same committed data and cursors.
    async with serve_controller(address, cache) as controller:
        assert await controller.lookup_member(gym, "ABC-12345") == morgan
        for _ in range(100):
            await controller.check_in(gym, "abc-12345")
        assert await controller.check_in_page(gym, page.cursor) == page
        assert await controller.check_in_page(gym, older.cursor) == older
        fresh = await controller.check_in_page(gym)
        assert [item.sequence for item in fresh.entries] == list(range(205, 105, -1))
        assert [item.time for item in fresh.entries] == sorted(
            (item.time for item in fresh.entries), reverse=True
        )
        assert await controller.leave(gym) is FlowStatus.COMPLETED
        assert (await controller.status(gym_id)).status is FlowStatus.COMPLETED
        for operation in (
            lambda: controller.lookup_member(gym, "abc-12345"),
            lambda: controller.check_in_page(gym, page.cursor),
            lambda: controller.update_member(gym, MemberPatch("ABC-12345", tier="Plus")),
            lambda: controller.check_in(gym, "ABC-12345"),
        ):
            try:
                await operation()
            except FlowNotActiveOrNotFoundError:
                continue
            raise AssertionError("Closed gym accepted a fresh staff operation")

    print("Passed local Dex integration checks")


if __name__ == "__main__":
    asyncio.run(verify(os.environ["GYM_DEX_ADDRESS"]))
