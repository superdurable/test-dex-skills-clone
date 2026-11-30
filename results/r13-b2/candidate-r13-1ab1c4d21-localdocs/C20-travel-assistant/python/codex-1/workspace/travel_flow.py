"""The durable travel conversation and its user actions."""
import asyncio
import json
from dataclasses import dataclass, replace
from datetime import timedelta
from uuid import NAMESPACE_URL, uuid5

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema,
    RPCResult, RetryPolicy, Step, StepDecision, StepDurability, StepList,
    StepMovement, StepOptions, Stream, Timer, Wait, dead_end, go_to, rpc,
)

from history import History
from records import (
    ActionReply, Decision, Entry, Generation, Memory, Message, Snapshot,
    TextDelta, ToolRequest, ToolResult, Turn,
)
from services import CONTEXT_ENTRY_CHARS, MUTATION_PATHS, SUMMARY_CHARS, TravelServices, validate_call

@dataclass(frozen=True)
class Employee:
    employee: str


EMPLOYEE = Attribute("employee", str)
MODEL = Attribute("next-model", str)
ACTIVE = Attribute("active-turn", Turn)
QUEUE = Attribute("queued-messages", list[Message])
ARCHIVED = Attribute("archived-turns", int)
MEMORY = Attribute("model-context", Memory)

MESSAGES = Channel("message-ready", str)
LIVE = Stream("answer-text", TextDelta, 512 * 1024)

MODELS = {"fast", "careful"}
MAX_MESSAGE_CHARS = 4_000
MAX_QUEUED = 1_000
MAX_TOOLS_PER_TURN = 6
RECENT_TURNS = 8
COMPACT_AT = 12

IO_RETRY = RetryPolicy(
    maximum_attempts=3,
    initial_interval=timedelta(seconds=1),
    maximum_interval=timedelta(seconds=5),
    total_duration=timedelta(minutes=5),
)


def current(context: Context, turn_id: str, phase: str) -> Turn | None:
    turn = ACTIVE.get(context)
    if turn and turn.turn_id == turn_id and turn.phase == phase:
        return turn
    return None


def complete(context: Context, turn: Turn) -> None:
    ACTIVE.set(context, replace(turn, phase="archiving", request=None))


def with_tool_result(turn: Turn, content: str, status: str) -> Turn:
    assert turn.request is not None
    return replace(turn, request=None, entries=[
        *turn.entries, Entry("tool", content, turn.request, status),
    ])


def stopped_entry(turn: Turn) -> Turn:
    return replace(turn, entries=[*turn.entries, Entry("assistant", "Answer stopped.", status="stopped")])


# dex:group group-id:queue group-label:"Inbox"
# dex:explanation text:"Open the employee's durable conversation."
class OpenConversation(Step[Employee]):
    def execute(self, context: Context, input: Employee) -> StepDecision:
        EMPLOYEE.set(context, input.employee)
        return go_to(WaitForMessage, None)


# dex:group group-id:queue group-label:"Inbox"
# dex:explanation text:"Take the earliest queued message and pin its answer model."
class WaitForMessage(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(MESSAGES.for_one())

    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ACTIVE.lock(), QUEUE.lock()))

    def execute(self, context: Context, input: None) -> StepDecision:
        ready = MESSAGES.results(context)[0]
        queue = QUEUE.get(context)
        assert queue and ready == queue[0].message_id
        message = queue[0]
        QUEUE.set(context, queue[1:])
        number = (ARCHIVED.get(context) or 0) + 1
        turn_id = f"{context.run_id}:{number}"
        ACTIVE.set(context, Turn(
            turn_id, message.message_id, number,
            MODEL.get(context) or "fast", "answering", [Entry("user", message.text)],
        ))
        return go_to(CallModel, turn_id)


# dex:group group-id:answer group-label:"Answer"
# dex:explanation text:"Generate the next answer segment and stream its text."
class CallModel(Step[str]):
    def __init__(self, services: TravelServices):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=90),
            heartbeat_timeout=timedelta(seconds=90),
            execute_retry=IO_RETRY,
        ).on_execute_failure_proceed_to(RecordAnswerFailure)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        turn = current(context, input, "answering")
        if turn is None:
            return dead_end()
        offset = 0

        def publish(text: str) -> None:
            nonlocal offset
            if context.is_cancellation_requested():
                raise asyncio.CancelledError()
            LIVE.write(context, TextDelta(input, str(context.step_execution_id), context.attempt, offset, text))
            offset += len(text)

        reply = await self.services.answer(turn.model, MEMORY.get(context) or Memory(), turn.entries, publish)
        return go_to(RecordModelReply, Generation(input, reply))


