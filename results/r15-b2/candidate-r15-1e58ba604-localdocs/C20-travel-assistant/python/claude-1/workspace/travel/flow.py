"""TravelConversationFlow: one durable, never-ending conversation per employee.

Loop:  WaitUserMessage -> [Summarize -> CommitSummary] -> CallModel -> CommitModelResult
         -> (text)  back to WaitUserMessage
         -> (read tool) RunReadTool -> CommitToolResult -> CallModel ...
         -> (book/cancel) WaitApproval -> RunBooking -> CommitToolResult -> CallModel ...
Stop RPC cancels the cancelable compute/wait Steps and schedules ResolveStopped.
RunBooking (booking and cancelling) is never canceled by Stop.
All turn state is guarded by the lock on the TURN Attribute.
"""
import json
import os
from datetime import datetime, timedelta, timezone

import httpx

from dex import (
    AsyncContext, Attribute, AttributeMap, Channel, Context, Flow, PersistenceSchema,
    RetryPolicy, RPCResult, rpc, Step, StepDecision, StepList, StepMovement, StepOptions,
    Stream, Wait, dead_end, go_to,
)

from .models import (
    Approval, Conversation, Delta, Employee, HistoryChunk, Message, ModelResult,
    PendingCall, QueuedMessage, QueueView, Reply, StopRequest, SummarizeInput,
    SummaryResult, ToolCall, ToolOutcome, ToolRun, Turn, TurnRef, UserMessage,
)

# ---- tunables -------------------------------------------------------------
CHUNK_SIZE = 50          # messages per archived history page
RECENT_CAP = 100         # hard cap of the model-context window kept in an Attribute
SUMMARIZE_AT = int(os.environ.get("TRAVEL_SUMMARIZE_AT", "60"))  # unsummarized messages that trigger a summary
KEEP_RECENT = int(os.environ.get("TRAVEL_KEEP_RECENT", "30"))    # messages always sent verbatim
MAX_TOOL_TEXT = 8000
MODELS = ("fast", "careful")
APPROVAL_TOOLS = ("book_flight", "cancel_booking")
READ_TOOLS = ("search_flights", "read_travel_policy")

# ---- persistence ----------------------------------------------------------
EMPLOYEE = Attribute("employee", Employee)
CONV = Attribute("conversation", Conversation)
RECENT = Attribute("recent-messages", list[Message])
TAIL = Attribute("history-tail", list[Message])           # newest, not yet archived
CHUNKS = AttributeMap("history-chunks", HistoryChunk)      # archived pages, key = seq // CHUNK_SIZE
TURN = Attribute("turn", Turn)
MODEL_CHOICE = Attribute("model-choice", str)
INBOX = Channel("inbox", UserMessage)                      # queued employee messages, FIFO
DECISIONS = Channel("approval-decisions", str)             # call ids with a recorded decision
ANSWER = Stream("answer", Delta, 4 * 1024 * 1024)

TURN_LOCK = TURN.lock()
LOCKED = (TURN_LOCK,)

SYSTEM_PROMPT = (
    "You are a corporate travel assistant. Use the tools to search flights, read the "
    "travel policy, book flights and cancel bookings. Bookings and cancellations "
    "need the employee's approval, which the system asks for."
)
TOOLS = [
    {"type": "function", "function": {"name": "search_flights", "description": "Search flights",
        "parameters": {"type": "object", "properties": {"origin": {"type": "string"},
        "destination": {"type": "string"}, "date": {"type": "string"}}, "required": ["origin", "destination"]}}},
    {"type": "function", "function": {"name": "read_travel_policy", "description": "Read the travel policy",
        "parameters": {"type": "object", "properties": {"topic": {"type": "string"}}}}},
    {"type": "function", "function": {"name": "book_flight", "description": "Book a flight (charges the company card)",
        "parameters": {"type": "object", "properties": {"flight_number": {"type": "string"},
        "date": {"type": "string"}}, "required": ["flight_number"]}}},
    {"type": "function", "function": {"name": "cancel_booking", "description": "Cancel a booking (credits the company card)",
        "parameters": {"type": "object", "properties": {"booking_number": {"type": "string"}},
        "required": ["booking_number"]}}},
]


def services_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


# ---- helpers (call only from handlers that hold TURN_LOCK) -----------------
def current_turn(context: Context) -> Turn:
    return TURN.get(context) or Turn()


