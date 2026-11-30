"""Travel assistant: one durable Flow per employee, alive for years.

Design (details in README.md):

* Messages: `send_message` publishes to USER_MESSAGES; the single AwaitMessage
  Step consumes one at a time, so messages are answered in order, one turn each.
* History: every message is appended to a sequentially chunked AttributeMap
  (`current` chunk, archived chunks by first-sequence token, and a `previous`
  alias of the newest archive). Only Steps write it, all under the TURN lock.
* Model context: summary + messages not yet summarized (<= current + previous
  chunk), never the whole history.
* Approvals: booking and cancelling wait on APPROVAL_DECISIONS bound to the
  stored call id; the stored call, not the model, decides what is executed.
* Stop: `stop_answer` cancels only Steps that have no external effect and
  schedules ResolveStoppedTurn. ExecuteWriteTool is never cancelled.
"""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import timedelta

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
    StepDurability,
    StepList,
    StepMovement,
    StepOptions,
    Stream,
    Wait,
    dead_end,
    force_fail,
    go_to,
    rpc,
)

from .services import (
    READ_TOOLS,
    WRITE_TOOLS,
    FakeServices,
    Message,
    ToolCall,
    describe_call,
)

MODELS = ("fast", "careful")
MAX_MESSAGE_CHARS = 4000
CURRENT = "current"  # the only mutable chunk
PREVIOUS = "previous"  # copy of the newest archived chunk, so Steps can load it statically


# ---------------------------------------------------------------- types
@dataclass(frozen=True)
class ConversationConfig:
    """Start input. Sizes are fixed for the life of the conversation."""

    employee_id: str
    chunk_size: int = 100  # messages per history chunk (page)
    compact_at: int = 40  # summarize when more unsummarized messages than this
    keep_recent: int = 20  # raw messages kept after summarizing (at least)
    max_tool_rounds: int = 4  # tool calls the model may chain in one answer


@dataclass(frozen=True)
class ConversationState:
    next_seq: int = 0
    archived_through: int = 0  # messages [0, archived_through) are in archived chunks
    summary_through: int = 0  # messages [0, summary_through) are covered by SUMMARY


@dataclass(frozen=True)
class Chunk:
    messages: list[Message] = field(default_factory=list)


@dataclass(frozen=True)
class Turn:
    """The answer being written (or the last one when idle)."""

    turn_id: str = ""
    status: str = "idle"  # idle | running | awaiting_approval | executing_tool
    model: str = "fast"  # copied from MODEL_CHOICE when the turn starts
    rounds: int = 0
    open_call: ToolCall | None = None  # a tool call that has no result message yet


@dataclass(frozen=True)
class TurnRef:
    turn_id: str


@dataclass(frozen=True)
class ToolRun:
    turn_id: str
    call: ToolCall


@dataclass(frozen=True)
class UserMessage:
    message_id: str
    text: str


@dataclass(frozen=True)
class ApprovalDecision:
    call_id: str
    approved: bool


@dataclass(frozen=True)
class TurnEvent:
    turn_id: str
    kind: str  # started | approval_requested | finished | stopped
    detail: str = ""


@dataclass(frozen=True)
class SendResult:
    accepted: bool
    queued: int = 0
    reason: str = ""


@dataclass(frozen=True)
class ActionResult:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class StopInput:
    turn_id: str


@dataclass(frozen=True)
class ApprovalAnswer:
    call_id: str
    approved: bool


@dataclass(frozen=True)
class ModelInput:
    model: str


@dataclass(frozen=True)
class QueuedMessage:
    channel_message_id: str
    message_id: str
    text: str


@dataclass(frozen=True)
class PendingApproval:
    turn_id: str
    call_id: str
    tool_name: str
    arguments: dict[str, str]
    description: str


@dataclass(frozen=True)
class Snapshot:
    """Everything a reloaded screen needs, from one read."""

    employee_id: str
    model: str  # the setting that applies from the next answer
    turn: Turn
    pending_approval: PendingApproval | None
    queued: list[QueuedMessage]
    recent_messages: list[Message]  # newest page(s), oldest first
    older_page_token: str  # "" when there is no older page
    total_messages: int
    summary_through: int


