"""Travel assistant: one durable Dex Flow per employee, alive for years.

Loop: AwaitMessage -> CallModel -> CommitModelResult -> (DispatchCall -> tool ... )* -> CompactHistory -> AwaitMessage

State layout (all committed, nothing lives in Worker memory):
  STATE     small control record (turn, approval, stop flag, summary, counters). Lock = STATE.lock().
  TAIL      the open history chunk (<= CHUNK_SIZE messages)
  HISTORY   AttributeMap of sealed chunks, key = zero padded chunk number. Never loaded by Steps, only
            written; readers page it with the Client (no Worker needed).
  WINDOW    messages not yet covered by the summary (what the model receives, plus STATE.summary)
  INBOX     Channel of employee messages waiting for their turn (FIFO, consumed only by AwaitMessage)
  APPROVALS Channel of approve/reject decisions, consumed only by AwaitApproval
  ANSWER    Stream with the live answer text
"""

from __future__ import annotations

import json
import os
import uuid
from dataclasses import dataclass, field, replace
from datetime import datetime, timedelta, timezone

import httpx

from dex import (
    AsyncContext,
    Attribute,
    AttributeMap,
    Channel,
    Context,
    Flow,
    PersistenceSchema,
    RetryPolicy,
    RPCResult,
    Step,
    StepDecision,
    StepList,
    StepMovement,
    StepOptions,
    Stream,
    Wait,
    dead_end,
    go_to,
    rpc,
)

CHUNK_SIZE = 50  # messages per history page
WINDOW_MAX = 40  # unsummarized messages that trigger compaction
WINDOW_KEEP = 20  # unsummarized messages kept after compaction
MAX_TOOL_ROUNDS = 6
MODELS = ("fast", "careful")
READ_TOOLS = ("search_flights", "read_travel_policy")
MUTATING_TOOLS = ("book_flight", "cancel_booking")


def services_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


# ---------------------------------------------------------------- data


@dataclass(frozen=True)
class ToolCall:
    id: str = ""  # ours: t<turn>-r<round>-<i>; stable across retries (the model's id is random)
    name: str = ""
    arguments: str = "{}"
    # planned | awaiting_approval | admitted | done
    status: str = "planned"
    reference: str = ""  # idempotency reference sent to the booking service


@dataclass(frozen=True)
class Message:
    seq: int = 0
    role: str = "user"  # user | assistant | tool
    content: str = ""
    turn: int = 0
    at: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    tool_call_id: str = ""
    name: str = ""


@dataclass(frozen=True)
class MessageList:
    items: list[Message] = field(default_factory=list)


@dataclass(frozen=True)
class State:
    next_seq: int = 0
    summary: str = ""
    summarized_through: int = -1  # highest seq covered by the summary
    turn: int = -1  # seq of the user message being answered
    turn_status: str = "idle"  # idle | running | awaiting_approval | executing
    model: str = "fast"  # model of the current answer, fixed at its start
    stop_requested: bool = False
    rounds: int = 0
    calls: list[ToolCall] = field(default_factory=list)
    approval_call_id: str = ""
    approval_decided: bool = False


@dataclass(frozen=True)
class UserMessage:
    message_id: str
    text: str
    sent_at: str


@dataclass(frozen=True)
class ApprovalDecision:
    call_id: str
    approved: bool


@dataclass(frozen=True)
class TextDelta:
    turn: int
    attempt: int
    text: str
    final: bool = False


@dataclass(frozen=True)
class TurnRef:
    turn: int


@dataclass(frozen=True)
class ModelResult:
    turn: int
    text: str
    calls: list[ToolCall] = field(default_factory=list)


@dataclass(frozen=True)
class CallCursor:
    turn: int
    index: int


@dataclass(frozen=True)
class ToolOutcome:
    turn: int
    index: int
    call_id: str
    content: str


@dataclass(frozen=True)
class SummaryResult:
    summary: str
    through_seq: int


@dataclass(frozen=True)
class SendInput:
    text: str
    message_id: str = ""