# dex:group group-id:answer group-label:"Answer"
# dex:explanation text:"Save the model's reply and route any validated travel request."
class RecordModelReply(Step[Generation]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ACTIVE.lock(),))

    def execute(self, context: Context, input: Generation) -> StepDecision:
        turn = current(context, input.turn_id, "answering")
        if turn is None:
            return dead_end()
        reply = input.reply
        if not reply.calls:
            text = reply.text or "The model returned an empty answer."
            complete(context, replace(turn, entries=[*turn.entries, Entry("assistant", text)]))
            return go_to(ArchiveTurn, turn.turn_id)

        previous_calls = sum(entry.role == "tool" for entry in turn.entries)
        if len(reply.calls) != 1 or previous_calls >= MAX_TOOLS_PER_TURN:
            complete(context, replace(turn, entries=[
                *turn.entries, Entry("assistant", "The answer reached its travel tool limit.", status="failed"),
            ]))
            return go_to(ArchiveTurn, turn.turn_id)
        call = reply.calls[0]
        try:
            args = validate_call(call)
        except ValueError:
            complete(context, replace(turn, entries=[
                *turn.entries, Entry("assistant", "The model proposed invalid travel details.", status="failed"),
            ]))
            return go_to(ArchiveTurn, turn.turn_id)

        request_id = uuid5(NAMESPACE_URL, f"dex-travel/{context.run_id}/{turn.number}/{previous_calls}").hex
        request = ToolRequest(request_id, f"travel-{request_id}", call.name, args, call.call_id)
        entries = [*turn.entries, Entry("assistant", reply.text, request)]
        if call.name in MUTATION_PATHS:
            ACTIVE.set(context, replace(turn, phase="approval", entries=entries, request=request))
            # The decision RPC resumes the conversation, even after a Worker restart.
            return dead_end()
        ACTIVE.set(context, replace(turn, phase="reading", entries=entries, request=request))
        return go_to(CallReadTool, turn.turn_id)


# dex:group group-id:answer group-label:"Answer"
# dex:explanation text:"Record that a model or read tool could not complete."
class RecordAnswerFailure(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ACTIVE.lock(),))

    def execute(self, context: Context, input: str) -> StepDecision:
        turn = ACTIVE.get(context)
        if not turn or turn.turn_id != input or turn.phase not in {"answering", "reading"}:
            return dead_end()
        if turn.request is not None:
            turn = with_tool_result(turn, '{"error":"Travel lookup unavailable."}', "failed")
        complete(context, replace(turn, entries=[
            *turn.entries, Entry("assistant", "The travel assistant could not finish this answer.", status="failed"),
        ]))
        return go_to(ArchiveTurn, input)


# dex:group group-id:lookup group-label:"Travel lookup"
# dex:explanation text:"Fetch live flight choices or read the company travel policy."
class CallReadTool(Step[str]):
    def __init__(self, services: TravelServices):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=90),
            heartbeat_timeout=timedelta(seconds=90),
            execute_retry=IO_RETRY,
        ).on_execute_failure_proceed_to(RecordAnswerFailure)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        turn = current(context, input, "reading")
        if turn is None:
            return dead_end()
        assert turn.request is not None
        content, status = await self.services.read(turn.request)
        return go_to(RecordToolResult, ToolResult(input, content, status))


# dex:group group-id:card group-label:"Card operation"
# dex:explanation text:"Admit the exact approved request before any provider call can start."
class AdmitCardOperation(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ACTIVE.lock(),))

    def execute(self, context: Context, input: str) -> StepDecision:
        turn = current(context, input, "approved")
        if turn is None:
            return dead_end()
        ACTIVE.set(context, replace(turn, phase="card-operation"))
        return go_to(ApplyCardOperation, input)


# dex:group group-id:card group-label:"Card operation"
# dex:explanation text:"Apply or reconcile the charge or credit with its original reference."
class ApplyCardOperation(Step[str]):
    def __init__(self, services: TravelServices):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_durability=StepDurability.SYNC,
            execute_method_timeout=timedelta(seconds=35),
            heartbeat_timeout=timedelta(seconds=35),
            execute_retry=RetryPolicy(maximum_attempts=3, initial_interval=timedelta(seconds=1)),
        ).on_execute_failure_proceed_to(WaitToReconcile)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        turn = current(context, input, "card-operation")
        if turn is None:
            return dead_end()
        assert turn.request is not None
        content, status = await self.services.mutate(EMPLOYEE.get(context), turn.request)
        return go_to(RecordToolResult, ToolResult(input, content, status))


