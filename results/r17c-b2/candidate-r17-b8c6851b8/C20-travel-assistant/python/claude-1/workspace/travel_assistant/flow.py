"""TravelAssistantFlow: one durable conversation per employee, alive for years."""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

from dex import (
    AsyncContext, Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema,
    RPCResult, RetryPolicy, Step, StepDecision, StepList, StepMovement, StepOptions,
    Stream, Wait, dead_end, go_to, rpc,
)

from . import services
from .models import (
    CHUNK_SIZE, RECENT_KEEP, RECENT_LIMIT, Decision, Message, Meta, ModelResult, Pending,
    QueuedMessage, SendInput, StreamEvent, SummaryResult, ToolCall, ToolResult, ToolRun, Turn,
    TurnRef, View,
)

# ---- durable state -------------------------------------------------------------------
META = Attribute("meta", Meta)
RECENT = Attribute("recent", list[Message])  # messages not yet summarized (bounded by compaction)
TAIL = Attribute("history-tail", list[Message])  # newest, not yet sealed history page
HISTORY = AttributeMap("history", list[Message])  # sealed pages, key = zero-padded page index
TURN = Attribute("turn", Turn)  # the lock attribute: guards every read-modify-write below
MODEL = Attribute("model-setting", str)
INBOX = Channel("inbox", QueuedMessage)  # employee messages waiting, FIFO
APPROVALS = Channel("approvals", Decision)
LIVE = Stream("live", StreamEvent, 1 << 20)

WRITE_TOOLS = {"book_flight", "cancel_booking"}
LOCK = (TURN.lock(),)
SYSTEM = "You are a corporate travel assistant. Use tools when needed; booking and cancelling need the employee's approval."


def page_key(index: int) -> str:
    return f"{index:08d}"


def employee_of(flow_id: str) -> str:
    return flow_id.removeprefix("travel-assistant-")


def _meta(c) -> Meta:
    return META.get(c) or Meta()


def _turn(c) -> Turn:
    return TURN.get(c) or Turn()


def _clip(text: str, n: int = 1500) -> str:
    return text if len(text) <= n else text[:n] + "…[truncated]"


def append_messages(c, new: list[Message]) -> None:
    """Append to the full history (paged chunks) and to the model-visible recent window."""
    meta, recent, tail = _meta(c), list(RECENT.get(c) or []), list(TAIL.get(c) or [])
    seq, sealed = meta.next_seq, meta.sealed_chunks
    for m in new:
        m = Message(seq, m.role, _clip(m.content), m.tool_calls, m.tool_call_id, m.turn)
        seq += 1
        recent.append(m)
        tail.append(m)
        if len(tail) >= CHUNK_SIZE:
            HISTORY.set(c, page_key(sealed), tail[:CHUNK_SIZE])
            tail, sealed = tail[CHUNK_SIZE:], sealed + 1
    RECENT.set(c, recent)
    TAIL.set(c, tail)
    META.set(c, Meta(seq, sealed, meta.summary, meta.summarized_upto))


def finish_turn(c, turn: Turn) -> StepDecision:
    TURN.set(c, Turn(turn.turn_id, "idle", turn.model))
    if len(RECENT.get(c) or []) > RECENT_LIMIT:
        return go_to(Summarize, None)
    return go_to(AwaitMessage, None)


def resolve_stop(c, turn: Turn) -> StepDecision:
    """End a stopped turn once no approved write is in flight. Idempotent."""
    LIVE.write(c, StreamEvent(turn.turn_id, "stopped"))
    out: list[Message] = []
    if turn.open_call_id:
        out.append(Message(role="tool", content="Not executed: the employee pressed Stop.", tool_call_id=turn.open_call_id, turn=turn.turn_id))
    out.append(Message(role="notice", content="Answer stopped by the employee.", turn=turn.turn_id))
    append_messages(c, out)
    return finish_turn(c, turn)


def current(c, turn_id: int) -> Turn | None:
    t = _turn(c)
    return t if t.turn_id == turn_id and t.status != "idle" else None


