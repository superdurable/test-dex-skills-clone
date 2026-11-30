"""The travel conversation Flow: one durable run per employee.

Graph (the loop head is AwaitUserMessage):

  AwaitUserMessage -> GenerateAnswer -+-> AwaitUserMessage            (final text)
                          ^   |       +-> SummarizeOlderMessages -> AwaitUserMessage
                          |   |       +-> GenerateAnswer             (read-only tool ran)
                          |   +-------+-> AwaitApproval -> BookFlight / CancelBooking
                          +--------------------------------------------+   (or denied)
  Stop RPC -> cancels GenerateAnswer + AwaitApproval, starts ResolveStoppedTurn.
  Charging steps are never cancelled; they finish and record their result.

State ownership: only Steps write CONVERSATION and HISTORY, all under the same
locks. RPCs only publish to Channels, write MODEL_MODE, or read.
"""

import asyncio
import hashlib
import json
import re
from dataclasses import replace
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
    RPCInvokeOptions,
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
    rpc,
)

from .models import (
    CAREFUL,
    CHARGING_TOOLS,
    CHUNK_SIZE,
    FAST,
    IDLE,
    MODEL,
    MODEL_IDS,
    AWAITING_APPROVAL,
    TOOL,
    AnswerEvent,
    ApprovalDecision,
    ApprovalReceipt,
    ApprovalRequest,
    ChatMessage,
    ConversationSnapshot,
    ConversationState,
    HistoryChunk,
    HistoryPage,
    ModelModeReceipt,
    PendingApproval,
    QueuedUserMessage,
    SendMessageRequest,
    SendReceipt,
    StopReceipt,
)
from .services import Services, ToolCall

# ---------------------------------------------------------------- persistence

CONVERSATION = Attribute("conversation", ConversationState)
MODEL_MODE = Attribute("model-mode", str)  # written only by set_model_mode
HISTORY = AttributeMap("history", HistoryChunk)  # full history, chunked, never deleted
USER_MESSAGES = Channel("user-messages", QueuedUserMessage)  # FIFO: answered in order sent
APPROVALS = ChannelMap("approvals", ApprovalDecision)  # one key per tool call id
ANSWER_STREAM = Stream("answer", AnswerEvent, 1 << 20)  # best-effort live view

CURRENT = "current"  # the only mutable chunk
PREVIOUS = "previous"  # copy of the newest archived chunk, for the model window
KEEP_RECENT = 16  # newest messages never summarized
SUMMARY_BATCH = 24  # unsummarized messages beyond KEEP_RECENT that trigger a summary
MAX_CONTEXT_MESSAGES = 60  # hard cap on recent messages sent to the model
MAX_MODEL_CALLS_PER_TURN = 6
SYSTEM_PROMPT = "You are the company travel assistant. Follow the travel policy. Never charge without approval."

# Every Step that writes CONVERSATION or HISTORY declares these, so they serialize.
WRITER_LOCKS = (CONVERSATION.lock(), HISTORY.lock(CURRENT), HISTORY.lock(PREVIOUS))
WRITER_LOADS = (HISTORY.load(CURRENT), HISTORY.load(PREVIOUS))


def chunk_token(index: int) -> str:
    return f"{index:08d}"


def load_state(context: Context) -> ConversationState:
    return CONVERSATION.get(context) or ConversationState()


def request_digest(tool_name: str, tool_args: str) -> str:
    canonical = json.dumps(json.loads(tool_args), sort_keys=True, separators=(",", ":"))
    return hashlib.sha256(f"{tool_name}\n{canonical}".encode()).hexdigest()


def history_page_options(token: str) -> RPCInvokeOptions:
    """Per-call load for get_history_page: only the requested chunk is read."""
    return RPCInvokeOptions(load_attribute_map_instances=(HISTORY.load(token),))


def append_messages(
    context: Context, state: ConversationState, drafts: list[ChatMessage]
) -> ConversationState:
    """Append to the current chunk; archive it when full. Caller writes CONVERSATION."""
    current = list((HISTORY.get(context, CURRENT) or HistoryChunk()).messages)
    for draft in drafts:
        current.append(replace(draft, seq=state.next_seq))
        state = replace(state, next_seq=state.next_seq + 1)
        if len(current) >= CHUNK_SIZE:
            full = HistoryChunk(current)
            HISTORY.set(context, chunk_token(state.chunk_index), full)  # immutable from now on
            HISTORY.set(context, PREVIOUS, full)
            current = []
            state = replace(state, chunk_index=state.chunk_index + 1)
    HISTORY.set(context, CURRENT, HistoryChunk(current))
    return state