@dataclass(frozen=True)
class SendResult:
    message_id: str
    queued_behind: int


@dataclass(frozen=True)
class ApprovalInput:
    call_id: str
    approved: bool


@dataclass(frozen=True)
class DecisionResult:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class StopInput:
    turn: int = -1  # -1: whatever answer is current


@dataclass(frozen=True)
class StopResult:
    stopped: bool
    reason: str = ""
    turn: int = -1


@dataclass(frozen=True)
class ModelInput:
    model: str


@dataclass(frozen=True)
class ModelResultOut:
    model: str
    applies_from: str


@dataclass(frozen=True)
class PendingApproval:
    call_id: str = ""
    tool: str = ""
    arguments: str = ""
    turn: int = -1


@dataclass(frozen=True)
class QueuedMessage:
    message_id: str
    text: str
    sent_at: str


@dataclass(frozen=True)
class View:
    turn_status: str
    turn: int
    model_in_use: str
    selected_model: str
    summary: str
    message_count: int
    pending_approval: PendingApproval | None
    queued: list[QueuedMessage]


STATE = Attribute("state", State)
TAIL = Attribute("tail", MessageList)
WINDOW = Attribute("window", MessageList)
MODEL_CHOICE = Attribute("model-choice", str)
HISTORY = AttributeMap("history", MessageList)
INBOX = Channel("inbox", UserMessage)
APPROVALS = Channel("approvals", ApprovalDecision)
ANSWER = Stream("answer", TextDelta, 8 * 1024 * 1024)


def chunk_key(n: int) -> str:
    return f"{n:08d}"


# ---------------------------------------------------------------- helpers


def load_state(context: Context | AsyncContext) -> State:
    return STATE.get(context) or State()