def append_messages(context: Context, specs: list[dict]) -> list[Message]:
    """Append messages to the recent window, the unarchived tail and, when a page fills, the archive."""
    conv = CONV.get(context) or Conversation()
    recent = list(RECENT.get(context) or [])
    tail = list(TAIL.get(context) or [])
    seq = conv.next_seq
    added: list[Message] = []
    for spec in specs:
        msg = Message(seq=seq, at=now_iso(), **spec)
        seq += 1
        added.append(msg)
        recent.append(msg)
        tail.append(msg)
        if len(tail) >= CHUNK_SIZE:
            CHUNKS.set(context, f"{tail[0].seq // CHUNK_SIZE:08d}", HistoryChunk(tail))
            tail = []
    recent = recent[-RECENT_CAP:]
    CONV.set(context, Conversation(seq, conv.summary, conv.summarized_upto))
    RECENT.set(context, recent)
    TAIL.set(context, tail)
    return added


def finish_turn(context: Context, turn: Turn) -> StepDecision:
    TURN.set(context, Turn(turn.turn_id, "idle", turn.round, turn.model, False, PendingCall()))
    return go_to(WaitUserMessage, None)


def model_messages(context: Context) -> list[dict]:
    conv = CONV.get(context) or Conversation()
    out: list[dict] = [{"role": "system", "content": SYSTEM_PROMPT}]
    if conv.summary:
        out.append({"role": "system", "content": "Summary of the earlier conversation: " + conv.summary})
    window = [m for m in (RECENT.get(context) or []) if m.seq >= conv.summarized_upto and m.role != "event"]
    while window and window[0].role == "tool":  # its assistant tool call is inside the summary
        window.pop(0)
    for m in window:
        if m.role == "assistant" and m.tool_calls:
            out.append({"role": "assistant", "content": m.content or None, "tool_calls": [
                {"id": c.id, "type": "function", "function": {"name": c.name, "arguments": c.arguments}}
                for c in m.tool_calls]})
        elif m.role == "tool":
            out.append({"role": "tool", "tool_call_id": m.tool_call_id, "content": m.content})
        else:
            out.append({"role": m.role, "content": m.content})
    return out


def still_current(context: Context, turn: int, round_: int | None = None, phase: str = "model") -> bool:
    t = current_turn(context)
    if t.turn_id != turn or t.phase != phase or t.stop_requested:
        return False
    return round_ is None or t.round == round_


# ---- steps ---------------------------------------------------------------
# dex:group group-id:conversation group-label:"Conversation"
# dex:explanation text:"Record the employee and start waiting for messages."
class StartConversation(Step[Employee]):
    def execute(self, context: Context, input: Employee) -> StepDecision:
        EMPLOYEE.set(context, input)
        TURN.set(context, Turn())
        CONV.set(context, Conversation())
        return go_to(WaitUserMessage, None)


# dex:group group-id:conversation group-label:"Conversation"
# dex:explanation text:"Wait for the next queued employee message, in the order sent, then start its answer."
class WaitUserMessage(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCKED)

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(INBOX.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        message = INBOX.results(context)[0]
        turn = current_turn(context)
        turn_id = turn.turn_id + 1
        model = MODEL_CHOICE.get(context) or "fast"  # copied here: a later switch applies to the next answer
        if model not in MODELS:
            model = "fast"
        append_messages(context, [dict(role="user", content=message.text, turn=turn_id)])
        TURN.set(context, Turn(turn_id, "model", 1, model, False, PendingCall()))
        conv = CONV.get(context)
        upto = conv.next_seq - KEEP_RECENT
        if conv.next_seq - conv.summarized_upto >= SUMMARIZE_AT and upto > conv.summarized_upto:
            batch = [m for m in (RECENT.get(context) or [])
                     if conv.summarized_upto <= m.seq < upto and m.role != "event"]
            if batch:
                return go_to(Summarize, SummarizeInput(turn_id, 1, upto, conv.summary, batch))
        return go_to(CallModel, TurnRef(turn_id, 1))


# dex:group group-id:summary group-label:"Summary"
# dex:explanation text:"Ask the model to summarize the older messages."
class Summarize(Step[SummarizeInput]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=5), heartbeat_timeout=timedelta(minutes=5),
            execute_retry=RetryPolicy(maximum_attempts=3),
        ).on_execute_failure_proceed_to(SkipSummary)

    async def execute(self, context: AsyncContext, input: SummarizeInput) -> StepDecision:  # type: ignore[override]
        if not still_current(context, input.turn, input.round):
            return dead_end()
        lines = [f"{m.role}: {m.content}" for m in input.messages]
        prompt = ((("Earlier summary: " + input.previous_summary + "\n") if input.previous_summary else "")
                  + "\n".join(lines) + "\n\nPlease summarize the conversation above.")
        async with httpx.AsyncClient(timeout=60) as http:
            r = await http.post(services_url() + "/llm/v1/chat/completions", json={
                "model": "fast", "messages": [{"role": "user", "content": prompt}]})
            r.raise_for_status()
            text = r.json()["choices"][0]["message"].get("content") or ""
        return go_to(CommitSummary, SummaryResult(input.turn, input.round, input.upto, text))


