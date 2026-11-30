import asyncio

from travel_assistant.flow import ConversationConfig

from .conftest import until


def texts(messages, role=None):
    return [m.text for m in messages if role is None or m.role == role]


async def idle_with(ctl, emp, total):
    async def check():
        s = await ctl.snapshot(emp)
        return s if s.turn.status == "idle" and s.total_messages >= total and not s.queued else None
    return await until(check, what=f"idle with {total} messages")


async def pending_approval(ctl, emp):
    async def check():
        return (await ctl.snapshot(emp)).pending_approval
    return await until(check, what="pending approval")


async def test_answers_and_model_switch_applies_to_next_answer(ctl, emp):
    await ctl.start_conversation(emp)
    first = await ctl.send_message(emp, "hello")
    assert first.accepted and first.queued >= 0
    await idle_with(ctl, emp, 2)
    assert (await ctl.set_model(emp, "careful")).accepted
    assert not (await ctl.set_model(emp, "huge")).accepted
    await ctl.send_message(emp, "hello again")
    s = await idle_with(ctl, emp, 4)
    answers = texts(s.recent_messages, "assistant")
    assert answers[0].startswith("[fast]") and answers[1].startswith("[careful]")
    assert s.model == "careful"


async def test_messages_sent_while_busy_are_answered_in_order(app, ctl, emp):
    app.services.model_delay = 0.05
    await ctl.start_conversation(emp)
    for word in ("one", "two", "three"):
        assert (await ctl.send_message(emp, word)).accepted
    s = await idle_with(ctl, emp, 6)
    assert texts(s.recent_messages, "user") == ["one", "two", "three"]
    assert [t.split("said: ")[1] for t in texts(s.recent_messages, "assistant")] == ["one", "two", "three"]


async def test_duplicate_send_with_same_message_id_is_applied_once(ctl, emp):
    await ctl.start_conversation(emp)
    await ctl.send_message(emp, "once", message_id="m-1")
    await ctl.send_message(emp, "once", message_id="m-1")
    s = await idle_with(ctl, emp, 2)
    assert texts(s.recent_messages, "user") == ["once"]


async def test_booking_needs_approval_and_charges_once(app, ctl, emp):
    await ctl.start_conversation(emp)
    await ctl.send_message(emp, "book UA100")
    approval = await pending_approval(ctl, emp)
    assert approval.tool_name == "book_flight" and "UA100" in approval.description
    assert app.services.book_calls == [] or all(emp not in r for r in app.services.book_calls)
    assert (await ctl.approve(emp, approval.call_id)).accepted
    await ctl.approve(emp, approval.call_id)  # a double click: at most one decision is used
    s = await idle_with(ctl, emp, 4)
    assert not (await ctl.approve(emp, approval.call_id)).accepted  # nothing is waiting any more
    assert any("Booked UA100" in t for t in texts(s.recent_messages, "tool"))
    mine = [r for r in app.services.charges if emp in r]
    assert len(mine) == 1


async def test_rejected_booking_does_not_charge(app, ctl, emp):
    await ctl.start_conversation(emp)
    await ctl.send_message(emp, "book DL200")
    approval = await pending_approval(ctl, emp)
    await ctl.reject(emp, approval.call_id)
    s = await idle_with(ctl, emp, 4)
    assert any("declined" in t for t in texts(s.recent_messages, "tool"))
    assert not [r for r in app.services.book_calls if emp in r]


async def test_booking_timeout_after_booking_retries_same_reference_without_double_charge(app, ctl, emp):
    app.services.timeouts_after_booking = 2
    await ctl.start_conversation(emp)
    await ctl.send_message(emp, "book UA100")
    approval = await pending_approval(ctl, emp)
    await ctl.approve(emp, approval.call_id)
    s = await idle_with(ctl, emp, 4)
    calls = [r for r in app.services.book_calls if emp in r]
    assert len(calls) == 3 and len(set(calls)) == 1  # same caller reference on every retry
    assert len([r for r in app.services.charges if emp in r]) == 1
    assert any("Booked UA100" in t for t in texts(s.recent_messages, "tool"))


async def test_exhausted_retries_reconcile_with_the_service(app, ctl, emp):
    app.services.timeouts_after_booking = 99
    await ctl.start_conversation(emp)
    await ctl.send_message(emp, "book UA100")
    await ctl.approve(emp, (await pending_approval(ctl, emp)).call_id)
    s = await idle_with(ctl, emp, 4)
    assert any("confirmed by lookup" in t for t in texts(s.recent_messages, "tool"))
    assert len([r for r in app.services.charges if emp in r]) == 1


async def test_cancel_credits_once(app, ctl, emp):
    await ctl.start_conversation(emp)
    await ctl.send_message(emp, "book UA100")
    await ctl.approve(emp, (await pending_approval(ctl, emp)).call_id)
    await idle_with(ctl, emp, 4)
    reference = next(r for r in app.services.charges if emp in r)
    await ctl.send_message(emp, f"cancel {reference}")
    approval = await pending_approval(ctl, emp)
    assert approval.tool_name == "cancel_booking"
    await ctl.approve(emp, approval.call_id)
    await idle_with(ctl, emp, 8)
    assert len([r for r in app.services.credits if emp in r]) == 1