def append_message(context: Context, st: State, **fields: object) -> tuple[State, Message]:
    """Append to the full history (TAIL, sealing full chunks) and to the model window."""
    msg = Message(seq=st.next_seq, at=now_iso(), **fields)  # type: ignore[arg-type]
    tail = list((TAIL.get(context) or MessageList()).items) + [msg]
    if len(tail) >= CHUNK_SIZE:
        HISTORY.set(context, chunk_key(msg.seq // CHUNK_SIZE), MessageList(tail))
        tail = []
    TAIL.set(context, MessageList(tail))
    WINDOW.set(context, MessageList(list((WINDOW.get(context) or MessageList()).items) + [msg]))
    return replace(st, next_seq=st.next_seq + 1), msg


def tool_message(context: Context, st: State, call: ToolCall, content: str) -> State:
    st, _ = append_message(
        context, st, role="tool", content=content, turn=st.turn, tool_call_id=call.id, name=call.name
    )
    return st


def with_call(st: State, call_id: str, **changes: object) -> State:
    return replace(st, calls=[replace(c, **changes) if c.id == call_id else c for c in st.calls])  # type: ignore[arg-type]


def finish_turn(st: State) -> State:
    return replace(
        st, turn_status="idle", stop_requested=False, calls=[], approval_call_id="", approval_decided=False, rounds=0
    )


def stale(st: State, turn: int) -> bool:
    return st.turn != turn or st.turn_status == "idle"


TOOLS = [
    {
        "type": "function",
        "function": {
            "name": name,
            "description": desc,
            "parameters": {"type": "object", "properties": {p: {"type": "string"} for p in props}},
        },
    }
    for name, desc, props in (
        ("search_flights", "Search flights", ("origin", "destination", "date")),
        ("read_travel_policy", "Read the company travel policy", ("topic",)),
        ("book_flight", "Book a flight (charges the company card; needs approval)", ("flight_number", "date")),
        ("cancel_booking", "Cancel a booking (credits the company card; needs approval)", ("booking_number",)),
    )
]

SYSTEM_PROMPT = "You are a corporate travel assistant."


def model_input(st: State, window: list[Message]) -> list[dict]:
    msgs: list[dict] = [{"role": "system", "content": SYSTEM_PROMPT}]
    if st.summary:
        msgs.append({"role": "system", "content": "Summary of the earlier conversation: " + st.summary})
    items = list(window)
    while items and items[0].role == "tool":  # never start with an orphaned tool result
        items.pop(0)
    for m in items:
        if m.role == "assistant":
            d: dict = {"role": "assistant", "content": m.content or None}
            if m.tool_calls:
                d["tool_calls"] = [
                    {"id": c.id, "type": "function", "function": {"name": c.name, "arguments": c.arguments}}
                    for c in m.tool_calls
                ]
            msgs.append(d)
        elif m.role == "tool":
            msgs.append({"role": "tool", "tool_call_id": m.tool_call_id, "content": m.content})
        else:
            msgs.append({"role": "user", "content": m.content})
    return msgs


def parse_args(call: ToolCall) -> dict | None:
    try:
        v = json.loads(call.arguments or "{}")
        return v if isinstance(v, dict) else None
    except ValueError:
        return None


# ---------------------------------------------------------------- steps


# dex:group group-id:chat group-label:"Conversation"
# dex:explanation text:"Wait for the next queued employee message and start an answer for it."
class AwaitMessage(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(INBOX.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        um = INBOX.results(context)[0]
        st = load_state(context)
        st, msg = append_message(context, st, role="user", content=um.text, turn=st.next_seq)
        model = MODEL_CHOICE.get(context) or "fast"
        st = replace(
            st,
            turn=msg.seq,
            turn_status="running",
            model=model if model in MODELS else "fast",
            stop_requested=False,
            rounds=0,
            calls=[],
            approval_call_id="",
            approval_decided=False,
        )
        STATE.set(context, st)
        return go_to(CallModel, TurnRef(msg.seq))


# dex:group group-id:model group-label:"Model"
# dex:explanation text:"Call the language model and stream the answer; Stop can cancel it."
class CallModel(Step[TurnRef]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=5),
            heartbeat_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=3, initial_interval=timedelta(seconds=1)),
        ).on_execute_failure_proceed_to(ModelFailed)

    async def execute(self, context: AsyncContext, input: TurnRef) -> StepDecision:  # type: ignore[override]
        st = load_state(context)
        if stale(st, input.turn) or st.stop_requested:
            return dead_end()  # Stop's ResolveStoppedTurn owns the turn
        window = (WINDOW.get(context) or MessageList()).items
        body = {"model": st.model, "messages": model_input(st, window), "tools": TOOLS, "stream": True}
        text = ""
        calls: dict[int, dict] = {}
        async with httpx.AsyncClient(timeout=httpx.Timeout(60.0, read=60.0)) as http:
            async with http.stream("POST", services_url() + "/llm/v1/chat/completions", json=body) as resp:
                resp.raise_for_status()
                async for line in resp.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    delta = json.loads(data)["choices"][0].get("delta", {})
                    if delta.get("content"):
                        text += delta["content"]
                        ANSWER.write(context, TextDelta(input.turn, context.attempt, delta["content"]))
                    for tc in delta.get("tool_calls") or []:
                        slot = calls.setdefault(tc.get("index", 0), {"name": "", "arguments": ""})
                        fn = tc.get("function", {})
                        slot["name"] += fn.get("name") or ""
                        slot["arguments"] += fn.get("arguments") or ""
        ANSWER.write(context, TextDelta(input.turn, context.attempt, "", final=True))
        tool_calls = [
            ToolCall(name=c["name"], arguments=c["arguments"] or "{}") for _, c in sorted(calls.items())
        ]
        return go_to(CommitModelResult, ModelResult(input.turn, text, tool_calls))


# dex:group group-id:model group-label:"Model"
# dex:explanation text:"The model could not answer; record the failure and end the answer."
class ModelFailed(Step[TurnRef]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: TurnRef) -> StepDecision:
        st = load_state(context)
        if stale(st, input.turn):
            return dead_end()
        st, _ = append_message(
            context, st, role="assistant", content="Sorry, I could not produce an answer. Please try again.", turn=st.turn
        )
        STATE.set(context, finish_turn(st))
        return go_to(CompactHistory, None)


# dex:group group-id:model group-label:"Model"
# dex:explanation text:"Commit the model answer to history, then finish or dispatch its tool calls."
class CommitModelResult(Step[ModelResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: ModelResult) -> StepDecision:
        st = load_state(context)
        if stale(st, input.turn):
            return dead_end()
        if st.stop_requested:  # Stop won: the answer is discarded
            return go_to(ResolveStoppedTurn, TurnRef(input.turn))
        calls = [
            ToolCall(
                id=f"t{st.turn}-r{st.rounds}-{i}",
                name=c.name,
                arguments=c.arguments,
                reference=f"{context.flow_id}:t{st.turn}-r{st.rounds}-{i}",
            )
            for i, c in enumerate(input.calls)
        ]
        if st.rounds >= MAX_TOOL_ROUNDS:
            calls = []
        st, _ = append_message(context, st, role="assistant", content=input.text, turn=st.turn, tool_calls=calls)
        if not calls:
            STATE.set(context, finish_turn(st))
            return go_to(CompactHistory, None)
        STATE.set(context, replace(st, calls=calls, rounds=st.rounds + 1))
        return go_to(DispatchCall, CallCursor(st.turn, 0))


# dex:group group-id:tools group-label:"Tools"
# dex:explanation text:"Route the next tool call: run read-only tools, ask approval for booking and cancelling."
class DispatchCall(Step[CallCursor]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: CallCursor) -> StepDecision:
        st = load_state(context)
        if stale(st, input.turn):
            return dead_end()
        if st.stop_requested:
            return go_to(ResolveStoppedTurn, TurnRef(input.turn))
        if input.index >= len(st.calls):
            STATE.set(context, replace(st, turn_status="running", approval_call_id="", approval_decided=False))
            return go_to(CallModel, TurnRef(input.turn))
        call = st.calls[input.index]
        args = parse_args(call)
        if call.status == "done":
            return go_to(DispatchCall, CallCursor(input.turn, input.index + 1))
        if args is None or call.name not in READ_TOOLS + MUTATING_TOOLS:
            st = tool_message(context, st, call, f"Error: unsupported or malformed tool call {call.name}.")
            STATE.set(context, with_call(st, call.id, status="done"))
            return go_to(DispatchCall, CallCursor(input.turn, input.index + 1))
        if call.name in READ_TOOLS:
            return go_to(RunReadTool, input)
        st = with_call(st, call.id, status="awaiting_approval")
        STATE.set(
            context, replace(st, turn_status="awaiting_approval", approval_call_id=call.id, approval_decided=False)
        )
        return go_to(AwaitApproval, input)


# dex:group group-id:tools group-label:"Tools"
# dex:explanation text:"Read-only flight search or policy lookup; safe to repeat and to cancel."
class RunReadTool(Step[CallCursor]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30),
            execute_retry=RetryPolicy(maximum_attempts=3),
        ).on_execute_failure_proceed_to(ReadToolFailed)

    async def execute(self, context: AsyncContext, input: CallCursor) -> StepDecision:  # type: ignore[override]
        st = load_state(context)
        if stale(st, input.turn) or st.stop_requested:
            return dead_end()
        call = st.calls[input.index]
        args = parse_args(call) or {}
        if call.name == "search_flights":
            path, params = "/flights/search", {k: args.get(k, "") for k in ("origin", "destination", "date")}
        else:
            path, params = "/travel-policy", {"topic": args.get("topic", "")}
        params = {k: v for k, v in params.items() if v}
        async with httpx.AsyncClient(timeout=20.0) as http:
            resp = await http.get(services_url() + path, params=params)
        if resp.status_code >= 500:
            raise RuntimeError(f"{call.name}: HTTP {resp.status_code}")
        return go_to(CommitToolResult, ToolOutcome(input.turn, input.index, call.id, resp.text))


# dex:group group-id:tools group-label:"Tools"
# dex:explanation text:"A read-only tool kept failing; tell the model it is unavailable."
class ReadToolFailed(Step[CallCursor]):
    def execute(self, context: Context, input: CallCursor) -> StepDecision:
        st = load_state(context)
        call = st.calls[input.index] if input.index < len(st.calls) else ToolCall()
        return go_to(
            CommitToolResult, ToolOutcome(input.turn, input.index, call.id, "Error: the service is unavailable.")
        )


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait for the employee's approve or reject of exactly this booking or cancellation."
class AwaitApproval(Step[CallCursor]):
    def wait_for(self, context: Context, input: CallCursor) -> Wait:
        return Wait.until(APPROVALS.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: CallCursor) -> StepDecision:
        decision = APPROVALS.results(context)[0]
        st = load_state(context)
        if stale(st, input.turn) or st.stop_requested:
            return dead_end()
        call = st.calls[input.index]
        if decision.call_id != call.id or st.turn_status != "awaiting_approval":
            return go_to(AwaitApproval, input)  # stale decision: discard, keep waiting
        if not decision.approved:
            st = tool_message(context, st, call, "The employee rejected this request. It was not executed.")
            st = with_call(st, call.id, status="done")
            STATE.set(context, replace(st, turn_status="running", approval_call_id="", approval_decided=False))
            return go_to(DispatchCall, CallCursor(input.turn, input.index + 1))
        # Admission: from this commit on the request counts as started and is never cancelled by Stop.
        st = with_call(st, call.id, status="admitted")
        STATE.set(context, replace(st, turn_status="executing", approval_call_id="", approval_decided=False))
        return go_to(ExecuteMutation, input)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Book or cancel with a caller-chosen reference so repeats are one request."
class ExecuteMutation(Step[CallCursor]):
    """Never cancelled by Stop. Retries reuse the same reference, so the booking service applies it once."""

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=60),
            execute_retry=RetryPolicy(maximum_attempts=8, initial_interval=timedelta(seconds=1)),
        ).on_execute_failure_proceed_to(MutationOutcomeUnknown)

    async def execute(self, context: AsyncContext, input: CallCursor) -> StepDecision:  # type: ignore[override]
        st = load_state(context)
        call = st.calls[input.index]
        args = parse_args(call) or {}
        employee = context.flow_id
        if call.name == "book_flight":
            path = "/booking/bookings"
            body = {"flight_number": args.get("flight_number", ""), "date": args.get("date", "")}
        else:
            path = "/booking/cancellations"
            body = {"booking_number": args.get("booking_number", "")}
        body = {k: v for k, v in body.items() if v} | {
            "reference": call.reference,
            "request_id": call.id,
            "employee": employee,
        }
        async with httpx.AsyncClient(timeout=30.0) as http:
            resp = await http.post(services_url() + path, json=body)
        if resp.status_code >= 500:  # e.g. 504 after the service applied it: retry with the same reference
            raise RuntimeError(f"{call.name}: HTTP {resp.status_code}")
        if resp.status_code >= 400:
            content = f"Error: the request was refused ({resp.status_code}): {resp.text}"
        else:
            content = resp.text
        return go_to(CommitToolResult, ToolOutcome(input.turn, input.index, call.id, content))


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"The service never answered; record that the outcome is unknown, never retry blindly."
class MutationOutcomeUnknown(Step[CallCursor]):
    def execute(self, context: Context, input: CallCursor) -> StepDecision:
        st = load_state(context)
        call = st.calls[input.index]
        text = (
            f"Error: no confirmation was received for {call.name} (reference {call.reference}). "
            "The outcome is unknown; it may have been applied. Do not repeat it without checking."
        )
        return go_to(CommitToolResult, ToolOutcome(input.turn, input.index, call.id, text))