def loaded_messages(context: Context) -> list[ChatMessage]:
    previous = (HISTORY.get(context, PREVIOUS) or HistoryChunk()).messages
    current = (HISTORY.get(context, CURRENT) or HistoryChunk()).messages
    return sorted([*previous, *current], key=lambda m: m.seq)


def model_window(context: Context, state: ConversationState) -> list[ChatMessage]:
    """Recent messages for the model; everything older is in state.summary."""
    floor = max(state.summarized_through, state.next_seq - MAX_CONTEXT_MESSAGES)
    window = [m for m in loaded_messages(context) if m.seq >= floor]
    while window and window[0].role == "tool_result":  # never start on an orphan result
        window = window[1:]
    return window


def needs_summary(state: ConversationState) -> bool:
    return state.next_seq - state.summarized_through > KEEP_RECENT + SUMMARY_BATCH


def tool_result(state: ConversationState, call_id: str, tool: str, outcome: str, text: str) -> ChatMessage:
    return ChatMessage(
        seq=0, role="tool_result", text=text, turn_id=state.turn_id,
        call_id=call_id, tool_name=tool, outcome=outcome,
    )


def stopped_notice(state: ConversationState) -> ChatMessage:
    return ChatMessage(
        seq=0, role="assistant", text="(Answer stopped by the employee.)",
        turn_id=state.turn_id, outcome="stopped",
    )


def stop_turn(context: Context, state: ConversationState, drafts: list[ChatMessage]) -> None:
    """Record a stopped turn: keep what is committed, add the notice, go idle."""
    state = append_messages(context, state, [*drafts, stopped_notice(state)])
    CONVERSATION.set(
        context,
        replace(state, status=IDLE, approval=PendingApproval(), stop_requested=False, iteration=0),
    )
    ANSWER_STREAM.write(context, AnswerEvent(state.turn_id, "stopped"))


def resume_turn(context: Context, state: ConversationState, drafts: list[ChatMessage]) -> ConversationState:
    """Record a tool outcome and hand the turn back to the model."""
    state = append_messages(context, state, drafts)
    state = replace(state, status=MODEL, approval=PendingApproval())
    CONVERSATION.set(context, state)
    return state


# ---------------------------------------------------------------------- steps


