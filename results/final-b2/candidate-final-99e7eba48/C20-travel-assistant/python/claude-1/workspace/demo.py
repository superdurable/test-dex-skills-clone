"""End-to-end walk through every user action against a running Dex Server.

    dexcli dev -dex-port 8811 &
    python demo.py 127.0.0.1:8811

Every external service is a fixed-result fake. The script asserts as it goes.
"""

import asyncio
import sys
import tempfile
from uuid import uuid4

from travel_assistant.app import TravelApplication
from travel_assistant.controller import TravelController
from travel_assistant.models import AWAITING_APPROVAL, IDLE
from travel_assistant.services import FakeLanguageModel, FakeTravelServices, Services


async def until(controller, employee, predicate, what, tries=120):
    for _ in range(tries):
        snap = await controller.snapshot(employee)
        if predicate(snap):
            return snap
        await asyncio.sleep(0.25)
    raise AssertionError(f"timed out waiting for {what}: {snap}")


async def full_history(controller, employee):
    pages, token = [], "current"
    while token:
        page = await controller.history_page(employee, token)
        assert page.found, page
        pages.append(page)
        token = page.older_token
    return [m for page in reversed(pages) for m in page.messages], pages


async def main(server: str) -> None:
    services = Services(
        model=FakeLanguageModel(chunk_delay=0.3),
        travel=FakeTravelServices(delay=1.0, timeout_after_booking=frozenset({"FL-TIMEOUT"})),
    )
    with tempfile.TemporaryDirectory() as cache_dir:
        async with TravelApplication(server, cache_dir, services) as app:
            c = TravelController(app)
            emp = f"emp-{uuid4().hex[:8]}"
            await c.start_conversation(emp)
            await c.start_conversation(emp)  # starting twice is harmless

            # 1. plain answer, live stream, fast model
            await c.send_message(emp, "hello there")
            await until(c, emp, lambda s: s.turn_id == 1 and s.status == IDLE, "first answer")
            events, _ = await c.read_answer_events(emp)
            assert any(e.kind == "delta" for e in events) and events[-1].kind == "completed", events
            assert "fast-model" in services.model.calls[0]
            print("1 ok: streamed answer, events:", len(events))

            # 2. read-only tools: search flights and policy
            await c.send_message(emp, "please search flights to New York")
            await c.send_message(emp, "what is the travel policy?")  # queued behind the first
            snap = await c.snapshot(emp)
            print("  queued while answering:", [m.text for m in snap.queued_messages])
            await until(c, emp, lambda s: s.turn_id == 3 and s.status == IDLE, "two answers in order")
            msgs, _ = await full_history(c, emp)
            users = [m.text for m in msgs if m.role == "user"]
            assert users == ["hello there", "please search flights to New York", "what is the travel policy?"], users
            print("2 ok: answered in order")

            # 3. model switch applies from the next answer
            await c.send_message(emp, "tell me something")
            await c.set_model_mode(emp, "careful")  # during the answer: must not affect it
            await until(c, emp, lambda s: s.turn_id == 4 and s.status == IDLE, "turn 4")
            await c.send_message(emp, "and now?")
            await until(c, emp, lambda s: s.turn_id == 5 and s.status == IDLE, "turn 5")
            assert services.model.calls[-1] == "careful-model" and "fast-model" == services.model.calls[-2], services.model.calls
            await c.set_model_mode(emp, "fast")
            print("3 ok: model switch from next answer")

            # 4. booking: approval needed, booking runs once, reload shows the pending approval
            await c.send_message(emp, "book FL-200 please")
            snap = await until(c, emp, lambda s: s.status == AWAITING_APPROVAL, "approval request")
            assert services.travel.charge_events == [], "nothing charged before approval"
            reloaded = await c.snapshot(emp)  # a reload sees the same waiting approval
            assert reloaded.approval == snap.approval and snap.approval.call_id
            wrong = await c.decide_approval(emp, snap.approval.call_id, "bogus-digest", True)
            assert not wrong.accepted
            ok = await c.decide_approval(emp, snap.approval.call_id, snap.approval.digest, True)
            assert ok.accepted
            await c.decide_approval(emp, snap.approval.call_id, snap.approval.digest, True)  # double click
            await until(c, emp, lambda s: s.turn_id == 6 and s.status == IDLE, "booking done")
            assert len(services.travel.charge_events) == 1, services.travel.charge_events
            print("4 ok: one charge:", services.travel.charge_events)

            # 5. booking service times out after booking: same reference, still one charge
            await c.send_message(emp, "book FL-TIMEOUT")
            snap = await until(c, emp, lambda s: s.status == AWAITING_APPROVAL, "approval 2")
            await c.decide_approval(emp, snap.approval.call_id, snap.approval.digest, True)
            await until(c, emp, lambda s: s.turn_id == 7 and s.status == IDLE, "timeout booking done", tries=200)
            assert len(services.travel.charge_events) == 2, services.travel.charge_events
            assert len(set(services.travel.requests)) < len(services.travel.requests), "retry reused the reference"
            print("5 ok: timeout retried with same reference, charges:", len(services.travel.charge_events))

            # 6. denial, then cancellation with approval
            await c.send_message(emp, "cancel BK-FL-200-001")
            snap = await until(c, emp, lambda s: s.status == AWAITING_APPROVAL, "approval 3")
            await c.decide_approval(emp, snap.approval.call_id, snap.approval.digest, False)
            await until(c, emp, lambda s: s.turn_id == 8 and s.status == IDLE, "denied")
            assert len(services.travel.charge_events) == 2
            await c.send_message(emp, "cancel BK-FL-200-001")
            snap = await until(c, emp, lambda s: s.status == AWAITING_APPROVAL and s.turn_id == 9, "approval 4")
            await c.decide_approval(emp, snap.approval.call_id, snap.approval.digest, True)
            await until(c, emp, lambda s: s.turn_id == 9 and s.status == IDLE, "cancel done")
            assert services.travel.charge_events[-1].startswith("credit:") and len(services.travel.charge_events) == 3
            print("6 ok: denial and cancellation")

            # 7. Stop during the model answer
            await c.send_message(emp, "tell me a long story")
            await until(c, emp, lambda s: s.status != IDLE, "answering")
            await asyncio.sleep(0.5)
            assert (await c.stop(emp)).stopping
            await until(c, emp, lambda s: s.turn_id == 10 and s.status == IDLE, "stopped")
            msgs, _ = await full_history(c, emp)
            assert msgs[-1].outcome == "stopped"
            assert not (await c.stop(emp)).stopping  # nothing to stop now
            print("7 ok: stop during answer")

            # 8. Stop while waiting for approval: nothing runs
            await c.send_message(emp, "book FL-100")
            snap = await until(c, emp, lambda s: s.status == AWAITING_APPROVAL, "approval 5")
            await c.stop(emp)
            await until(c, emp, lambda s: s.turn_id == 11 and s.status == IDLE, "stopped approval")
            late = await c.decide_approval(emp, snap.approval.call_id, snap.approval.digest, True)
            assert not late.accepted
            assert len(services.travel.charge_events) == 3
            print("8 ok: stop while awaiting approval")

            # 9. Stop while the booking is running: it finishes and its result is kept
            await c.send_message(emp, "book FL-100")
            snap = await until(c, emp, lambda s: s.status == AWAITING_APPROVAL and s.turn_id == 12, "approval 6")
            await c.decide_approval(emp, snap.approval.call_id, snap.approval.digest, True)
            while "book:" + snap.approval.reference not in services.travel.requests:
                await asyncio.sleep(0.05)
            await c.stop(emp)
            await until(c, emp, lambda s: s.turn_id == 12 and s.status == IDLE, "stopped after booking")
            assert len(services.travel.charge_events) == 4
            msgs, _ = await full_history(c, emp)
            result = [m for m in msgs if m.role == "tool_result" and m.call_id == snap.approval.call_id]
            assert result and result[0].outcome == "ok" and msgs[-1].outcome == "stopped", msgs[-3:]
            print("9 ok: stop during booking keeps the result")

            # 10. long history: paging and summary
            for i in range(30):
                await c.send_message(emp, f"note {i}")
            await until(c, emp, lambda s: s.turn_id == 42 and s.status == IDLE, "bulk", tries=400)
            snap = await c.snapshot(emp)
            msgs, pages = await full_history(c, emp)
            assert [m.seq for m in msgs] == list(range(snap.message_count)), "history complete and ordered"
            assert snap.chunk_index >= 1 and len(pages) == snap.chunk_index + 1 and snap.has_summary
            assert len(services.model.last_context) <= 60
            print(f"10 ok: {snap.message_count} messages in {len(pages)} pages; model got "
                  f"{len(services.model.last_context)} + summary ({len(services.model.last_summary)} chars)")
            print("ALL OK")


asyncio.run(main(sys.argv[1] if len(sys.argv) > 1 else "127.0.0.1:8801"))