# dex:group group-id:tools group-label:"Tools"
# dex:explanation text:"Record a tool result; it is always kept, even after Stop."
class CommitToolResult(Step[ToolOutcome]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: ToolOutcome) -> StepDecision:
        st = load_state(context)
        if st.turn != input.turn or input.index >= len(st.calls) or st.calls[input.index].id != input.call_id:
            return dead_end()
        call = st.calls[input.index]
        if call.status == "done":
            return dead_end()
        st = tool_message(context, st, call, input.content)
        st = with_call(st, call.id, status="done")
        if st.stop_requested:
            STATE.set(context, st)
            return go_to(ResolveStoppedTurn, TurnRef(input.turn))
        STATE.set(context, replace(st, turn_status="running"))
        return go_to(DispatchCall, CallCursor(input.turn, input.index + 1))


# dex:group group-id:stop group-label:"Stop"
# dex:explanation text:"Settle a stopped answer once no started booking or cancellation is still running."
class ResolveStoppedTurn(Step[TurnRef]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: TurnRef) -> StepDecision:
        st = load_state(context)
        if stale(st, input.turn):
            return dead_end()  # already settled
        if any(c.status == "admitted" for c in st.calls):
            return dead_end()  # its CommitToolResult settles the turn
        for c in st.calls:
            if c.status != "done":
                st = tool_message(context, st, c, "Cancelled: the employee pressed Stop before it started.")
        st, _ = append_message(
            context, st, role="assistant", content="[Answer stopped by the employee]", turn=st.turn
        )
        STATE.set(context, finish_turn(st))
        return go_to(CompactHistory, None)