async def test_careful_model_reads_policy_before_booking(app, ctl, emp):
    await ctl.set_model(emp, "careful") if False else None
    await ctl.start_conversation(emp)
    await ctl.set_model(emp, "careful")
    await ctl.send_message(emp, "book UA100")
    approval = await pending_approval(ctl, emp)
    s = await ctl.snapshot(emp)
    assert any(m.tool_name == "read_travel_policy" for m in s.recent_messages)
    await ctl.reject(emp, approval.call_id)
    await idle_with(ctl, emp, 6)


async def test_stop_ends_the_answer_at_once_and_the_queue_continues(app, ctl, emp):
    app.services.model_delay = 0.2
    started = asyncio.Event()
    app.services.on_model_chunk = started.set
    await ctl.start_conversation(emp)
    await ctl.send_message(emp, "a very long answer please please please")
    await ctl.send_message(emp, "second question")
    await asyncio.wait_for(started.wait(), 20)
    turn_id = (await ctl.snapshot(emp)).turn.turn_id
    app.services.model_delay = 0.0
    assert (await ctl.stop(emp, turn_id)).accepted
    s = await idle_with(ctl, emp, 4)
    assert "Answer stopped by the employee." in texts(s.recent_messages, "system")
    assert texts(s.recent_messages, "user") == ["a very long answer please please please", "second question"]
    assert texts(s.recent_messages, "assistant")[-1].endswith("second question")
    assert not (await ctl.stop(emp, turn_id)).accepted  # stale stop is ignored


async def test_stop_while_waiting_for_approval_cancels_the_call(app, ctl, emp):
    await ctl.start_conversation(emp)
    await ctl.send_message(emp, "book UA100")
    approval = await pending_approval(ctl, emp)
    assert (await ctl.stop(emp, approval.turn_id)).accepted
    s = await idle_with(ctl, emp, 4)
    assert any("Canceled" in t for t in texts(s.recent_messages, "tool"))
    assert s.pending_approval is None
    assert not (await ctl.approve(emp, approval.call_id)).accepted
    assert not [r for r in app.services.book_calls if emp in r]


async def test_stop_during_booking_lets_it_finish_and_keeps_the_result(app, ctl, emp):
    app.services.tool_delay = 0.5
    started = asyncio.Event()
    app.services.on_write_started = lambda ref: started.set() if emp in ref else None
    await ctl.start_conversation(emp)
    await ctl.send_message(emp, "book UA100")
    approval = await pending_approval(ctl, emp)
    await ctl.approve(emp, approval.call_id)
    await asyncio.wait_for(started.wait(), 20)
    assert (await ctl.stop(emp, approval.turn_id)).accepted
    s = await idle_with(ctl, emp, 4)
    tools = texts(s.recent_messages, "tool")
    assert any("Booked UA100" in t for t in tools)
    assert not any("Canceled" in t for t in tools)
    assert "Answer stopped by the employee." in texts(s.recent_messages, "system")
    assert len([r for r in app.services.charges if emp in r]) == 1
    assert len([r for r in app.services.book_calls if emp in r]) == 1


async def test_reload_shows_history_and_waiting_approval(ctl, emp):
    await ctl.start_conversation(emp)
    await ctl.send_message(emp, "hello")
    await idle_with(ctl, emp, 2)
    await ctl.send_message(emp, "book UA100")
    approval = await pending_approval(ctl, emp)
    again = await ctl.snapshot(emp)  # a fresh read, as after a reload
    assert again.pending_approval == approval
    assert texts(again.recent_messages, "user") == ["hello", "book UA100"]
    await ctl.reject(emp, approval.call_id)
    await idle_with(ctl, emp, 6)


async def test_long_history_is_paged_and_the_model_gets_summary_plus_recent(app, ctl, emp):
    config = ConversationConfig(employee_id=emp, chunk_size=20, compact_at=6, keep_recent=3)
    await ctl.start_conversation(emp, config)
    n = 25
    for i in range(n):
        await ctl.send_message(emp, f"message {i}")
    s = await idle_with(ctl, emp, 2 * n)
    assert s.summary_through > 0
    assert max(app.services.context_sizes[-2 * n:]) <= config.compact_at + 6  # never the whole history
    # walk every page from newest to oldest: nothing is lost, nothing repeated
    seen, token = [], "current"
    while True:
        page = await ctl.history_page(emp, token)
        assert len(page.messages) <= config.chunk_size
        seen = page.messages + seen
        if not page.older_page_token:
            break
        token = page.older_page_token
    assert [m.seq for m in seen] == list(range(2 * n))
    assert texts(seen, "user") == [f"message {i}" for i in range(n)]