# ------------------------------------------------------- persistence
CONFIG = Attribute("config", ConversationConfig)
STATE = Attribute("conversation-state", ConversationState)
SUMMARY = Attribute("summary", str)
TURN = Attribute("turn", Turn)
MODEL_CHOICE = Attribute("model-choice", str)
STOP_REQUEST = Attribute("stop-request", str)  # id of the last turn the employee stopped
CHUNKS = AttributeMap("history-chunks", Chunk)
USER_MESSAGES = Channel("user-messages", UserMessage)
APPROVAL_DECISIONS = Channel("approval-decisions", ApprovalDecision)
ANSWER_TEXT = Stream("answer-text", str, 1 << 20)
TURN_EVENTS = Stream("turn-events", TurnEvent, 1 << 20)


# ----------------------------------------------------------- history
def chunk_token(first_seq: int) -> str:
    return f"{first_seq:012d}"


def older_token(first_seq_of_page: int, chunk_size: int) -> str:
    """Token of the page before the page that starts at `first_seq_of_page`."""
    before = first_seq_of_page - chunk_size
    return chunk_token(before) if before >= 0 else ""


class History:
    """Appends within one Step commit; loads only `current` and `previous`."""

    def __init__(self, context: Context, config: ConversationConfig, state: ConversationState) -> None:
        self.config = config
        self.state = state
        current = CHUNKS.get(context, CURRENT)
        previous = CHUNKS.get(context, PREVIOUS)
        self.current: list[Message] = list(current.messages) if current else []
        self.loaded: list[Message] = (list(previous.messages) if previous else []) + self.current
        self.archives: list[tuple[str, Chunk]] = []
        self.dirty = False

    def append(self, role: str, text: str = "", **fields: object) -> Message:
        message = Message(seq=self.state.next_seq, role=role, text=text, **fields)  # type: ignore[arg-type]
        self.state = replace(self.state, next_seq=self.state.next_seq + 1)
        self.current.append(message)
        self.loaded.append(message)
        self.dirty = True
        if len(self.current) >= self.config.chunk_size:
            token = chunk_token(self.state.archived_through)
            self.archives.append((token, Chunk(list(self.current))))
            self.state = replace(self.state, archived_through=self.state.archived_through + len(self.current))
            self.current = []
        return message

    def unsummarized(self) -> list[Message]:
        return [m for m in self.loaded if m.seq >= self.state.summary_through]

    def commit(self, context: Context) -> None:
        for token, chunk in self.archives:
            CHUNKS.set(context, token, chunk)
        if self.archives:
            CHUNKS.set(context, PREVIOUS, self.archives[-1][1])
        if self.dirty:
            CHUNKS.set(context, CURRENT, Chunk(list(self.current)))
        STATE.set(context, self.state)


def stop_requested(context: Context, turn: Turn) -> bool:
    return STOP_REQUEST.get(context) == turn.turn_id


def current_turn(context: Context, turn_id: str) -> Turn | None:
    turn = TURN.get(context)
    if turn is None or turn.turn_id != turn_id:
        return None
    return turn


TURN_LOCK = (TURN.lock(),)
HISTORY_LOADS = (CHUNKS.load(CURRENT), CHUNKS.load(PREVIOUS))


def history_options(**extra: object) -> StepOptions:
    return StepOptions(
        execute_lock_attributes=TURN_LOCK,
        execute_load_attribute_map_instances=HISTORY_LOADS,
        **extra,  # type: ignore[arg-type]
    )