# dex:group group-id:history group-label:"History"
# dex:explanation text:"When many messages are unsummarized, ask the model to summarize the oldest ones."
class CompactHistory(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=3),
        ).on_execute_failure_proceed_to(SkipCompaction)

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:  # type: ignore[override]
        st = load_state(context)
        window = list((WINDOW.get(context) or MessageList()).items)
        if len(window) <= WINDOW_MAX:
            return go_to(AwaitMessage, None)
        cut = len(window) - WINDOW_KEEP
        while cut > 0 and window[cut].role == "tool":
            cut -= 1  # keep a tool result with its assistant tool call
        old = window[:cut]
        transcript = "\n".join(f"{m.role}: {m.content}" for m in old)
        prior = f"Earlier summary: {st.summary}\n" if st.summary else ""
        body = {
            "model": "fast",
            "messages": [
                {"role": "system", "content": prior + "Conversation to condense:\n" + transcript},
                {"role": "user", "content": "Please summarize the conversation above."},
            ],
        }
        async with httpx.AsyncClient(timeout=60.0) as http:
            resp = await http.post(services_url() + "/llm/v1/chat/completions", json=body)
        resp.raise_for_status()
        summary = resp.json()["choices"][0]["message"].get("content") or ""
        if not summary:
            raise RuntimeError("empty summary")
        return go_to(CommitSummary, SummaryResult(summary, old[-1].seq))