# dex:group group-id:intake group-label:"Intake"
# dex:explanation text:"Wait for the next employee message, record it, and start the answer."
class AwaitUserMessage(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=WRITER_LOCKS, execute_load_attribute_map_instances=WRITER_LOADS)

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(USER_MESSAGES.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        queued = USER_MESSAGES.results(context)[0]
        state = load_state(context)
        mode = MODEL_MODE.get(context) or FAST  # read now: a later switch applies next turn
        turn_id = state.turn_id + 1
        user = ChatMessage(seq=0, role="user", text=queued.text, turn_id=turn_id, call_id=queued.message_id)
        state = append_messages(context, state, [user])
        CONVERSATION.set(
            context,
            replace(
                state, turn_id=turn_id, status=MODEL, model_id=MODEL_IDS[mode],
                iteration=0, stop_requested=False, approval=PendingApproval(),
            ),
        )
        return go_to(GenerateAnswer, turn_id)


# dex:group group-id:answer group-label:"Answer"
# dex:explanation text:"Call the model with summary plus recent messages, stream the text, and run read-only tools."
class GenerateAnswer(Step[int]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=10),
            heartbeat_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(minutes=30)),
            execute_lock_attributes=WRITER_LOCKS,
            execute_load_attribute_map_instances=WRITER_LOADS,
        ).on_execute_failure_proceed_to(AbandonFailedAnswer)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: int
    ) -> StepDecision:
        state = load_state(context)
        if state.turn_id != input or state.status != MODEL:
            return dead_end()  # stale: the turn was stopped or resolved
        if state.iteration >= MAX_MODEL_CALLS_PER_TURN:
            giving_up = ChatMessage(seq=0, role="assistant", text="I could not finish this request.",
                                    turn_id=input, outcome="error")
            state = append_messages(context, state, [giving_up])
            CONVERSATION.set(context, replace(state, status=IDLE, iteration=0))
            ANSWER_STREAM.write(context, AnswerEvent(input, "completed"))
            return go_to(AwaitUserMessage, None)

        ANSWER_STREAM.write(context, AnswerEvent(input, "started", attempt=context.attempt))
        text = ""
        call: ToolCall | None = None
        events = self.services.model.stream(
            state.model_id, SYSTEM_PROMPT, state.summary, model_window(context, state)
        )
        pending: asyncio.Future[object] | None = None
        ticks = 0
        try:
            while True:
                if pending is None:
                    pending = asyncio.ensure_future(anext(events))
                done, _ = await asyncio.wait({pending}, timeout=0.25)
                if context.is_cancellation_requested():
                    return dead_end()  # Stop: end at once; Dex discards this attempt's writes
                ticks += 1
                if not done:
                    if ticks % 40 == 0:
                        await context.heartbeat(ticks)
                    continue
                finished, pending = pending, None
                try:
                    event = finished.result()
                except StopAsyncIteration:
                    break
                if event.text:  # type: ignore[attr-defined]
                    text += event.text  # type: ignore[attr-defined]
                    ANSWER_STREAM.write(context, AnswerEvent(input, "delta", event.text))  # type: ignore[attr-defined]
                    if ticks % 10 == 0:
                        await context.heartbeat(ticks)
                if event.tool_call is not None:  # type: ignore[attr-defined]
                    call = event.tool_call  # type: ignore[attr-defined]
                    break
        finally:
            if pending is not None:
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)  # let the generator go idle
            await events.aclose()  # type: ignore[attr-defined]

        drafts: list[ChatMessage] = []
        if text.strip():
            drafts.append(ChatMessage(seq=0, role="assistant", text=text.strip(), turn_id=input, outcome="complete"))
        if call is None:
            state = append_messages(context, state, drafts)
            state = replace(state, status=IDLE, iteration=0)
            CONVERSATION.set(context, state)
            ANSWER_STREAM.write(context, AnswerEvent(input, "completed"))
            if needs_summary(state):
                return go_to(SummarizeOlderMessages, None)
            return go_to(AwaitUserMessage, None)

        call_id = f"{context.flow_id}-t{input}-c{state.iteration}"
        drafts.append(ChatMessage(seq=0, role="tool_call", turn_id=input, call_id=call_id,
                                  tool_name=call.name, tool_args=call.args_json))
        state = replace(state, iteration=state.iteration + 1)
        if call.name in CHARGING_TOOLS:
            approval = PendingApproval(
                call_id=call_id, tool_name=call.name, tool_args=call.args_json,
                digest=request_digest(call.name, call.args_json),
                reference=f"{'BKREQ' if call.name == 'book_flight' else 'CXREQ'}-{call_id}",
                description=f"{call.name} {call.args_json}: charges or credits the company card",
            )
            state = append_messages(context, state, drafts)
            CONVERSATION.set(context, replace(state, status=AWAITING_APPROVAL, approval=approval))
            ANSWER_STREAM.write(context, AnswerEvent(input, "approval_requested", call_id))
            return go_to(AwaitApproval, call_id)

        outcome, result_text = await self._run_read_only_tool(call)
        drafts.append(tool_result(state, call_id, call.name, outcome, result_text))
        state = append_messages(context, state, drafts)
        CONVERSATION.set(context, state)
        ANSWER_STREAM.write(context, AnswerEvent(input, "tool", call.name))
        return go_to(GenerateAnswer, input)

    async def _run_read_only_tool(self, call: ToolCall) -> tuple[str, str]:
        """Read-only tools are safe to repeat, so they run inside the answer."""
        try:
            args = json.loads(call.args_json)
            if call.name == "search_flights":
                offers = await asyncio.wait_for(self.services.travel.search_flights(**args), 10)
                return "ok", "; ".join(f"{o.flight_id} {o.route} ${o.price_usd}" for o in offers)
            if call.name == "read_policy":
                return "ok", await asyncio.wait_for(self.services.travel.read_policy(**args), 10)
            return "error", f"unknown tool {call.name}"
        except (TypeError, ValueError, KeyError, TimeoutError) as error:
            return "error", f"tool failed: {error}"