def llm_messages(c) -> list[dict]:
    meta = _meta(c)
    system = SYSTEM + (f"\nSummary of the earlier conversation: {meta.summary}" if meta.summary else "")
    out: list[dict] = [{"role": "system", "content": system}]
    msgs = [m for m in (RECENT.get(c) or []) if m.role != "notice"]
    while msgs and msgs[0].role == "tool":
        msgs = msgs[1:]
    for m in msgs:
        d: dict = {"role": m.role, "content": m.content}
        if m.tool_calls:
            d["content"] = m.content or None
            d["tool_calls"] = [{"id": t.id, "type": "function", "function": {"name": t.name, "arguments": t.arguments}} for t in m.tool_calls]
        if m.role == "tool":
            d["tool_call_id"] = m.tool_call_id
        out.append(d)
    return out


def describe(call: ToolCall) -> str:
    try:
        args = json.loads(call.arguments or "{}")
    except ValueError:
        args = {}
    pretty = ", ".join(f"{k}={v}" for k, v in args.items())
    return f"{'Book flight' if call.name == 'book_flight' else 'Cancel booking'} ({pretty})"


# ---- Steps -----------------------------------------------------------------------------
class AwaitMessage(Step[None]):
    """Idle: wait for the next employee message (FIFO) and start its answer."""

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(INBOX.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCK)

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:  # type: ignore[override]
        msg = INBOX.results(context)[0]
        turn = _turn(context)
        model = MODEL.get(context) or "fast"  # model switch takes effect here, at the next answer
        tid = turn.turn_id + 1
        TURN.set(context, Turn(tid, "model", model))
        append_messages(context, [Message(role="user", content=msg.text, turn=tid)])
        return go_to(CallModel, TurnRef(tid))


class CallModel(Step[TurnRef]):
    """Calls the language model and streams the text. No lock; cancelled by Stop."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=5), heartbeat_timeout=timedelta(minutes=5),
                           execute_retry=RetryPolicy(maximum_attempts=5))

    async def execute(self, context: AsyncContext, input: TurnRef) -> StepDecision:  # type: ignore[override]
        turn = current(context, input.turn_id)
        if turn is None or turn.stop_requested:
            return dead_end()

        def delta(text: str) -> None:
            LIVE.write(context, StreamEvent(input.turn_id, "delta", text))

        text, calls = await services.stream_completion(
            turn.model, llm_messages(context), delta, context.is_cancellation_requested)
        return go_to(CommitModelResult, ModelResult(input.turn_id, text, calls[:1]))


class CommitModelResult(Step[ModelResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCK)

    async def execute(self, context: AsyncContext, input: ModelResult) -> StepDecision:  # type: ignore[override]
        turn = current(context, input.turn_id)
        if turn is None:
            return dead_end()
        if turn.stop_requested:
            return go_to(ResolveStopped, TurnRef(turn.turn_id))
        append_messages(context, [Message(role="assistant", content=input.content, tool_calls=input.tool_calls, turn=turn.turn_id)])
        if not input.tool_calls:
            LIVE.write(context, StreamEvent(turn.turn_id, "end"))
            return finish_turn(context, turn)
        call = input.tool_calls[0]
        key = f"{context.flow_id}:t{turn.turn_id}:r{turn.round}"
        if call.name in WRITE_TOOLS:
            pending = Pending(key, call.id, call.name, call.arguments, describe(call))
            TURN.set(context, Turn(turn.turn_id, "awaiting_approval", turn.model, turn.round, False, [pending], call.id, ""))
            return go_to(AwaitApproval, TurnRef(turn.turn_id))
        TURN.set(context, Turn(turn.turn_id, "tool", turn.model, turn.round, False, [], call.id, ""))
        return go_to(RunReadTool, ToolRun(turn.turn_id, call.id, call.name, call.arguments, key))


class RunReadTool(Step[ToolRun]):
    """Search flights / read policy: safe to repeat, cancelled by Stop."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RetryPolicy(maximum_attempts=4)).on_execute_failure_proceed_to(RecoverTool)

    async def execute(self, context: AsyncContext, input: ToolRun) -> StepDecision:  # type: ignore[override]
        out = await services.run_tool(input.name, json.loads(input.arguments or "{}"), reference=input.request_id,
                                      request_id=input.request_id, employee=employee_of(context.flow_id))
        return go_to(CommitToolResult, ToolResult(input.turn_id, input.call_id, out))


