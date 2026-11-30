"""TravelAssistantFlow: one employee's travel conversation, open for years."""

from __future__ import annotations

from dataclasses import dataclass, field, replace
from datetime import timedelta

from dex import (
    AsyncContext,
    Attribute,
    AttributeMap,
    Channel,
    ChannelMap,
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
    go_to,
    go_to_many,
    rpc,
)

from travel_assistant.travel_services import (
    MODEL_CHOICE_CAREFUL,
    MODEL_CHOICE_FAST,
    TOOL_BOOK_FLIGHT,
    TOOL_CANCEL_BOOKING,
    TOOL_READ_TRAVEL_POLICY,
    TOOL_SEARCH_FLIGHTS,
    ModelMessage,
    ModelToolCall,
    RequestedToolCall,
    TravelLanguageModel,
    TravelModelReply,
    TravelModelRequest,
    TravelServices,
    is_card_tool,
    is_read_only_tool,
)

CURRENT_CHUNK_KEY = "current"
MESSAGE_CHUNK_SIZE = 100


@dataclass(frozen=True)
class ToolCall:
    """A persisted tool call; its stable ID is also the booking reference."""

    call_id: str
    turn_id: str
    tool_name: str
    arguments: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class ConversationMessage:
    sequence: int
    turn_id: str
    role: str
    text: str
    tool_calls: list[ToolCall] = field(default_factory=list)
    tool_call_id: str = ""
    tool_name: str = ""
    outcome: str = ""


@dataclass(frozen=True)
class PendingToolCall:
    call: ToolCall
    # planned, awaiting_approval, or running
    progress: str


@dataclass(frozen=True)
class TravelTurn:
    turn_id: str
    model_choice: str
    # running, completed, stopped, or failed
    status: str
    stop_requested: bool = False


@dataclass(frozen=True)
class ConversationState:
    """The small state record that indexes the chunked message map."""

    next_sequence: int = 1
    current_chunk_first_sequence: int = 1
    latest_archived_chunk_token: str = ""
    summarized_through_sequence: int = 0
    summary: str = ""
    current_turn: TravelTurn | None = None
    pending_tool_calls: list[PendingToolCall] = field(default_factory=list)


@dataclass(frozen=True)
class MessageChunk:
    messages: list[ConversationMessage] = field(default_factory=list)


@dataclass(frozen=True)
class UserMessage:
    text: str


@dataclass(frozen=True)
class ToolCallDecision:
    call_id: str
    is_approved: bool


@dataclass(frozen=True)
class ModelReply:
    turn_id: str
    text: str
    tool_calls: list[RequestedToolCall] = field(default_factory=list)


@dataclass(frozen=True)
class ToolResult:
    call: ToolCall
    outcome: str
    content: str


@dataclass(frozen=True)
class CompactionRequest:
    turn_id: str
    chunk_token: str
    # Set by the summarizing Step; None when its failure route reaches the commit.
    summary: str | None = None
    summarized_through_sequence: int | None = None


@dataclass(frozen=True)
class HistoryPageRequest:
    page_token: str = ""


@dataclass(frozen=True)
class HistoryPage:
    page_token: str
    messages: list[ConversationMessage]
    next_page_token: str


@dataclass(frozen=True)
class ConversationSnapshot:
    model_choice: str
    current_turn: TravelTurn | None
    recent_messages: list[ConversationMessage]
    older_page_token: str
    pending_approval: ToolCall | None
    queued_messages: list[str]
    pending_tool_calls: list[PendingToolCall]
    summarized_through_sequence: int


CONVERSATION_STATE = Attribute("conversation-state", ConversationState)
MODEL_CHOICE = Attribute("model-choice", str)
PENDING_APPROVAL = Attribute("pending-approval", ToolCall)
CONVERSATION_MESSAGES = AttributeMap("conversation-messages", MessageChunk)

USER_MESSAGES = Channel("user-messages", UserMessage)
# Keyed by tool-call ID, so an approval releases only its own call.
TOOL_APPROVALS = ChannelMap("tool-approvals", ToolCallDecision)

ANSWER_TEXT = Stream("answer-text", str, 1 << 20)