# dex:group group-id:answer group-label:"Answer"
# dex:explanation text:"Record that the answer could not be produced and return to waiting for messages."
class AbandonFailedAnswer(Step[int]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=WRITER_LOCKS, execute_load_attribute_map_instances=WRITER_LOADS)

    def execute(self, context: Context, input: int) -> StepDecision:
        state = load_state(context)
        if state.turn_id != input or state.status != MODEL:
            return dead_end()
        failure = ChatMessage(seq=0, role="assistant", text="Sorry, I could not answer this time.",
                              turn_id=input, outcome="error")
        state = append_messages(context, state, [failure])
        CONVERSATION.set(context, replace(state, status=IDLE, iteration=0))
        ANSWER_STREAM.write(context, AnswerEvent(input, "completed"))
        return go_to(AwaitUserMessage, None)


# dex:group group-id:approval group-label:"Approval"
# dex:explanation text:"Wait for the employee's decision on the exact pending request."
class AwaitApproval(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=WRITER_LOCKS, execute_load_attribute_map_instances=WRITER_LOADS)

    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(APPROVALS.for_one(input))  # keyed by call id: no stale approvals

    def execute(self, context: Context, input: str) -> StepDecision:
        state = load_state(context)
        if state.status != AWAITING_APPROVAL or state.approval.call_id != input:
            return dead_end()
        decision = APPROVALS.results(context, input)[0]
        approval = state.approval
        if not decision.approved:
            denied = tool_result(state, input, approval.tool_name, "denied", "The employee denied this request.")
            state = resume_turn(context, state, [denied])
            return go_to(GenerateAnswer, state.turn_id)
        CONVERSATION.set(context, replace(state, status=TOOL))
        if approval.tool_name == "book_flight":
            return go_to(BookFlight, input)
        return go_to(CancelBooking, input)


# dex:group group-id:charge group-label:"Charge"
# dex:explanation text:"Book the approved flight on the company card using the caller-chosen reference."
class BookFlight(Step[str]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return charging_options()

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: str
    ) -> StepDecision:
        state = load_state(context)
        approval = state.approval
        if state.status != TOOL or approval.call_id != input:
            return dead_end()
        if state.stop_requested:  # Stop arrived before the booking started: do not start it
            stop_turn(context, state, [tool_result(state, input, approval.tool_name, "cancelled",
                                                   "Stopped before the booking started. Nothing was charged.")])
            return go_to(AwaitUserMessage, None)
        args = json.loads(approval.tool_args)
        # A timeout raises: Dex retries with the same reference, which the service treats as the same request.
        result = await asyncio.wait_for(
            self.services.travel.book_flight(approval.reference, args["flight_id"], args["traveler"]), 20
        )
        text = f"{result.detail}, booking reference {result.booking_reference}" if result.ok else result.detail
        state = resume_turn(context, state, [tool_result(state, input, approval.tool_name,
                                                         "ok" if result.ok else "error", text)])
        return go_to(GenerateAnswer, state.turn_id)


# dex:group group-id:charge group-label:"Charge"
# dex:explanation text:"Cancel the approved booking and credit the company card using the caller-chosen reference."
class CancelBooking(Step[str]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return charging_options()

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: str
    ) -> StepDecision:
        state = load_state(context)
        approval = state.approval
        if state.status != TOOL or approval.call_id != input:
            return dead_end()
        if state.stop_requested:
            stop_turn(context, state, [tool_result(state, input, approval.tool_name, "cancelled",
                                                   "Stopped before the cancellation started. Nothing was credited.")])
            return go_to(AwaitUserMessage, None)
        args = json.loads(approval.tool_args)
        result = await asyncio.wait_for(
            self.services.travel.cancel_booking(approval.reference, args["booking_reference"]), 20
        )
        text = f"{result.detail}, credit ${result.credit_usd}" if result.ok else result.detail
        state = resume_turn(context, state, [tool_result(state, input, approval.tool_name,
                                                         "ok" if result.ok else "error", text)])
        return go_to(GenerateAnswer, state.turn_id)


def charging_options() -> StepOptions:
    return StepOptions(
        execute_method_timeout=timedelta(seconds=30),
        execute_retry=RetryPolicy(maximum_attempts=4, initial_interval=timedelta(seconds=1),
                                  backoff_coefficient=2.0, total_duration=timedelta(minutes=5)),
        execute_durability=StepDurability.SYNC,
        execute_lock_attributes=WRITER_LOCKS,
        execute_load_attribute_map_instances=WRITER_LOADS,
    ).on_execute_failure_proceed_to(ReconcileChargeOutcome)