class AwaitApproval(Step[TurnRef]):
    """Waits (for as long as it takes) for the employee's decision on the exact pending request."""

    def wait_for(self, context: Context, input: TurnRef) -> Wait:
        return Wait.until(APPROVALS.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCK)

    async def execute(self, context: AsyncContext, input: TurnRef) -> StepDecision:  # type: ignore[override]
        decision = APPROVALS.results(context)[0]
        turn = current(context, input.turn_id)
        if turn is None or turn.status != "awaiting_approval" or not turn.pending:
            return dead_end()
        if turn.stop_requested:
            return go_to(ResolveStopped, input)
        p = turn.pending[0]
        if decision.request_id != p.request_id:  # stale decision from an earlier request
            return go_to(AwaitApproval, input)
        if decision.approved:
            # Admitted: from this commit on the call is in flight and Stop will not undo it.
            TURN.set(context, Turn(turn.turn_id, "tool", turn.model, turn.round, False, [], p.call_id, p.call_id))
            return go_to(RunBooking, ToolRun(turn.turn_id, p.call_id, p.name, p.arguments, p.request_id))
        append_messages(context, [Message(role="tool", content="The employee declined this request. Nothing was executed.", tool_call_id=p.call_id, turn=turn.turn_id)])
        TURN.set(context, Turn(turn.turn_id, "model", turn.model, turn.round + 1))
        return go_to(CallModel, input)


class RunBooking(Step[ToolRun]):
    """Charges / credits the company card. Never cancelled by Stop. The caller-chosen reference
    makes every retry (e.g. after a gateway timeout that already applied) the same request."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_method_timeout=timedelta(minutes=2), heartbeat_timeout=timedelta(minutes=2),
                           execute_retry=RetryPolicy(maximum_attempts=12, total_duration=timedelta(hours=1))
                           ).on_execute_failure_proceed_to(RecoverTool)

    async def execute(self, context: AsyncContext, input: ToolRun) -> StepDecision:  # type: ignore[override]
        out = await services.run_tool(input.name, json.loads(input.arguments or "{}"), reference=input.request_id,
                                      request_id=input.request_id, employee=employee_of(context.flow_id))
        return go_to(CommitToolResult, ToolResult(input.turn_id, input.call_id, out))


class RecoverTool(Step[ToolRun]):
    """Retries exhausted: report an honest failure to the model instead of guessing."""

    async def execute(self, context: AsyncContext, input: ToolRun) -> StepDecision:  # type: ignore[override]
        if input.name in WRITE_TOOLS:
            msg = (f"The booking service did not confirm the result. The request (reference {input.request_id}) "
                   "may or may not have been applied. Do not retry automatically; ask the employee to check.")
        else:
            msg = "The tool failed after several attempts."
        return go_to(CommitToolResult, ToolResult(input.turn_id, input.call_id, json.dumps({"error": msg})))


class CommitToolResult(Step[ToolResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCK)

    async def execute(self, context: AsyncContext, input: ToolResult) -> StepDecision:  # type: ignore[override]
        turn = current(context, input.turn_id)
        if turn is None or turn.open_call_id != input.call_id:
            return dead_end()  # already resolved (e.g. by Stop)
        append_messages(context, [Message(role="tool", content=input.content, tool_call_id=input.call_id, turn=turn.turn_id)])
        turn = Turn(turn.turn_id, "model", turn.model, turn.round + 1, turn.stop_requested)
        TURN.set(context, turn)
        if turn.stop_requested:  # result is kept; no further model call
            return resolve_stop(context, turn)
        return go_to(CallModel, TurnRef(turn.turn_id))


class ResolveStopped(Step[TurnRef]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCK)

    async def execute(self, context: AsyncContext, input: TurnRef) -> StepDecision:  # type: ignore[override]
        turn = current(context, input.turn_id)
        if turn is None or not turn.stop_requested:
            return dead_end()
        if turn.inflight_call:  # a started booking/cancellation finishes; its commit step ends the turn
            return dead_end()
        return resolve_stop(context, turn)


class Summarize(Step[None]):
    """Compaction: summarize older messages with the model; the full history stays readable."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_retry=RetryPolicy(maximum_attempts=5))

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:  # type: ignore[override]
        meta, recent = _meta(context), [m for m in (RECENT.get(context) or [])]
        old = recent[:-RECENT_KEEP]
        if not old:
            return go_to(AwaitMessage, None)
        lines = ([f"Earlier summary: {meta.summary}"] if meta.summary else []) + [
            f"{m.role}: {m.content}" for m in old if m.role != "notice"]
        prompt = "\n".join(lines) + "\n\nPlease summarize the conversation above in a few sentences."
        text = await services.complete("fast", [{"role": "user", "content": prompt}])
        return go_to(CommitSummary, SummaryResult(old[-1].seq, text))