# Shared by the Stop RPC and every Step that writes turn state.
TURN_STATE_LOCKS = (
    CONVERSATION_STATE.lock(),
    PENDING_APPROVAL.lock(),
    CONVERSATION_MESSAGES.lock(CURRENT_CHUNK_KEY),
)
TURN_STATE_STEP_OPTIONS = StepOptions(
    execute_lock_attributes=TURN_STATE_LOCKS,
    execute_load_attribute_map_instances=(CONVERSATION_MESSAGES.load(CURRENT_CHUNK_KEY),),
)
SHORT_RETRY = RetryPolicy(maximum_attempts=3, maximum_interval=timedelta(seconds=5))


# dex:group group-id:conversation group-label:"Conversation"
# dex:explanation text:"Wait for the employee's next queued message and start a turn that answers it."
class AwaitUserMessage(Step[None]):
    def get_step_options(self) -> StepOptions:
        return TURN_STATE_STEP_OPTIONS

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(USER_MESSAGES.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        messages = USER_MESSAGES.results(context)
        if len(messages) != 1:
            raise RuntimeError(f"expected one user message, got {len(messages)}")
        state = read_conversation_state(context)
        turn_id = f"turn-{state.next_sequence}"
        # The model choice is copied once per turn, so a switch applies from the next answer.
        turn = TravelTurn(turn_id=turn_id, model_choice=read_model_choice(context), status="running")
        state = replace(state, current_turn=turn, pending_tool_calls=[])
        state = append_messages(context, state, [ConversationMessage(0, turn_id, "user", messages[0].text)])
        chunk_token = next_unsummarized_chunk_token(state)
        if chunk_token:
            return go_to_many(
                StepMovement.of(
                    CompactConversationHistory,
                    CompactionRequest(turn_id, chunk_token),
                    options=compaction_step_options(chunk_token),
                )
            )
        return go_to(CallTravelModel, turn_id)


# dex:group group-id:model group-label:"Model"
# dex:explanation text:"Summarize one archived message chunk without holding a lock, so Stop is never blocked."
class CompactConversationHistory(Step[CompactionRequest]):
    def __init__(self, model: TravelLanguageModel) -> None:
        self.model = model

    def get_step_options(self) -> StepOptions:
        return compaction_step_options(CURRENT_CHUNK_KEY)

    async def execute(self, context: AsyncContext, input: CompactionRequest) -> StepDecision:
        state = read_conversation_state(context)
        if not is_turn_running(state, input.turn_id) or state.current_turn.stop_requested:
            return dead_end()
        chunk = CONVERSATION_MESSAGES.get(context, input.chunk_token)
        summary = await self.model.summarize_conversation(
            state.summary, [to_model_message(message) for message in chunk.messages]
        )
        return go_to(
            CommitConversationSummary,
            replace(input, summary=summary, summarized_through_sequence=chunk.messages[-1].sequence),
        )


# dex:group group-id:model group-label:"Model"
# dex:explanation text:"Store a new summary for its explicit range, or continue without one when summarizing failed."
class CommitConversationSummary(Step[CompactionRequest]):
    def get_step_options(self) -> StepOptions:
        return TURN_STATE_STEP_OPTIONS

    def execute(self, context: Context, input: CompactionRequest) -> StepDecision:
        state = read_conversation_state(context)
        if not is_turn_running(state, input.turn_id) or state.current_turn.stop_requested:
            return dead_end()
        if input.summary is None or input.summarized_through_sequence is None:
            # Summarizing failed after its retries: answer from the older summary; the next turn tries again.
            return go_to(CallTravelModel, input.turn_id)
        if input.chunk_token == next_unsummarized_chunk_token(state):
            # The summary covers an explicit range; the archived chunk stays for paged history.
            state = replace(
                state, summary=input.summary, summarized_through_sequence=input.summarized_through_sequence
            )
            CONVERSATION_STATE.set(context, state)
        chunk_token = next_unsummarized_chunk_token(state)
        if chunk_token:
            return go_to_many(
                StepMovement.of(
                    CompactConversationHistory,
                    CompactionRequest(input.turn_id, chunk_token),
                    options=compaction_step_options(chunk_token),
                )
            )
        return go_to(CallTravelModel, input.turn_id)


# dex:group group-id:model group-label:"Model"
# dex:explanation text:"Call the employee's chosen model with the summary and recent messages, streaming its answer."
class CallTravelModel(Step[str]):
    def __init__(self, model: TravelLanguageModel) -> None:
        self.model = model

    def get_step_options(self) -> StepOptions:
        # The model call has no external effect, so Stop may cancel it and Dex may retry it.
        return StepOptions(
            execute_method_timeout=timedelta(minutes=5),
            heartbeat_timeout=timedelta(minutes=2),
            execute_retry=SHORT_RETRY,
            execute_load_attribute_map_instances=(CONVERSATION_MESSAGES.load(CURRENT_CHUNK_KEY),),
        ).on_execute_failure_proceed_to(RecordModelFailure)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        state = read_conversation_state(context)
        if not is_turn_running(state, input) or state.current_turn.stop_requested:
            return dead_end()
        # Dex owns the context: a summary plus the messages after its range, rebuilt for every call.
        recent = [
            to_model_message(message)
            for message in read_message_chunk(context, CURRENT_CHUNK_KEY).messages
            if message.sequence > state.summarized_through_sequence
        ]
        request = TravelModelRequest(state.current_turn.model_choice, state.summary, recent)
        answer_text = ANSWER_TEXT.buffered_text(context)
        reply: TravelModelReply | None = None
        async for event in self.model.stream_travel_answer(request):
            if event.reply is not None:
                reply = event.reply
            else:
                answer_text.write(event.delta)
        if reply is None:
            raise RuntimeError("the model stream ended without a reply")
        return go_to(CommitModelReply, ModelReply(input, reply.text, list(reply.tool_calls)))


# dex:group group-id:model group-label:"Model"
# dex:explanation text:"Record that the model could not answer after its retries and end the turn."
class RecordModelFailure(Step[str]):
    def get_step_options(self) -> StepOptions:
        return TURN_STATE_STEP_OPTIONS

    def execute(self, context: Context, input: str) -> StepDecision:
        state = read_conversation_state(context)
        if not is_turn_running(state, input):
            return dead_end()
        if state.current_turn.stop_requested:
            finish_stopped_turn(context, state)
            return go_to(AwaitUserMessage, None)
        state = replace(state, current_turn=replace(state.current_turn, status="failed"))
        failure = ConversationMessage(
            0, input, "assistant", "Sorry, the assistant could not answer. Please try again."
        )
        append_messages(context, state, [failure])
        return go_to(AwaitUserMessage, None)


# dex:group group-id:model group-label:"Model"
# dex:explanation text:"Commit the model's answer and its tool calls with stable IDs, or end the turn."
class CommitModelReply(Step[ModelReply]):
    def get_step_options(self) -> StepOptions:
        return TURN_STATE_STEP_OPTIONS

    def execute(self, context: Context, input: ModelReply) -> StepDecision:
        state = read_conversation_state(context)
        if not is_turn_running(state, input.turn_id):
            return dead_end()
        if state.current_turn.stop_requested:
            finish_stopped_turn(context, state)
            return go_to(AwaitUserMessage, None)
        tool_calls = [
            ToolCall(f"call-{state.next_sequence}-{index + 1}", input.turn_id, requested.tool_name, dict(requested.arguments))
            for index, requested in enumerate(input.tool_calls)
        ]
        turn = state.current_turn if tool_calls else replace(state.current_turn, status="completed")
        state = replace(
            state,
            current_turn=turn,
            pending_tool_calls=[*state.pending_tool_calls, *(PendingToolCall(call, "planned") for call in tool_calls)],
        )
        append_messages(
            context, state, [ConversationMessage(0, input.turn_id, "assistant", input.text, tool_calls=tool_calls)]
        )
        if not tool_calls:
            return go_to(AwaitUserMessage, None)
        return go_to(RouteNextToolCall, input.turn_id)


# dex:group group-id:tools group-label:"Tools"
# dex:explanation text:"Run the next read-only call, ask approval for a card call, or call the model again."
class RouteNextToolCall(Step[str]):
    def get_step_options(self) -> StepOptions:
        return TURN_STATE_STEP_OPTIONS

    def execute(self, context: Context, input: str) -> StepDecision:
        state = read_conversation_state(context)
        if not is_turn_running(state, input):
            return dead_end()
        if state.current_turn.stop_requested:
            finish_stopped_turn(context, state)
            return go_to(AwaitUserMessage, None)
        if not state.pending_tool_calls:
            chunk_token = next_unsummarized_chunk_token(state)
            if chunk_token:
                return go_to_many(
                    StepMovement.of(
                        CompactConversationHistory,
                        CompactionRequest(input, chunk_token),
                        options=compaction_step_options(chunk_token),
                    )
                )
            return go_to(CallTravelModel, input)
        call = state.pending_tool_calls[0].call
        rest = state.pending_tool_calls[1:]
        if is_read_only_tool(call.tool_name):
            CONVERSATION_STATE.set(context, replace(state, pending_tool_calls=[PendingToolCall(call, "running"), *rest]))
            return go_to(RunReadOnlyTool, call)
        if is_card_tool(call.tool_name):
            CONVERSATION_STATE.set(
                context, replace(state, pending_tool_calls=[PendingToolCall(call, "awaiting_approval"), *rest])
            )
            # Stored so a reloaded screen shows the approval that is waiting.
            PENDING_APPROVAL.set(context, call)
            return go_to(AwaitToolApproval, call)
        record_tool_result(context, state, ToolResult(call, "failed", f"There is no tool named {call.tool_name}."))
        return go_to(RouteNextToolCall, input)


# dex:group group-id:tools group-label:"Tools"
# dex:explanation text:"Search flights or read the travel policy; both only read, so they may retry."
class RunReadOnlyTool(Step[ToolCall]):
    def __init__(self, services: TravelServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=1), execute_retry=SHORT_RETRY
        ).on_execute_failure_proceed_to(RecordToolFailure)

    async def execute(self, context: AsyncContext, input: ToolCall) -> StepDecision:
        if input.tool_name == TOOL_SEARCH_FLIGHTS:
            content = await self.services.search_flights(input.arguments)
        elif input.tool_name == TOOL_READ_TRAVEL_POLICY:
            content = await self.services.read_travel_policy(input.arguments)
        else:
            raise RuntimeError(f"{input.tool_name} is not a read-only tool")
        return go_to(RecordToolResult, ToolResult(input, "done", content))