# dex:group group-id:card group-label:"Card operation"
# dex:explanation text:"Wait before reconciling a card operation with an uncertain outcome."
class WaitToReconcile(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=30)))

    def execute(self, context: Context, input: str) -> StepDecision:
        return go_to(ApplyCardOperation, input)


# dex:group group-id:tool-result group-label:"Tool result"
# dex:explanation text:"Save the provider result and continue only if the employee has not stopped the answer."
class RecordToolResult(Step[ToolResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ACTIVE.lock(),))

    def execute(self, context: Context, input: ToolResult) -> StepDecision:
        turn = ACTIVE.get(context)
        if not turn or turn.turn_id != input.turn_id or turn.phase not in {"reading", "card-operation"}:
            return dead_end()
        turn = with_tool_result(turn, input.content, input.status)
        if turn.stopped:
            complete(context, stopped_entry(turn))
            return go_to(ArchiveTurn, turn.turn_id)
        ACTIVE.set(context, replace(turn, phase="answering"))
        return go_to(CallModel, turn.turn_id)


# dex:group group-id:archive group-label:"History"
# dex:explanation text:"Write the finalized turn to the immutable transcript."
class ArchiveTurn(Step[str]):
    def __init__(self, history: History):
        self.history = history

    def get_step_options(self) -> StepOptions:
        return StepOptions().on_execute_failure_proceed_to(WaitToArchive)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        turn = current(context, input, "archiving")
        if turn is None:
            return dead_end()
        await asyncio.to_thread(self.history.save, context.run_id, turn)
        return go_to(AdvanceHistory, input)


# dex:group group-id:archive group-label:"History"
# dex:explanation text:"Wait until a failed transcript write can be retried."
class WaitToArchive(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=30)))

    def execute(self, context: Context, input: str) -> StepDecision:
        return go_to(ArchiveTurn, input)


# dex:group group-id:archive group-label:"History"
# dex:explanation text:"Advance the history watermark and retain the latest turn for model context."
class AdvanceHistory(Step[str]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(ACTIVE.lock(),))

    def execute(self, context: Context, input: str) -> StepDecision:
        turn = current(context, input, "archiving")
        if turn is None:
            return dead_end()
        memory = MEMORY.get(context) or Memory()
        recent = [replace(entry, content=entry.content[:CONTEXT_ENTRY_CHARS]) for entry in turn.entries]
        MEMORY.set(context, replace(memory, recent=[*memory.recent, recent]))
        ARCHIVED.set(context, turn.number)
        ACTIVE.delete(context)
        if len(memory.recent) + 1 >= COMPACT_AT:
            return go_to(CompactContext, turn.model)
        return go_to(WaitForMessage, None)


# dex:group group-id:memory group-label:"Model memory"
# dex:explanation text:"Fold older turns into the conversation summary while keeping the latest turns available."
class CompactContext(Step[str]):
    def __init__(self, services: TravelServices):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=90),
            heartbeat_timeout=timedelta(seconds=90),
            execute_retry=IO_RETRY,
        ).on_execute_failure_proceed_to(CompactWithExtracts)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        memory = MEMORY.get(context)
        assert memory is not None
        summary = await self.services.summarize(input, memory.summary, memory.recent[:-RECENT_TURNS])
        MEMORY.set(context, Memory(summary, memory.recent[-RECENT_TURNS:]))
        return go_to(WaitForMessage, None)