# dex:group group-id:summary group-label:"Summary"
# dex:explanation text:"Summarizing failed; answer with the longer recent window instead."
class SkipSummary(Step[SummarizeInput]):
    def execute(self, context: Context, input: SummarizeInput) -> StepDecision:
        return go_to(CallModel, TurnRef(input.turn, input.round))


# dex:group group-id:summary group-label:"Summary"
# dex:explanation text:"Store the summary and the point it covers."
class CommitSummary(Step[SummaryResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCKED)

    def execute(self, context: Context, input: SummaryResult) -> StepDecision:
        if not still_current(context, input.turn, input.round):
            return dead_end()
        conv = CONV.get(context)
        CONV.set(context, Conversation(conv.next_seq, input.summary, max(conv.summarized_upto, input.upto)))
        return go_to(CallModel, TurnRef(input.turn, input.round))


# dex:group group-id:model group-label:"Model"
# dex:explanation text:"Call the chosen model, streaming the answer as it is written."
class CallModel(Step[TurnRef]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10), heartbeat_timeout=timedelta(minutes=5),
            execute_retry=RetryPolicy(maximum_attempts=4),
        ).on_execute_failure_proceed_to(ModelFailed)

    async def execute(self, context: AsyncContext, input: TurnRef) -> StepDecision:  # type: ignore[override]
        if not still_current(context, input.turn, input.round):
            return dead_end()
        model = current_turn(context).model
        body = {"model": model, "stream": True, "messages": model_messages(context), "tools": TOOLS}
        text = ""
        tool_name = ""
        tool_args = ""
        async with httpx.AsyncClient(timeout=httpx.Timeout(120, connect=10)) as http:
            async with http.stream("POST", services_url() + "/llm/v1/chat/completions", json=body) as r:
                r.raise_for_status()
                async for line in r.aiter_lines():
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    chunk = json.loads(data)
                    for choice in chunk.get("choices", []):
                        delta = choice.get("delta") or {}
                        if delta.get("content"):
                            text += delta["content"]
                            ANSWER.write(context, Delta(input.turn, input.round, context.attempt, delta["content"]))
                        for tc in delta.get("tool_calls") or []:
                            if tc.get("index", 0) != 0:
                                continue  # one tool call per answer; the rest are ignored
                            fn = tc.get("function") or {}
                            tool_name = tool_name or fn.get("name", "")
                            tool_args += fn.get("arguments", "") or ""
        return go_to(CommitModelResult, ModelResult(input.turn, input.round, text, tool_name, tool_args))


# dex:group group-id:model group-label:"Model"
# dex:explanation text:"The model could not answer; record that and end the turn."
class ModelFailed(Step[TurnRef]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCKED)

    def execute(self, context: Context, input: TurnRef) -> StepDecision:
        t = current_turn(context)
        if not still_current(context, input.turn, input.round):
            return dead_end()
        err = context.recovery_error
        append_messages(context, [dict(role="event", turn=t.turn_id,
                                       content="The assistant could not answer this message: "
                                               + (err.detail if err is not None else "model error"))])
        return finish_turn(context, t)