# dex:group group-id:tools group-label:"Tools"
# dex:explanation text:"Wait for the employee to approve or reject this exact booking or cancellation."
class AwaitToolApproval(Step[ToolCall]):
    def get_step_options(self) -> StepOptions:
        return TURN_STATE_STEP_OPTIONS

    def wait_for(self, context: Context, input: ToolCall) -> Wait:
        return Wait.until(TOOL_APPROVALS.for_one(input.call_id))

    def execute(self, context: Context, input: ToolCall) -> StepDecision:
        decisions = TOOL_APPROVALS.results(context, input.call_id)
        if len(decisions) != 1:
            raise RuntimeError(f"expected one decision for call {input.call_id}, got {len(decisions)}")
        state = read_conversation_state(context)
        if not is_turn_running(state, input.turn_id):
            return dead_end()
        if state.current_turn.stop_requested:
            finish_stopped_turn(context, state)
            return go_to(AwaitUserMessage, None)
        PENDING_APPROVAL.delete(context)
        # Only a literal True approves.
        if decisions[0].is_approved is not True:
            record_tool_result(context, state, ToolResult(input, "declined", "The employee rejected this request."))
            return go_to(RouteNextToolCall, input.turn_id)
        pending = [
            PendingToolCall(input, "running") if item.call.call_id == input.call_id else item
            for item in state.pending_tool_calls
        ]
        CONVERSATION_STATE.set(context, replace(state, pending_tool_calls=pending))
        return go_to(RunCardTool, input)