# dex:group group-id:charge group-label:"Charge"
# dex:explanation text:"After retries are exhausted, look the request up by its reference and record the true or unknown outcome."
class ReconcileChargeOutcome(Step[str]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=60),
            execute_lock_attributes=WRITER_LOCKS,
            execute_load_attribute_map_instances=WRITER_LOADS,
        )

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: str
    ) -> StepDecision:
        state = load_state(context)
        approval = state.approval
        if state.status != TOOL or approval.call_id != input:
            return dead_end()
        outcome, text = "unknown", (
            f"The service did not confirm the request. Reference {approval.reference}; "
            "check it before trying again."
        )
        try:  # lookups are read-only; a failed lookup keeps the outcome unknown
            if approval.tool_name == "book_flight":
                booked = await asyncio.wait_for(self.services.travel.get_booking_by_reference(approval.reference), 20)
                if booked is not None:
                    outcome = "ok" if booked.ok else "error"
                    text = f"{booked.detail}, booking reference {booked.booking_reference}"
            else:
                credited = await asyncio.wait_for(self.services.travel.get_cancellation_by_reference(approval.reference), 20)
                if credited is not None:
                    outcome = "ok" if credited.ok else "error"
                    text = f"{credited.detail}, credit ${credited.credit_usd}"
        except Exception:  # noqa: BLE001 - recorded as unknown, never fails the conversation
            pass
        result = tool_result(state, input, approval.tool_name, outcome, text)
        if state.stop_requested:  # Stop came while the charge ran: keep the result, end the turn
            stop_turn(context, state, [result])
            return go_to(AwaitUserMessage, None)
        state = resume_turn(context, state, [result])
        return go_to(GenerateAnswer, state.turn_id)


# dex:group group-id:stop group-label:"Stop"
# dex:explanation text:"Resolve a stopped turn: keep committed messages, cancel pending work, and return to waiting."
class ResolveStoppedTurn(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=WRITER_LOCKS, execute_load_attribute_map_instances=WRITER_LOADS)

    def execute(self, context: Context, input: None) -> StepDecision:
        state = load_state(context)  # the lock makes this the state after any running Step committed
        if state.status == IDLE:
            return dead_end()  # the answer finished first
        if state.status == TOOL:
            # A charging Step owns the turn. It finishes (or never starts) and then ends the turn.
            CONVERSATION.set(context, replace(state, stop_requested=True))
            return dead_end()
        drafts: list[ChatMessage] = []
        if state.status == AWAITING_APPROVAL:
            drafts.append(tool_result(state, state.approval.call_id, state.approval.tool_name, "cancelled",
                                      "Stopped before approval. Nothing was charged."))
        stop_turn(context, state, drafts)
        return go_to(AwaitUserMessage, None).with_canceling_steps(GenerateAnswer, AwaitApproval)


# dex:group group-id:memory group-label:"Memory"
# dex:explanation text:"Fold older messages into the cumulative summary; the full history stays stored."
class SummarizeOlderMessages(Step[None]):
    def __init__(self, services: Services) -> None:
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(minutes=2),
            execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(minutes=10)),
            execute_lock_attributes=WRITER_LOCKS,
            execute_load_attribute_map_instances=WRITER_LOADS,
        ).on_execute_failure_proceed_to(ContinueWithoutSummary)

    async def execute(  # type: ignore[override]
        self, context: AsyncContext, input: None
    ) -> StepDecision:
        state = load_state(context)
        upto = state.next_seq - KEEP_RECENT
        older = [m for m in loaded_messages(context) if state.summarized_through <= m.seq < upto]
        if upto > state.summarized_through:
            summary = await asyncio.wait_for(
                self.services.model.summarize(MODEL_IDS[FAST], state.summary, older), 60
            )
            CONVERSATION.set(context, replace(state, summary=summary, summarized_through=upto))
        return go_to(AwaitUserMessage, None)


# dex:group group-id:memory group-label:"Memory"
# dex:explanation text:"Skip a failed summary; the next answer retries it and nothing is lost."
class ContinueWithoutSummary(Step[None]):
    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(AwaitUserMessage, None)


# ----------------------------------------------------------------------- flow