# dex:group group-id:model group-label:"Model"
# dex:explanation text:"Save the model's answer; route a tool request to approval or execution."
class CommitModelResult(Step[ModelResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCKED)

    def execute(self, context: Context, input: ModelResult) -> StepDecision:
        if not still_current(context, input.turn, input.round):
            return dead_end()
        t = current_turn(context)
        if not input.tool_name:
            append_messages(context, [dict(role="assistant", content=input.text, turn=t.turn_id)])
            return finish_turn(context, t)
        call_id = f"{context.flow_id}-t{t.turn_id}-r{t.round}"
        call = ToolCall(call_id, input.tool_name, input.tool_arguments or "{}")
        specs = [dict(role="assistant", content=input.text, turn=t.turn_id, tool_calls=[call])]
        problem = ""
        try:
            args = json.loads(call.arguments)
            if not isinstance(args, dict):
                problem = "arguments must be a JSON object"
        except ValueError:
            args = {}
            problem = "arguments are not valid JSON"
        if not problem and input.tool_name not in READ_TOOLS + APPROVAL_TOOLS:
            problem = "unknown tool"
        if not problem and input.tool_name == "book_flight" and not args.get("flight_number"):
            problem = "flight_number is required"
        if not problem and input.tool_name == "cancel_booking" and not args.get("booking_number"):
            problem = "booking_number is required"
        if not problem and input.tool_name == "search_flights" and not (args.get("origin") and args.get("destination")):
            problem = "origin and destination are required"
        if problem:
            specs.append(dict(role="tool", turn=t.turn_id, tool_call_id=call_id, content="Error: " + problem))
            append_messages(context, specs)
            TURN.set(context, Turn(t.turn_id, "model", t.round + 1, t.model, False, PendingCall()))
            return go_to(CallModel, TurnRef(t.turn_id, t.round + 1))
        append_messages(context, specs)
        if input.tool_name in READ_TOOLS:
            pending = PendingCall(call_id, call.name, call.arguments, "reading")
            TURN.set(context, Turn(t.turn_id, "tool", t.round, t.model, False, pending))
            return go_to(RunReadTool, ToolRun(t.turn_id, t.round, pending))
        pending = PendingCall(call_id, call.name, call.arguments, "awaiting_approval")
        TURN.set(context, Turn(t.turn_id, "approval", t.round, t.model, False, pending))
        return go_to(WaitApproval, TurnRef(t.turn_id, t.round))


# dex:group group-id:tools group-label:"Tools"
# dex:explanation text:"Search flights or read the travel policy (safe to repeat)."
class RunReadTool(Step[ToolRun]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2), heartbeat_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=4),
        ).on_execute_failure_proceed_to(RecordToolFailure)

    async def execute(self, context: AsyncContext, input: ToolRun) -> StepDecision:  # type: ignore[override]
        t = current_turn(context)
        if t.turn_id != input.turn or t.phase != "tool" or t.call.id != input.call.id or t.stop_requested:
            return dead_end()
        args = json.loads(input.call.arguments)
        async with httpx.AsyncClient(timeout=30) as http:
            if input.call.name == "search_flights":
                params = {k: args[k] for k in ("origin", "destination", "date") if args.get(k)}
                r = await http.get(services_url() + "/flights/search", params=params)
            else:
                params = {"topic": args["topic"]} if args.get("topic") else {}
                r = await http.get(services_url() + "/travel-policy", params=params)
        if r.status_code >= 500:
            raise RuntimeError(f"service error {r.status_code}")
        return go_to(CommitToolResult, ToolOutcome(input.turn, input.call.id, r.text[:MAX_TOOL_TEXT]))