class CommitSummary(Step[SummaryResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCK)

    async def execute(self, context: AsyncContext, input: SummaryResult) -> StepDecision:  # type: ignore[override]
        meta = _meta(context)
        META.set(context, Meta(meta.next_seq, meta.sealed_chunks, input.text, max(meta.summarized_upto, input.upto_seq)))
        RECENT.set(context, [m for m in (RECENT.get(context) or []) if m.seq > input.upto_seq])
        return go_to(AwaitMessage, None)


# ---- Flow ------------------------------------------------------------------------------
class TravelAssistantFlow(Flow[None]):
    def __init__(self) -> None:
        self.await_message = AwaitMessage()
        self.call_model = CallModel()
        self.commit_model = CommitModelResult()
        self.run_read_tool = RunReadTool()
        self.await_approval = AwaitApproval()
        self.run_booking = RunBooking()
        self.recover_tool = RecoverTool()
        self.commit_tool = CommitToolResult()
        self.resolve_stopped = ResolveStopped()
        self.summarize = Summarize()
        self.commit_summary = CommitSummary()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.await_message).other_steps(
            self.call_model, self.commit_model, self.run_read_tool, self.await_approval, self.run_booking,
            self.recover_tool, self.commit_tool, self.resolve_stopped, self.summarize, self.commit_summary)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(META, RECENT, TAIL, HISTORY, TURN, MODEL, INBOX, APPROVALS, LIVE)

    # --- RPCs: the application's write path ---
    @rpc(timeout=timedelta(seconds=10))
    def send_message(self, context: Context, input: SendInput) -> RPCResult[str]:
        """Queue a message; answered in order after the current answer."""
        import uuid
        mid = input.message_id or uuid.uuid4().hex
        INBOX.publish(context, QueuedMessage(mid, input.text, datetime.now(timezone.utc).isoformat()))
        return RPCResult(mid)

    @rpc(timeout=timedelta(seconds=10))
    def set_model(self, context: Context, model: str) -> RPCResult[str]:
        if model not in ("fast", "careful"):
            raise ValueError("model must be 'fast' or 'careful'")
        MODEL.set(context, model)
        return RPCResult(model)

    @rpc(timeout=timedelta(seconds=10), lock_attributes=LOCK, is_transactional=True)
    def decide_approval(self, context: Context, input: Decision) -> RPCResult[str]:
        """Approve or decline exactly the pending request named by request_id; only once."""
        turn = _turn(context)
        if not turn.pending or turn.pending[0].request_id != input.request_id:
            return RPCResult("no such pending request")
        if turn.pending[0].decided or turn.stop_requested:
            return RPCResult("already decided")
        p = turn.pending[0]
        TURN.set(context, Turn(turn.turn_id, turn.status, turn.model, turn.round, False,
                               [Pending(p.request_id, p.call_id, p.name, p.arguments, p.description, True)],
                               turn.open_call_id, turn.inflight_call))
        APPROVALS.publish(context, input)
        return RPCResult("approved" if input.approved else "declined")

    @rpc(timeout=timedelta(seconds=10), lock_attributes=LOCK, is_transactional=True)
    def stop(self, context: Context) -> RPCResult[str]:
        """End the current answer now. A booking/cancellation already admitted still finishes."""
        turn = _turn(context)
        if turn.status == "idle" or turn.stop_requested:
            return RPCResult("nothing to stop")
        TURN.set(context, Turn(turn.turn_id, turn.status, turn.model, turn.round, True, turn.pending,
                               turn.open_call_id, turn.inflight_call))
        return (RPCResult("stopping", next_steps=(StepMovement.of(ResolveStopped, TurnRef(turn.turn_id)),))
                .with_canceling_steps(CallModel, RunReadTool, AwaitApproval))

    @rpc(timeout=timedelta(seconds=10), load_channels=(INBOX,))
    def get_view(self, context: Context) -> RPCResult[View]:
        """Reload view: status, waiting approval, and queued (unanswered) messages."""
        turn, meta = _turn(context), _meta(context)
        queued = [m.value for m in INBOX.pending_messages(context)]
        return RPCResult(View(turn.status, turn.turn_id, MODEL.get(context) or "fast", meta.next_seq - 1,
                              list(turn.pending), queued))