class TravelConversationFlow(Flow[None]):
    """One run per employee, started once with the ID from conversation_flow_id."""

    def __init__(self, services: Services) -> None:
        self.await_user_message = AwaitUserMessage()
        self.generate_answer = GenerateAnswer(services)
        self.abandon_failed_answer = AbandonFailedAnswer()
        self.await_approval = AwaitApproval()
        self.book_flight = BookFlight(services)
        self.cancel_booking = CancelBooking(services)
        self.reconcile_charge_outcome = ReconcileChargeOutcome(services)
        self.resolve_stopped_turn = ResolveStoppedTurn()
        self.summarize_older_messages = SummarizeOlderMessages(services)
        self.continue_without_summary = ContinueWithoutSummary()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.await_user_message).other_steps(
            self.generate_answer,
            self.abandon_failed_answer,
            self.await_approval,
            self.book_flight,
            self.cancel_booking,
            self.reconcile_charge_outcome,
            self.resolve_stopped_turn,
            self.summarize_older_messages,
            self.continue_without_summary,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(CONVERSATION, MODEL_MODE, HISTORY, USER_MESSAGES, APPROVALS, ANSWER_STREAM)

    @rpc(timeout=timedelta(seconds=10))
    def send_message(self, context: Context, request: SendMessageRequest) -> RPCResult[SendReceipt]:
        if not request.message_id.strip() or not request.text.strip():
            return RPCResult(SendReceipt(False, request.message_id, "message id and text are required"))
        USER_MESSAGES.publish(context, QueuedUserMessage(request.message_id, request.text))
        return RPCResult(SendReceipt(True, request.message_id))

    @rpc(timeout=timedelta(seconds=10))
    def decide_approval(self, context: Context, request: ApprovalRequest) -> RPCResult[ApprovalReceipt]:
        state = load_state(context)
        pending = state.approval
        if state.status != AWAITING_APPROVAL or pending.call_id != request.call_id:
            return RPCResult(ApprovalReceipt(False, "no such approval is waiting"))
        if pending.digest != request.digest:
            return RPCResult(ApprovalReceipt(False, "approval does not match the pending request"))
        APPROVALS.publish(context, request.call_id, ApprovalDecision(request.approved))
        return RPCResult(ApprovalReceipt(True))

    @rpc(timeout=timedelta(seconds=10))
    def stop_answer(self, context: Context) -> RPCResult[StopReceipt]:
        if load_state(context).status == IDLE:
            return RPCResult(StopReceipt(False, "nothing is running"))
        # Cancel only Steps with no external effect. The follow-up Step decides the outcome.
        return RPCResult(
            StopReceipt(True),
            next_steps=(StepMovement.of(ResolveStoppedTurn, None),),
        ).with_canceling_steps(GenerateAnswer, AwaitApproval)

    @rpc(timeout=timedelta(seconds=10))
    def set_model_mode(self, context: Context, mode: str) -> RPCResult[ModelModeReceipt]:
        if mode not in (FAST, CAREFUL):
            return RPCResult(ModelModeReceipt(False, mode, "mode must be fast or careful"))
        MODEL_MODE.set(context, mode)
        return RPCResult(ModelModeReceipt(True, mode))

    @rpc(timeout=timedelta(seconds=10), load_channels=(USER_MESSAGES,))
    def get_conversation_snapshot(self, context: Context) -> RPCResult[ConversationSnapshot]:
        state = load_state(context)
        queued = [m.value for m in USER_MESSAGES.pending_messages(context)]
        return RPCResult(ConversationSnapshot(
            employee_id=state.employee_id, status=state.status, turn_id=state.turn_id,
            message_count=state.next_seq, chunk_index=state.chunk_index,
            model_mode=MODEL_MODE.get(context) or FAST, active_model_id=state.model_id,
            approval=state.approval, queued_messages=queued, has_summary=bool(state.summary),
        ))

    @rpc(timeout=timedelta(seconds=10))
    def get_history_page(self, context: Context, token: str) -> RPCResult[HistoryPage]:
        """Pages run newest to oldest. Call with history_page_options(token)."""
        state = load_state(context)
        if token == CURRENT:
            index, key = state.chunk_index, CURRENT
        elif re.fullmatch(r"\d{8}", token) and int(token) < state.chunk_index:
            index, key = int(token), token
        else:
            return RPCResult(HistoryPage(False, token, [], "", "unknown page token"))
        chunk = HISTORY.get(context, key) or HistoryChunk()
        older = chunk_token(index - 1) if index > 0 else ""
        return RPCResult(HistoryPage(True, token, list(chunk.messages), older))


def conversation_flow_id(employee_id: str) -> str:
    return f"travel-{employee_id}"