# dex:group group-id:tools group-label:"Tools"
# dex:explanation text:"A tool failed after its retries; record the outcome for the model."
class RecordToolFailure(Step[ToolRun]):
    def execute(self, context: Context, input: ToolRun) -> StepDecision:
        err = context.recovery_error
        detail = err.detail if err is not None else "failed"
        if input.call.name in APPROVAL_TOOLS:
            text = (f"Error: the {input.call.name} outcome is UNKNOWN ({detail}). It may or may not have "
                    f"happened. Reference {input.call.id}. Do not repeat it; check with the booking service.")
        else:
            text = f"Error: the tool failed ({detail})."
        return go_to(CommitToolResult, ToolOutcome(input.turn, input.call.id, text))


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait for the employee's approval or refusal of this exact booking or cancellation."
class WaitApproval(Step[TurnRef]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCKED)

    def wait_for(self, context: Context, input: TurnRef) -> Wait:
        return Wait.until(DECISIONS.for_one())

    def execute(self, context: Context, input: TurnRef) -> StepDecision:
        t = current_turn(context)
        if t.turn_id != input.turn or t.phase != "approval" or t.stop_requested:
            return dead_end()
        call = t.call
        if call.status == "approved":
            running = PendingCall(call.id, call.name, call.arguments, "running")
            TURN.set(context, Turn(t.turn_id, "tool", t.round, t.model, False, running))
            return go_to(RunBooking, ToolRun(t.turn_id, t.round, running))
        if call.status == "declined":
            append_messages(context, [dict(role="tool", turn=t.turn_id, tool_call_id=call.id,
                                           content="The employee declined this request. Nothing was done.")])
            TURN.set(context, Turn(t.turn_id, "model", t.round + 1, t.model, False, PendingCall()))
            return go_to(CallModel, TurnRef(t.turn_id, t.round + 1))
        return go_to(WaitApproval, input)  # a stale decision token; keep waiting


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Book or cancel with the booking service under one stable reference. Never canceled by Stop."
class RunBooking(Step[ToolRun]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=5), heartbeat_timeout=timedelta(minutes=5),
            execute_retry=RetryPolicy(total_duration=timedelta(minutes=30)),
        ).on_execute_failure_proceed_to(RecordToolFailure)

    async def execute(self, context: AsyncContext, input: ToolRun) -> StepDecision:  # type: ignore[override]
        call = input.call
        args = json.loads(call.arguments)
        employee = (EMPLOYEE.get(context) or Employee("")).employee_id
        # The reference is the approved call's id: identical on every retry, so the service applies it once.
        body = {"reference": call.id, "request_id": call.id, "employee": employee}
        if call.name == "book_flight":
            path = "/booking/bookings"
            body["flight_number"] = args["flight_number"]
            if args.get("date"):
                body["date"] = args["date"]
        else:
            path = "/booking/cancellations"
            body["booking_number"] = args["booking_number"]
        async with httpx.AsyncClient(timeout=30) as http:
            r = await http.post(services_url() + path, json=body)
        if r.status_code >= 500:
            raise RuntimeError(f"booking service {r.status_code}")  # includes timeout_after_apply: retried, same reference
        if r.status_code >= 400:
            text = f"Error: the request was rejected ({r.status_code}): {r.text[:500]}"
        else:
            text = r.text[:MAX_TOOL_TEXT]
        return go_to(CommitToolResult, ToolOutcome(input.turn, call.id, text))


# dex:group group-id:model group-label:"Model"
# dex:explanation text:"Save a tool result and let the model continue, or finish a stopped turn."
class CommitToolResult(Step[ToolOutcome]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCKED)

    def execute(self, context: Context, input: ToolOutcome) -> StepDecision:
        t = current_turn(context)
        if (t.turn_id != input.turn or t.phase != "tool" or t.call.id != input.call_id
                or t.call.status not in ("reading", "running")):
            return dead_end()
        append_messages(context, [dict(role="tool", turn=t.turn_id, tool_call_id=input.call_id, content=input.content)])
        if t.stop_requested:  # a booking finished after Stop: keep its result, end the turn
            append_messages(context, [dict(role="event", turn=t.turn_id,
                                           content="Stopped by the employee. The in-flight request finished first; its result is recorded above.")])
            return finish_turn(context, t)
        TURN.set(context, Turn(t.turn_id, "model", t.round + 1, t.model, False, PendingCall()))
        return go_to(CallModel, TurnRef(t.turn_id, t.round + 1))


# dex:group group-id:stop group-label:"Stop"
# dex:explanation text:"After Stop, record what was canceled and end the turn."
class ResolveStoppedTurn(Step[TurnRef]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=LOCKED)

    def execute(self, context: Context, input: TurnRef) -> StepDecision:
        t = current_turn(context)
        if t.turn_id != input.turn or t.phase != "stopping":
            return dead_end()
        specs = []
        if t.call.id and t.call.status in ("awaiting_approval", "approved", "declined", "reading"):
            specs.append(dict(role="tool", turn=t.turn_id, tool_call_id=t.call.id,
                              content="Canceled: the employee pressed Stop. Nothing was booked or cancelled."))
        specs.append(dict(role="event", turn=t.turn_id, content="Stopped by the employee."))
        append_messages(context, specs)
        return finish_turn(context, t)