# ------------------------------------------------------------- Steps
# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Validate the configuration and create an empty conversation."
class Initialize(Step[ConversationConfig]):
    def execute(self, context: Context, input: ConversationConfig) -> StepDecision:  # type: ignore[override]
        growth = 2 * input.max_tool_rounds + 4  # one answer: user, rounds*(call, result), final, notes
        if (
            input.chunk_size < input.compact_at + growth
            or input.keep_recent < 1
            or input.keep_recent >= input.compact_at
        ):
            return force_fail("chunk_size must exceed compact_at by one answer's growth")
        CONFIG.set(context, input)
        STATE.set(context, ConversationState())
        TURN.set(context, Turn())
        if MODEL_CHOICE.get(context) is None:
            MODEL_CHOICE.set(context, "fast")
        return go_to(AwaitMessage, None)


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Take the next queued message, save it, and start an answer for it."
class AwaitMessage(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(USER_MESSAGES.for_one())

    def get_step_options(self) -> StepOptions:
        return history_options()

    def execute(self, context: Context, input: None) -> StepDecision:  # type: ignore[override]
        message = USER_MESSAGES.results(context)[0]
        config = CONFIG.get(context)
        state = STATE.get(context)
        history = History(context, config, state)
        turn_id = f"turn-{state.next_seq:012d}"  # derived from the message position, stable across retries
        history.append("user", message.text, message_id=message.message_id, turn_id=turn_id)
        # the model chosen now applies to this whole answer; a later switch waits for the next one
        model = MODEL_CHOICE.get(context) or "fast"
        TURN.set(context, Turn(turn_id=turn_id, status="running", model=model))
        history.commit(context)
        TURN_EVENTS.write(context, TurnEvent(turn_id, "started", model))
        return go_to(CompactHistory, TurnRef(turn_id))


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Fold old messages into the summary so the model gets summary plus recent messages."
class CompactHistory(Step[TurnRef]):
    def __init__(self, services: FakeServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return history_options()

    def execute(self, context: Context, input: TurnRef) -> StepDecision:  # type: ignore[override]
        turn = current_turn(context, input.turn_id)
        if turn is None or turn.status != "running":
            return dead_end()
        if stop_requested(context, turn):
            return go_to(ResolveStoppedTurn, input)
        config = CONFIG.get(context)
        history = History(context, config, STATE.get(context))
        pending = history.unsummarized()
        if len(pending) > config.compact_at:
            target = len(pending) - config.keep_recent
            # cut on a user message so the kept window never starts mid tool exchange
            cut = next((i for i in range(target, len(pending)) if pending[i].role == "user"), 0)
            if cut > 0:
                covered = pending[:cut]
                SUMMARY.set(context, self.services.summarize(SUMMARY.get(context) or "", covered))
                history.state = replace(history.state, summary_through=covered[-1].seq + 1)
                history.commit(context)
        return go_to(CallModel, input)


# dex:group group-id:answer group-label:"Answer"
# dex:explanation text:"Call the model with summary plus recent messages and stream the answer."
class CallModel(Step[TurnRef]):
    def __init__(self, services: FakeServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return history_options(
            execute_method_timeout=timedelta(minutes=10),
            heartbeat_timeout=timedelta(minutes=10),
            execute_durability=StepDurability.SYNC,
        )

    async def execute(self, context: AsyncContext, input: TurnRef) -> StepDecision:  # type: ignore[override]
        turn = current_turn(context, input.turn_id)
        if turn is None or turn.status != "running":
            return dead_end()
        if stop_requested(context, turn):
            return go_to(ResolveStoppedTurn, input)
        config = CONFIG.get(context)
        history = History(context, config, STATE.get(context))
        writer = ANSWER_TEXT.buffered_text(context, flush_interval=timedelta(milliseconds=100))
        reply = await self.services.complete(
            turn.model,
            SUMMARY.get(context) or "",
            history.unsummarized(),
            writer.write,
            context.is_cancellation_requested,
        )
        if context.is_cancellation_requested():
            return dead_end()  # Stop: the cancelled Step's writes are discarded anyway
        call = reply.tool_call
        if call is not None and turn.rounds >= config.max_tool_rounds:
            call = None
            reply = replace(reply, text=reply.text + "I reached my tool limit for one answer.")
        if call is None:
            history.append("assistant", reply.text, turn_id=turn.turn_id)
            TURN.set(context, replace(turn, status="idle", open_call=None))
            history.commit(context)
            TURN_EVENTS.write(context, TurnEvent(turn.turn_id, "finished"))
            return go_to(AwaitMessage, None)
        history.append("assistant", reply.text, turn_id=turn.turn_id, tool_calls=[call])
        if call.name in READ_TOOLS:
            TURN.set(context, replace(turn, rounds=turn.rounds + 1, open_call=call))
            history.commit(context)
            return go_to(RunReadTool, ToolRun(turn.turn_id, call))
        if call.name in WRITE_TOOLS:
            # charges or credits the company card: wait for the employee's approval of this exact call
            TURN.set(context, replace(turn, status="awaiting_approval", rounds=turn.rounds + 1, open_call=call))
            history.commit(context)
            TURN_EVENTS.write(context, TurnEvent(turn.turn_id, "approval_requested", call.call_id))
            return go_to(AwaitApproval, TurnRef(turn.turn_id))
        history.append("tool", f"Unknown tool {call.name}", turn_id=turn.turn_id, tool_call_id=call.call_id, tool_name=call.name)
        TURN.set(context, replace(turn, rounds=turn.rounds + 1, open_call=None))
        history.commit(context)
        return go_to(CallModel, input)


# dex:group group-id:answer group-label:"Answer"
# dex:explanation text:"Run a read-only tool (flight search or travel policy) and save its result."
class RunReadTool(Step[ToolRun]):
    def __init__(self, services: FakeServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return history_options(
            execute_retry=RetryPolicy(maximum_attempts=3, initial_interval=timedelta(seconds=1)),
            execute_method_timeout=timedelta(minutes=2),
            heartbeat_timeout=timedelta(minutes=2),
        ).on_execute_failure_proceed_to(RecordToolFailure)

    async def execute(self, context: AsyncContext, input: ToolRun) -> StepDecision:  # type: ignore[override]
        turn = current_turn(context, input.turn_id)
        if turn is None or turn.open_call != input.call or turn.status != "running":
            return dead_end()
        if stop_requested(context, turn):
            return go_to(ResolveStoppedTurn, TurnRef(turn.turn_id))
        if input.call.name == "search_flights":
            a = input.call.arguments
            result = await self.services.search_flights(a["origin"], a["destination"], a["date"])
        else:
            result = await self.services.read_travel_policy()
        history = History(context, CONFIG.get(context), STATE.get(context))
        history.append("tool", result, turn_id=turn.turn_id, tool_call_id=input.call.call_id, tool_name=input.call.name)
        TURN.set(context, replace(turn, open_call=None))
        history.commit(context)
        return go_to(CallModel, TurnRef(turn.turn_id))


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait for the employee's decision on the exact booking or cancellation requested."
class AwaitApproval(Step[TurnRef]):
    def wait_for(self, context: Context, input: TurnRef) -> Wait:
        return Wait.until(APPROVAL_DECISIONS.for_one())

    def get_step_options(self) -> StepOptions:
        return history_options()

    def execute(self, context: Context, input: TurnRef) -> StepDecision:  # type: ignore[override]
        turn = current_turn(context, input.turn_id)
        if turn is None or turn.status != "awaiting_approval" or turn.open_call is None:
            return dead_end()
        if stop_requested(context, turn):
            return go_to(ResolveStoppedTurn, input)
        decision = APPROVAL_DECISIONS.results(context)[0]
        call = turn.open_call
        if decision.call_id != call.call_id:
            return go_to(AwaitApproval, input)  # a stale or duplicate decision: keep waiting
        if decision.approved:
            TURN.set(context, replace(turn, status="executing_tool"))
            return go_to(ExecuteWriteTool, ToolRun(turn.turn_id, call))
        history = History(context, CONFIG.get(context), STATE.get(context))
        history.append(
            "tool",
            "The employee declined this request. Nothing was changed.",
            turn_id=turn.turn_id, tool_call_id=call.call_id, tool_name=call.name,
        )
        TURN.set(context, replace(turn, status="running", open_call=None))
        history.commit(context)
        return go_to(CallModel, input)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Book or cancel with the approved arguments and a caller-chosen reference, never twice."
class ExecuteWriteTool(Step[ToolRun]):
    """Never cancelled by Stop. The reference is derived from the Flow ID and call ID, so every
    retry (the service may time out after booking) addresses the same booking."""

    def __init__(self, services: FakeServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return history_options(
            execute_retry=RetryPolicy(
                maximum_attempts=5,
                initial_interval=timedelta(seconds=1),
                backoff_coefficient=2.0,
                maximum_interval=timedelta(seconds=10),
            ),
            execute_method_timeout=timedelta(minutes=5),
            heartbeat_timeout=timedelta(minutes=5),
            execute_durability=StepDurability.SYNC,
        ).on_execute_failure_proceed_to(RecordToolFailure)

    async def execute(self, context: AsyncContext, input: ToolRun) -> StepDecision:  # type: ignore[override]
        turn = current_turn(context, input.turn_id)
        call = input.call
        if turn is None or turn.status != "executing_tool" or turn.open_call != call:
            return dead_end()  # already finished: never run a second time
        history = History(context, CONFIG.get(context), STATE.get(context))
        if stop_requested(context, turn):
            # Stop arrived before the service was called: nothing has started, so do not start it.
            history.append(
                "tool", "Not run: the employee stopped the answer before it started.",
                turn_id=turn.turn_id, tool_call_id=call.call_id, tool_name=call.name,
            )
            TURN.set(context, replace(turn, status="running", open_call=None))
            history.commit(context)
            return go_to(ResolveStoppedTurn, TurnRef(turn.turn_id))
        reference = f"{context.flow_id}:{call.call_id}"
        if call.name == "book_flight":
            receipt = await self.services.book_flight(
                reference, call.arguments["flight_id"], call.arguments.get("traveler", "employee")
            )
            text = f"Booked {receipt['flight_id']}, reference {receipt['reference']}."
        else:
            receipt = await self.services.cancel_booking(call.arguments["booking_reference"], f"cancel:{reference}")
            text = f"Cancellation {receipt['reference']}: {receipt['status']}."
        # the result is kept even if Stop was pressed meanwhile; the Resolve step then ends the turn
        history.append("tool", text, turn_id=turn.turn_id, tool_call_id=call.call_id, tool_name=call.name)
        TURN.set(context, replace(turn, status="running", open_call=None))
        history.commit(context)
        return go_to(CallModel, TurnRef(turn.turn_id))


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"After retries are exhausted, reconcile with the service and record what actually happened."
class RecordToolFailure(Step[ToolRun]):
    def __init__(self, services: FakeServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return history_options(execute_retry=RetryPolicy(maximum_attempts=3, initial_interval=timedelta(seconds=1)))

    async def execute(self, context: AsyncContext, input: ToolRun) -> StepDecision:  # type: ignore[override]
        turn = current_turn(context, input.turn_id)
        call = input.call
        if turn is None or turn.open_call != call:
            return dead_end()
        text = f"{call.name} failed and no result is known."
        reference = f"{context.flow_id}:{call.call_id}"
        if call.name == "book_flight":
            found = await self.services.find_booking(reference)
            text = (
                f"Booked {found['flight_id']}, reference {found['reference']} (confirmed by lookup)."
                if found else "The booking service failed and no booking exists for this request."
            )
        elif call.name == "cancel_booking":
            found = await self.services.find_cancellation(f"cancel:{reference}")
            text = (
                f"Cancellation {found['reference']}: {found['status']} (confirmed by lookup)."
                if found else "The cancellation failed and nothing was cancelled."
            )
        history = History(context, CONFIG.get(context), STATE.get(context))
        history.append("tool", text, turn_id=turn.turn_id, tool_call_id=call.call_id, tool_name=call.name)
        TURN.set(context, replace(turn, status="running", open_call=None))
        history.commit(context)
        return go_to(CallModel, TurnRef(turn.turn_id))


# dex:group group-id:stop group-label:"Stop"
# dex:explanation text:"End a stopped answer: keep every saved result, close unanswered tool calls, and resume the queue."
class ResolveStoppedTurn(Step[TurnRef]):
    def get_step_options(self) -> StepOptions:
        return history_options()

    def execute(self, context: Context, input: TurnRef) -> StepDecision:  # type: ignore[override]
        turn = current_turn(context, input.turn_id)
        if turn is None or turn.status in ("idle", "executing_tool"):
            # already resolved, or a booking/cancellation is running; that Step routes back here
            return dead_end()
        history = History(context, CONFIG.get(context), STATE.get(context))
        if turn.open_call is not None:
            history.append(
                "tool", "Canceled: the employee pressed Stop.",
                turn_id=turn.turn_id, tool_call_id=turn.open_call.call_id, tool_name=turn.open_call.name,
            )
        history.append("system", "Answer stopped by the employee.", turn_id=turn.turn_id)
        TURN.set(context, replace(turn, status="idle", open_call=None))
        history.commit(context)
        TURN_EVENTS.write(context, TurnEvent(turn.turn_id, "stopped"))
        return go_to(AwaitMessage, None)


# --------------------------------------------------------------- Flow
class TravelConversationFlow(Flow[ConversationConfig]):
    def __init__(self, services: FakeServices) -> None:
        self.initialize = Initialize()
        self.await_message = AwaitMessage()
        self.compact_history = CompactHistory(services)
        self.call_model = CallModel(services)
        self.run_read_tool = RunReadTool(services)
        self.await_approval = AwaitApproval()
        self.execute_write_tool = ExecuteWriteTool(services)
        self.record_tool_failure = RecordToolFailure(services)
        self.resolve_stopped_turn = ResolveStoppedTurn()

    def get_steps(self) -> StepList[ConversationConfig]:
        return StepList.start_step(self.initialize).other_steps(
            self.await_message,
            self.compact_history,
            self.call_model,
            self.run_read_tool,
            self.await_approval,
            self.execute_write_tool,
            self.record_tool_failure,
            self.resolve_stopped_turn,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            CONFIG, STATE, SUMMARY, TURN, MODEL_CHOICE, STOP_REQUEST, CHUNKS,
            USER_MESSAGES, APPROVAL_DECISIONS, ANSWER_TEXT, TURN_EVENTS,
        )

    # ---- user actions (RPCs only publish or record intent) -----------
    @rpc(timeout=timedelta(seconds=10), load_channels=(USER_MESSAGES,))
    def send_message(self, context: Context, input: UserMessage) -> RPCResult[SendResult]:
        text = input.text.strip()
        if not input.message_id or not text or len(text) > MAX_MESSAGE_CHARS:
            return RPCResult(SendResult(False, reason="message_id and 1..4000 characters of text are required"))
        USER_MESSAGES.publish(context, replace(input, text=text))
        return RPCResult(SendResult(True, queued=USER_MESSAGES.size(context)))

    @rpc(timeout=timedelta(seconds=10), is_transactional=True)
    def stop_answer(self, context: Context, input: StopInput) -> RPCResult[ActionResult]:
        turn = TURN.get(context)
        if turn is None or turn.turn_id != input.turn_id or turn.status == "idle":
            return RPCResult(ActionResult(False, "that answer is not running"))
        STOP_REQUEST.set(context, turn.turn_id)
        # Cancel only Steps with no external effect. ExecuteWriteTool is deliberately absent.
        return (
            RPCResult(
                ActionResult(True),
                next_steps=(StepMovement.of(ResolveStoppedTurn, TurnRef(turn.turn_id)),),
            ).with_canceling_steps(CallModel, RunReadTool, AwaitApproval, CompactHistory)
        )

    @rpc(timeout=timedelta(seconds=10))
    def decide_approval(self, context: Context, input: ApprovalAnswer) -> RPCResult[ActionResult]:
        turn = TURN.get(context)
        if (
            turn is None
            or turn.status != "awaiting_approval"
            or turn.open_call is None
            or turn.open_call.call_id != input.call_id
            or APPROVAL_DECISIONS.size(context) > 0  # a decision is already queued
        ):
            return RPCResult(ActionResult(False, "no such approval is waiting"))
        APPROVAL_DECISIONS.publish(context, ApprovalDecision(input.call_id, input.approved))
        return RPCResult(ActionResult(True))

    @rpc(timeout=timedelta(seconds=10))
    def set_model(self, context: Context, input: ModelInput) -> RPCResult[ActionResult]:
        if input.model not in MODELS:
            return RPCResult(ActionResult(False, f"model must be one of {MODELS}"))
        MODEL_CHOICE.set(context, input.model)
        return RPCResult(ActionResult(True))

    # ---- read model for a (re)loaded screen ---------------------------
    @rpc(
        timeout=timedelta(seconds=10),
        load_channels=(USER_MESSAGES,),
        load_attribute_map_instances=HISTORY_LOADS,
    )
    def get_conversation_snapshot(self, context: Context) -> RPCResult[Snapshot]:
        config = CONFIG.get(context)
        state = STATE.get(context)
        turn = TURN.get(context)
        if config is None or state is None or turn is None:  # Initialize has not committed yet
            return RPCResult(Snapshot("", "fast", Turn(), None, [], [], "", 0, 0))
        current = CHUNKS.get(context, CURRENT)
        previous = CHUNKS.get(context, PREVIOUS)
        recent = (list(previous.messages) if previous else []) + (list(current.messages) if current else [])
        first_seq = state.archived_through - (config.chunk_size if previous else 0)
        approval = None
        if turn.status == "awaiting_approval" and turn.open_call is not None:
            call = turn.open_call
            approval = PendingApproval(turn.turn_id, call.call_id, call.name, call.arguments, describe_call(call))
        queued = [
            QueuedMessage(m.message_id, m.value.message_id, m.value.text)
            for m in USER_MESSAGES.pending_messages(context)
        ]
        return RPCResult(
            Snapshot(
                employee_id=config.employee_id,
                model=MODEL_CHOICE.get(context) or "fast",
                turn=turn,
                pending_approval=approval,
                queued=queued,
                recent_messages=recent,
                older_page_token=older_token(first_seq, config.chunk_size) if previous else "",
                total_messages=state.next_seq,
                summary_through=state.summary_through,
            )
        )