# dex:group group-id:history group-label:"History"
# dex:explanation text:"Compaction failed; keep all messages in the window and continue."
class SkipCompaction(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(AwaitMessage, None)


# dex:group group-id:history group-label:"History"
# dex:explanation text:"Store the summary and drop the summarized messages from the model window."
class CommitSummary(Step[SummaryResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: SummaryResult) -> StepDecision:
        st = load_state(context)
        window = [m for m in (WINDOW.get(context) or MessageList()).items if m.seq > input.through_seq]
        WINDOW.set(context, MessageList(window))
        STATE.set(context, replace(st, summary=input.summary, summarized_through=input.through_seq))
        return go_to(AwaitMessage, None)


# ---------------------------------------------------------------- flow


class TravelAssistantFlow(Flow[None]):
    def __init__(self) -> None:
        self.await_message = AwaitMessage()
        self.call_model = CallModel()
        self.model_failed = ModelFailed()
        self.commit_model_result = CommitModelResult()
        self.dispatch_call = DispatchCall()
        self.run_read_tool = RunReadTool()
        self.read_tool_failed = ReadToolFailed()
        self.await_approval = AwaitApproval()
        self.execute_mutation = ExecuteMutation()
        self.mutation_outcome_unknown = MutationOutcomeUnknown()
        self.commit_tool_result = CommitToolResult()
        self.resolve_stopped_turn = ResolveStoppedTurn()
        self.compact_history = CompactHistory()
        self.skip_compaction = SkipCompaction()
        self.commit_summary = CommitSummary()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.await_message).other_steps(
            self.call_model,
            self.model_failed,
            self.commit_model_result,
            self.dispatch_call,
            self.run_read_tool,
            self.read_tool_failed,
            self.await_approval,
            self.execute_mutation,
            self.mutation_outcome_unknown,
            self.commit_tool_result,
            self.resolve_stopped_turn,
            self.compact_history,
            self.skip_compaction,
            self.commit_summary,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, TAIL, WINDOW, MODEL_CHOICE, HISTORY, INBOX, APPROVALS, ANSWER)

    # ---- user actions

    @rpc(timeout=timedelta(seconds=10))
    def send_message(self, context: Context, input: SendInput) -> RPCResult[SendResult]:
        if not input.text.strip():
            raise ValueError("empty message")
        mid = input.message_id or uuid.uuid4().hex
        INBOX.publish(context, UserMessage(mid, input.text, now_iso()))
        return RPCResult(SendResult(mid, 0))

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STATE.lock(),))
    def decide_approval(self, context: Context, input: ApprovalInput) -> RPCResult[DecisionResult]:
        st = load_state(context)
        if st.turn_status != "awaiting_approval" or st.approval_call_id != input.call_id:
            return RPCResult(DecisionResult(False, "no such approval is waiting"))
        if st.stop_requested:
            return RPCResult(DecisionResult(False, "the answer was stopped"))
        if st.approval_decided:
            return RPCResult(DecisionResult(False, "already decided"))
        STATE.set(context, replace(st, approval_decided=True))
        APPROVALS.publish(context, ApprovalDecision(input.call_id, input.approved))
        return RPCResult(DecisionResult(True))

    @rpc(timeout=timedelta(seconds=10), lock_attributes=(STATE.lock(),))
    def stop(self, context: Context, input: StopInput) -> RPCResult[StopResult]:
        st = load_state(context)
        if st.turn_status == "idle" or (input.turn >= 0 and input.turn != st.turn):
            return RPCResult(StopResult(False, "no such answer is running"))
        if st.stop_requested:
            return RPCResult(StopResult(True, "already stopping", st.turn))
        STATE.set(context, replace(st, stop_requested=True))
        # Cancels only model calls and waits. ExecuteMutation (started booking/cancelling) is never cancelled.
        return RPCResult(
            StopResult(True, "", st.turn),
            next_steps=(StepMovement.of(self.resolve_stopped_turn, TurnRef(st.turn)),),
        ).with_canceling_steps(CallModel, AwaitApproval, RunReadTool)

    @rpc(timeout=timedelta(seconds=10))
    def set_model(self, context: Context, input: ModelInput) -> RPCResult[ModelResultOut]:
        if input.model not in MODELS:
            raise ValueError(f"model must be one of {MODELS}")
        MODEL_CHOICE.set(context, input.model)
        return RPCResult(ModelResultOut(input.model, "next answer"))

    # ---- reads

    @rpc(timeout=timedelta(seconds=10), load_channels=(INBOX,))
    def get_view(self, context: Context) -> RPCResult[View]:
        st = load_state(context)
        pending = None
        if st.turn_status == "awaiting_approval":
            for c in st.calls:
                if c.id == st.approval_call_id:
                    pending = PendingApproval(c.id, c.name, c.arguments, st.turn)
        queued = [
            QueuedMessage(m.value.message_id, m.value.text, m.value.sent_at) for m in INBOX.pending_messages(context)
        ]
        return RPCResult(
            View(
                st.turn_status,
                st.turn,
                st.model,
                MODEL_CHOICE.get(context) or "fast",
                st.summary,
                st.next_seq,
                pending,
                queued,
            )
        )