# ---- flow -----------------------------------------------------------------
class TravelConversationFlow(Flow[Employee]):
    def __init__(self) -> None:
        self.start_conversation = StartConversation()
        self.wait_user_message = WaitUserMessage()
        self.summarize = Summarize()
        self.skip_summary = SkipSummary()
        self.commit_summary = CommitSummary()
        self.call_model = CallModel()
        self.model_failed = ModelFailed()
        self.commit_model_result = CommitModelResult()
        self.run_read_tool = RunReadTool()
        self.record_tool_failure = RecordToolFailure()
        self.wait_approval = WaitApproval()
        self.run_booking = RunBooking()
        self.commit_tool_result = CommitToolResult()
        self.resolve_stopped_turn = ResolveStoppedTurn()

    def get_steps(self) -> StepList[Employee]:
        return StepList.start_step(self.start_conversation).other_steps(
            self.wait_user_message, self.summarize, self.skip_summary, self.commit_summary,
            self.call_model, self.model_failed, self.commit_model_result, self.run_read_tool,
            self.record_tool_failure, self.wait_approval, self.run_booking,
            self.commit_tool_result, self.resolve_stopped_turn)

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(EMPLOYEE, CONV, RECENT, TAIL, CHUNKS, TURN, MODEL_CHOICE,
                                    INBOX, DECISIONS, ANSWER)

    # -- user actions (every one is an RPC; the Client has no other write path) --
    @rpc(timeout=timedelta(seconds=10))
    def send_message(self, context: Context, message: UserMessage) -> RPCResult[Reply]:
        if not message.text.strip():
            return RPCResult(Reply(False, "empty message"))
        INBOX.publish(context, message)  # answered in order, after the current answer
        return RPCResult(Reply(True, "queued"))

    @rpc(timeout=timedelta(seconds=10))
    def set_model(self, context: Context, model: str) -> RPCResult[Reply]:
        if model not in MODELS:
            return RPCResult(Reply(False, f"model must be one of {MODELS}"))
        MODEL_CHOICE.set(context, model)  # read when the next answer starts
        return RPCResult(Reply(True, model))

    @rpc(timeout=timedelta(seconds=10), lock_attributes=LOCKED)
    def decide_approval(self, context: Context, decision: Approval) -> RPCResult[Reply]:
        t = current_turn(context)
        call = t.call
        if call.id != decision.call_id or not call.id:
            return RPCResult(Reply(False, "no such pending request"))
        want = "approved" if decision.approved else "declined"
        if call.status == want or (decision.approved and call.status in ("running", "done")):
            return RPCResult(Reply(True, "already " + want))
        if t.phase != "approval" or call.status != "awaiting_approval" or t.stop_requested:
            return RPCResult(Reply(False, f"request is not awaiting approval (status {call.status})"))
        TURN.set(context, Turn(t.turn_id, t.phase, t.round, t.model, False,
                               PendingCall(call.id, call.name, call.arguments, want)))
        DECISIONS.publish(context, call.id)
        return RPCResult(Reply(True, want))

    @rpc(timeout=timedelta(seconds=10), lock_attributes=LOCKED)
    def stop_turn(self, context: Context, request: StopRequest) -> RPCResult[Reply]:
        t = current_turn(context)
        if t.phase in ("idle", "stopping") or (request.turn and request.turn != t.turn_id):
            return RPCResult(Reply(True, "nothing to stop"))
        if t.call.status == "running":
            # A booking or cancellation already started: it finishes and its result is kept.
            TURN.set(context, Turn(t.turn_id, t.phase, t.round, t.model, True, t.call))
            return RPCResult(Reply(True, "stopping after the request in flight"))
        TURN.set(context, Turn(t.turn_id, "stopping", t.round, t.model, True, t.call))
        result = RPCResult(Reply(True, "stopped"), next_steps=(StepMovement.of(ResolveStoppedTurn, TurnRef(t.turn_id, t.round)),))
        return result.with_canceling_steps(Summarize, CallModel, RunReadTool, WaitApproval)

    @rpc(timeout=timedelta(seconds=10), load_channels=(INBOX,))
    def get_queued_messages(self, context: Context) -> RPCResult[QueueView]:
        return RPCResult(QueueView([QueuedMessage(m.message_id, m.value.id, m.value.text)
                                    for m in INBOX.pending_messages(context)]))