# dex:group group-id:tools group-label:"Tools"
# dex:explanation text:"Book a flight or cancel a booking once, with a reference from the Flow ID and call ID."
class RunCardTool(Step[ToolCall]):
    def __init__(self, services: TravelServices) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        # One attempt: the card is charged at most once, and Stop never cancels this Step.
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_durability=StepDurability.SYNC,
            execute_retry=RetryPolicy(maximum_attempts=1),
        ).on_execute_failure_proceed_to(RecordToolFailure)

    async def execute(self, context: AsyncContext, input: ToolCall) -> StepDecision:
        # Read without a lock: a Stop committed before the call cancels it; a later Stop lets it finish.
        state = read_conversation_state(context)
        if is_turn_running(state, input.turn_id) and state.current_turn.stop_requested:
            return go_to(RecordToolResult, ToolResult(input, "canceled", "Stopped before the request was sent."))
        reference = card_reference(context.flow_id, input.call_id)
        if input.tool_name == TOOL_BOOK_FLIGHT:
            content = await self.services.book_flight(input.arguments, reference, input.call_id)
        elif input.tool_name == TOOL_CANCEL_BOOKING:
            content = await self.services.cancel_booking(input.arguments, reference, input.call_id)
        else:
            raise RuntimeError(f"{input.tool_name} is not a card tool")
        return go_to(RecordToolResult, ToolResult(input, "done", content))