# dex:group group-id:memory group-label:"Model memory"
# dex:explanation text:"Keep recent context and bounded extracts when the summarizer is unavailable."
class CompactWithExtracts(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        memory = MEMORY.get(context)
        assert memory is not None
        extracts = [
            f"{entry.role}: {entry.content[:160]}"
            for turn in memory.recent[:-RECENT_TURNS] for entry in turn if entry.content
        ]
        summary = "\n".join([memory.summary, *extracts])[-SUMMARY_CHARS:]
        MEMORY.set(context, Memory(summary, memory.recent[-RECENT_TURNS:]))
        return go_to(WaitForMessage, None)


class TravelConversation(Flow[Employee]):
    def __init__(self, services: TravelServices, history: History):
        self.open_conversation = OpenConversation()
        self.wait_for_message = WaitForMessage()
        self.call_model = CallModel(services)
        self.record_model_reply = RecordModelReply()
        self.record_answer_failure = RecordAnswerFailure()
        self.call_read_tool = CallReadTool(services)
        self.admit_card_operation = AdmitCardOperation()
        self.apply_card_operation = ApplyCardOperation(services)
        self.wait_to_reconcile = WaitToReconcile()
        self.record_tool_result = RecordToolResult()
        self.archive_turn = ArchiveTurn(history)
        self.wait_to_archive = WaitToArchive()
        self.advance_history = AdvanceHistory()
        self.compact_context = CompactContext(services)
        self.compact_with_extracts = CompactWithExtracts()

    def get_steps(self) -> StepList[Employee]:
        return StepList.start_step(self.open_conversation).other_steps(
            self.wait_for_message, self.call_model, self.record_model_reply,
            self.record_answer_failure, self.call_read_tool, self.admit_card_operation,
            self.apply_card_operation, self.wait_to_reconcile, self.record_tool_result,
            self.archive_turn, self.wait_to_archive, self.advance_history,
            self.compact_context, self.compact_with_extracts,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(EMPLOYEE, MODEL, ACTIVE, QUEUE, ARCHIVED, MEMORY, MESSAGES, LIVE)

    @rpc(lock_attributes=(QUEUE.lock(),))
    def send_message(self, context: Context, input: Message) -> RPCResult[ActionReply]:
        if not input.message_id or not input.text.strip() or len(input.text) > MAX_MESSAGE_CHARS:
            return RPCResult(ActionReply(False, "Send between 1 and 4000 characters."))
        queue = QUEUE.get(context) or []
        if len(queue) >= MAX_QUEUED:
            return RPCResult(ActionReply(False, "The conversation queue is full."))
        QUEUE.set(context, [*queue, input])
        MESSAGES.publish(context, input.message_id)
        return RPCResult(ActionReply(True, input.message_id))

    @rpc(lock_attributes=(ACTIVE.lock(),))
    def select_model(self, context: Context, input: str) -> RPCResult[ActionReply]:
        if input not in MODELS:
            return RPCResult(ActionReply(False, "Choose fast or careful."))
        MODEL.set(context, input)
        return RPCResult(ActionReply(True, input))

    @rpc(lock_attributes=(ACTIVE.lock(),))
    def decide_approval(self, context: Context, input: Decision) -> RPCResult[ActionReply]:
        turn = ACTIVE.get(context)
        if not turn or turn.phase != "approval" or not turn.request or input.request_id != turn.request.request_id:
            return RPCResult(ActionReply(False, "This exact request is no longer awaiting approval."))
        if type(input.approved) is not bool:
            return RPCResult(ActionReply(False, "An explicit approve or deny decision is required."))
        if input.approved:
            ACTIVE.set(context, replace(turn, phase="approved"))
            return RPCResult(ActionReply(True, "approved"), next_steps=(
                StepMovement.of(AdmitCardOperation, turn.turn_id),
            ))
        turn = with_tool_result(turn, '{"error":"Employee denied the request."}', "denied")
        ACTIVE.set(context, replace(turn, phase="answering"))
        return RPCResult(ActionReply(True, "denied"), next_steps=(StepMovement.of(CallModel, turn.turn_id),))

    @rpc(lock_attributes=(ACTIVE.lock(),))
    def stop_answer(self, context: Context, input: str) -> RPCResult[ActionReply]:
        turn = ACTIVE.get(context)
        if not turn or turn.turn_id != input or turn.phase == "archiving" or turn.stopped:
            return RPCResult(ActionReply(False, "That answer is no longer active."))
        turn = replace(turn, stopped=True)
        if turn.phase == "card-operation":
            ACTIVE.set(context, turn)
            return RPCResult(ActionReply(True, "stopped; card operation is settling"))
        if turn.request is not None:
            turn = with_tool_result(turn, '{"error":"Answer stopped."}', "stopped")
        complete(context, stopped_entry(turn))
        return RPCResult(ActionReply(True, "stopped"), next_steps=(
            StepMovement.of(ArchiveTurn, input),
        )).with_canceling_steps(CallModel, CallReadTool, AdmitCardOperation)

    @rpc
    def get_state(self, context: Context) -> RPCResult[Snapshot]:
        turn = ACTIVE.get(context)
        pending = turn.request if turn and turn.phase == "approval" else None
        return RPCResult(Snapshot(
            EMPLOYEE.get(context), context.run_id, MODEL.get(context) or "fast", turn, pending,
            QUEUE.get(context) or [], ARCHIVED.get(context) or 0,
        ))