# dex:group group-id:tools group-label:"Tools"
# dex:explanation text:"Commit a finished tool result, then continue the turn or finish a requested stop."
class RecordToolResult(Step[ToolResult]):
    def get_step_options(self) -> StepOptions:
        return TURN_STATE_STEP_OPTIONS

    def execute(self, context: Context, input: ToolResult) -> StepDecision:
        state = read_conversation_state(context)
        if not is_turn_running(state, input.call.turn_id):
            return dead_end()
        state = record_tool_result(context, state, input)
        if state.current_turn.stop_requested:
            finish_stopped_turn(context, state)
            return go_to(AwaitUserMessage, None)
        return go_to(RouteNextToolCall, input.call.turn_id)


# dex:group group-id:tools group-label:"Tools"
# dex:explanation text:"Record a tool call that failed after its retries; a card call without proof is outcome unknown."
class RecordToolFailure(Step[ToolCall]):
    def get_step_options(self) -> StepOptions:
        return TURN_STATE_STEP_OPTIONS

    def execute(self, context: Context, input: ToolCall) -> StepDecision:
        state = read_conversation_state(context)
        if not is_turn_running(state, input.turn_id):
            return dead_end()
        failure = context.recovery_error
        detail = failure.detail if failure is not None else "no failure detail"
        if is_card_tool(input.tool_name):
            # Never retried with a new reference: the vendor may have booked before timing out.
            result = ToolResult(
                input,
                "outcome_unknown",
                f"{input.tool_name} reported no result ({detail}). It may have taken effect under "
                f"reference {card_reference(context.flow_id, input.call_id)}; check before trying again.",
            )
        else:
            result = ToolResult(input, "failed", f"{input.tool_name} failed: {detail}")
        state = record_tool_result(context, state, result)
        if state.current_turn.stop_requested:
            finish_stopped_turn(context, state)
            return go_to(AwaitUserMessage, None)
        return go_to(RouteNextToolCall, input.turn_id)


# dex:group group-id:conversation group-label:"Conversation"
# dex:explanation text:"Resolve a stopped turn: keep committed results, cancel calls that never started."
class ResolveStoppedTurn(Step[str]):
    def get_step_options(self) -> StepOptions:
        return TURN_STATE_STEP_OPTIONS

    def execute(self, context: Context, input: str) -> StepDecision:
        state = read_conversation_state(context)
        if not is_turn_running(state, input):
            return dead_end()
        # A started card call finishes; its RecordToolResult then resolves the turn.
        if any(pending.progress == "running" for pending in state.pending_tool_calls):
            return dead_end()
        finish_stopped_turn(context, state)
        return go_to(AwaitUserMessage, None)


class TravelAssistantFlow(Flow[None]):
    def __init__(self, model: TravelLanguageModel, services: TravelServices) -> None:
        self.compact_conversation_history = CompactConversationHistory(model)
        self.call_travel_model = CallTravelModel(model)
        self.run_read_only_tool = RunReadOnlyTool(services)
        self.run_card_tool = RunCardTool(services)

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(AwaitUserMessage()).other_steps(
            self.compact_conversation_history,
            CommitConversationSummary(),
            self.call_travel_model,
            RecordModelFailure(),
            CommitModelReply(),
            RouteNextToolCall(),
            self.run_read_only_tool,
            AwaitToolApproval(),
            self.run_card_tool,
            RecordToolResult(),
            RecordToolFailure(),
            ResolveStoppedTurn(),
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(
            CONVERSATION_STATE,
            MODEL_CHOICE,
            PENDING_APPROVAL,
            CONVERSATION_MESSAGES,
            USER_MESSAGES,
            TOOL_APPROVALS,
            ANSWER_TEXT,
        )

    @rpc()
    def send_user_message(self, context: Context, input: UserMessage) -> RPCResult[bool]:
        """Queues a message; it is answered after every earlier message, in order."""
        text = input.text.strip()
        if not text:
            return RPCResult(False)
        USER_MESSAGES.publish(context, UserMessage(text))
        return RPCResult(True)

    @rpc(lock_attributes=(PENDING_APPROVAL.lock(),))
    def decide_tool_call(self, context: Context, input: ToolCallDecision) -> RPCResult[bool]:
        """Approves or rejects the pending call with this ID; False when it is not waiting."""
        try:
            pending = PENDING_APPROVAL.get(context)
        except KeyError:
            return RPCResult(False)
        if pending.call_id != input.call_id:
            return RPCResult(False)
        PENDING_APPROVAL.delete(context)
        TOOL_APPROVALS.publish(context, input.call_id, input)
        return RPCResult(True)

    @rpc(lock_attributes=(CONVERSATION_STATE.lock(),))
    def stop_current_turn(self, context: Context) -> RPCResult[bool]:
        """Records a stop request for the running turn, cancels its effect-free Steps, and
        schedules the Step that resolves the turn. A running card tool is never canceled."""
        state = read_conversation_state(context)
        turn = state.current_turn
        if turn is None or turn.status != "running" or turn.stop_requested:
            return RPCResult(False)
        CONVERSATION_STATE.set(context, replace(state, current_turn=replace(turn, stop_requested=True)))
        return RPCResult(
            True,
            next_steps=(StepMovement.of(ResolveStoppedTurn, turn.turn_id),),
            canceling_steps=(CompactConversationHistory, CallTravelModel, AwaitToolApproval),
        )

    @rpc()
    def set_model_choice(self, context: Context, input: str) -> RPCResult[bool]:
        """Switches between the fast and the careful model from the next answer on."""
        if input not in (MODEL_CHOICE_FAST, MODEL_CHOICE_CAREFUL):
            raise ValueError(f"model choice must be {MODEL_CHOICE_FAST} or {MODEL_CHOICE_CAREFUL}")
        MODEL_CHOICE.set(context, input)
        return RPCResult(True)

    @rpc()
    def get_history_page(self, context: Context, input: HistoryPageRequest) -> RPCResult[HistoryPage]:
        """Returns one chunk of saved messages; the caller loads only the chunk its token names."""
        page_token = validate_history_page_token(input.page_token)
        chunk = read_message_chunk(context, page_token)
        next_page_token = ""
        if page_token == CURRENT_CHUNK_KEY:
            next_page_token = read_conversation_state(context).latest_archived_chunk_token
        elif int(page_token) > MESSAGE_CHUNK_SIZE:
            next_page_token = archive_chunk_token(int(page_token) - MESSAGE_CHUNK_SIZE)
        return RPCResult(HistoryPage(page_token, list(reversed(chunk.messages)), next_page_token))

    @rpc(
        load_attribute_map_instances=(CONVERSATION_MESSAGES.load(CURRENT_CHUNK_KEY),),
        load_channels=(USER_MESSAGES,),
    )
    def get_conversation_snapshot(self, context: Context) -> RPCResult[ConversationSnapshot]:
        """Returns everything the screen shows after a reload."""
        state = read_conversation_state(context)
        try:
            pending_approval: ToolCall | None = PENDING_APPROVAL.get(context)
        except KeyError:
            pending_approval = None
        return RPCResult(
            ConversationSnapshot(
                model_choice=read_model_choice(context),
                current_turn=state.current_turn,
                recent_messages=list(read_message_chunk(context, CURRENT_CHUNK_KEY).messages),
                older_page_token=state.latest_archived_chunk_token,
                pending_approval=pending_approval,
                queued_messages=[message.value.text for message in USER_MESSAGES.pending_messages(context)],
                pending_tool_calls=list(state.pending_tool_calls),
                summarized_through_sequence=state.summarized_through_sequence,
            )
        )


def finish_stopped_turn(context: Context, state: ConversationState) -> None:
    """Writes a canceled result for every call that never started, clears the pending approval,
    and marks the turn stopped. Callers hold TURN_STATE_LOCKS."""
    canceled = [
        ConversationMessage(
            0,
            pending.call.turn_id,
            "tool",
            "Stopped by the employee before it ran.",
            tool_call_id=pending.call.call_id,
            tool_name=pending.call.tool_name,
            outcome="canceled",
        )
        for pending in state.pending_tool_calls
    ]
    PENDING_APPROVAL.delete(context)
    stopped = replace(state, pending_tool_calls=[], current_turn=replace(state.current_turn, status="stopped"))
    append_messages(context, stopped, canceled)


def record_tool_result(context: Context, state: ConversationState, result: ToolResult) -> ConversationState:
    """Appends the result message and removes the call from the pending list."""
    remaining = [pending for pending in state.pending_tool_calls if pending.call.call_id != result.call.call_id]
    message = ConversationMessage(
        0,
        result.call.turn_id,
        "tool",
        result.content,
        tool_call_id=result.call.call_id,
        tool_name=result.call.tool_name,
        outcome=result.outcome,
    )
    return append_messages(context, replace(state, pending_tool_calls=remaining), [message])


def append_messages(
    context: Context, state: ConversationState, messages: list[ConversationMessage]
) -> ConversationState:
    """Assigns sequences, archives a full current chunk, and saves the state.

    Only the current chunk is loaded; callers lock it and the state."""
    current = list(read_message_chunk(context, CURRENT_CHUNK_KEY).messages)
    for message in messages:
        if len(current) == MESSAGE_CHUNK_SIZE:
            archive_token = archive_chunk_token(state.current_chunk_first_sequence)
            CONVERSATION_MESSAGES.set(context, archive_token, MessageChunk(current))
            state = replace(
                state, latest_archived_chunk_token=archive_token, current_chunk_first_sequence=state.next_sequence
            )
            current = []
        current.append(replace(message, sequence=state.next_sequence))
        state = replace(state, next_sequence=state.next_sequence + 1)
    CONVERSATION_MESSAGES.set(context, CURRENT_CHUNK_KEY, MessageChunk(current))
    CONVERSATION_STATE.set(context, state)
    return state


def next_unsummarized_chunk_token(state: ConversationState) -> str:
    """The oldest archived chunk the summary does not cover yet, or ""."""
    first_unsummarized = state.summarized_through_sequence + 1
    if first_unsummarized >= state.current_chunk_first_sequence:
        return ""
    return archive_chunk_token(first_unsummarized)


def compaction_step_options(chunk_token: str) -> StepOptions:
    """Loads exactly the archived chunk that the compaction reads; no lock, so Stop never waits for it."""
    return StepOptions(
        execute_retry=SHORT_RETRY,
        execute_load_attribute_map_instances=(CONVERSATION_MESSAGES.load(chunk_token),),
    ).on_execute_failure_proceed_to(CommitConversationSummary)


def card_reference(flow_id: str, call_id: str) -> str:
    """The caller-chosen booking reference: unique across conversations and the same on every retry."""
    return f"{flow_id}/{call_id}"


def is_turn_running(state: ConversationState, turn_id: str) -> bool:
    turn = state.current_turn
    return turn is not None and turn.turn_id == turn_id and turn.status == "running"


def archive_chunk_token(first_sequence: int) -> str:
    return str(first_sequence).zfill(20)


def validate_history_page_token(page_token: str) -> str:
    """Accepts "", "current", or an archived chunk token."""
    if page_token in ("", CURRENT_CHUNK_KEY):
        return CURRENT_CHUNK_KEY
    if len(page_token) != 20 or not page_token.isdigit():
        raise ValueError(f"invalid page token {page_token!r}")
    first_sequence = int(page_token)
    if first_sequence == 0 or (first_sequence - 1) % MESSAGE_CHUNK_SIZE != 0:
        raise ValueError(f"invalid page token {page_token!r}")
    return page_token


def to_model_message(message: ConversationMessage) -> ModelMessage:
    return ModelMessage(
        role=message.role,
        text=message.text,
        tool_name=message.tool_name,
        tool_call_id=message.tool_call_id,
        tool_calls=tuple(ModelToolCall(call.call_id, call.tool_name, call.arguments) for call in message.tool_calls),
    )


def read_conversation_state(context: Context) -> ConversationState:
    try:
        return CONVERSATION_STATE.get(context)
    except KeyError:
        return ConversationState()


def read_model_choice(context: Context) -> str:
    try:
        return MODEL_CHOICE.get(context)
    except KeyError:
        return MODEL_CHOICE_FAST


def read_message_chunk(context: Context, key: str) -> MessageChunk:
    try:
        return CONVERSATION_MESSAGES.get(context, key)
    except KeyError:
        if key != CURRENT_CHUNK_KEY:
            raise
        return MessageChunk()
