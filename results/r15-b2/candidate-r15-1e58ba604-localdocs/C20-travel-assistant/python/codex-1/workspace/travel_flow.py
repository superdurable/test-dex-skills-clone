import asyncio
from dataclasses import replace
from datetime import timedelta

from dex import (
    AsyncContext, Attribute, Channel, Context, Flow, PersistenceSchema,
    RetryPolicy, RPCResult, Step, StepDecision, StepDurability, StepList,
    StepMovement, StepOptions, Stream, Timer, Wait, dead_end, go_to, rpc,
)

from transcript import Transcript
from travel_services import CARD_ENDPOINTS, TravelServices
from travel_types import (
    Approval, Conversation, Entry, LiveText, Message, ModelResult, Snapshot,
    ToolResult, ToolWork, Turn,
)

CONVERSATION = Attribute("conversation", Conversation)
MODEL_CHOICE = Attribute("model-choice", str)
EMPLOYEE = Attribute("employee", str)
QUEUE = Channel("employee-messages", Message)
WAKE = Channel("queue-ready", type(None))
LIVE = Stream("answer-text", LiveText, stream_capacity_bytes=8 * 1024 * 1024)
STATE_LOCK = (CONVERSATION.lock(),)
STATE_UPDATE = StepOptions(execute_lock_attributes=STATE_LOCK)
MAX_MESSAGE = 4000
MAX_TOOLS = 4


def conversation(context: Context) -> Conversation:
    return CONVERSATION.get(context) or Conversation()


def active_turn(context: Context, turn_id: str, *phases: str) -> Turn | None:
    turn = conversation(context).active
    if turn and turn.id == turn_id and (not phases or turn.phase in phases):
        return turn
    return None


def update_turn(context: Context, turn: Turn) -> None:
    CONVERSATION.set(context, replace(conversation(context), active=turn))


def service_retry(seconds: int, attempts: int) -> RetryPolicy:
    return RetryPolicy(
        initial_interval=timedelta(seconds=1),
        maximum_interval=timedelta(seconds=8),
        maximum_attempts=attempts,
        total_duration=timedelta(seconds=(seconds + 8) * attempts),
    )


# dex:group group-id:queue group-label:"Message queue"
# dex:explanation text:"Wait for the oldest queued employee message and take the next model choice."
class BeginAnswer(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_lock_attributes=(CONVERSATION.lock(), MODEL_CHOICE.lock()),
            execute_load_channels=(QUEUE,),
        )

    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(WAKE.for_one())

    def execute(self, context: Context, input: None) -> StepDecision:
        queued = QUEUE.pending_messages(context)
        message = queued[0]
        QUEUE.delete(context, message.message_id)
        turn = Turn(message.value.id, MODEL_CHOICE.get(context) or "fast",
                    [Entry("user", message.value.text)])
        update_turn(context, turn)
        return go_to(GenerateAnswer, turn.id)


# dex:group group-id:answer group-label:"Generate answer"
# dex:explanation text:"Ask the selected model for text or one travel tool call and stream provisional text."
class GenerateAnswer(Step[str]):
    def __init__(self, services: TravelServices):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=90),
            heartbeat_timeout=timedelta(seconds=90),
            execute_retry=service_retry(90, 3),
            execute_durability=StepDurability.SYNC,
        ).on_execute_failure_proceed_to(ModelUnavailable)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        turn = active_turn(context, input, "generating")
        if turn is None:
            return dead_end()
        state = conversation(context)
        execution = str(context.step_execution_id)

        def publish(text: str) -> None:
            LIVE.write(context, LiveText(turn.id, execution, len(turn.entries), context.attempt, text))

        publish("")
        identity = f"{context.run_id}:{execution}"
        text, call = await self.services.generate(
            turn.model, state.summary, state.recent, turn.entries, identity, publish,
        )
        return go_to(RecordAnswer, ModelResult(turn.id, text, call))


# dex:group group-id:answer group-label:"Generate answer"
# dex:explanation text:"Settle the answer with a visible error after model retries are exhausted."
class ModelUnavailable(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        return go_to(RecordAnswer, ModelResult(input, "The travel model is temporarily unavailable."))


# dex:group group-id:answer group-label:"Generate answer"
# dex:explanation text:"Save model text and expose the exact request for any card operation."
class RecordAnswer(Step[ModelResult]):
    def get_step_options(self) -> StepOptions:
        return STATE_UPDATE

    def execute(self, context: Context, input: ModelResult) -> StepDecision:
        turn = active_turn(context, input.turn_id, "generating")
        if turn is None:
            return dead_end()
        call = input.call
        if call is None or sum(entry.role == "tool" for entry in turn.entries) >= MAX_TOOLS:
            text = input.text or "The model could not provide a further travel answer."
            entries = [*turn.entries, Entry("assistant", text)]
            update_turn(context, replace(turn, entries=entries, phase="settled"))
            return go_to(SaveTranscript, turn.id)
        entries = [*turn.entries, Entry("assistant", input.text, call)]
        if call.name in CARD_ENDPOINTS:
            update_turn(context, replace(turn, entries=entries, phase="approval", approval=call))
            # The approval RPC starts the next Step. The Flow remains open.
            return dead_end()
        update_turn(context, replace(turn, entries=entries, phase="reading"))
        return go_to(ReadTravelTool, ToolWork(turn.id, call))


# dex:group group-id:tools group-label:"Travel tools"
# dex:explanation text:"Search flights or read the company travel policy."
class ReadTravelTool(Step[ToolWork]):
    def __init__(self, services: TravelServices):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30),
            heartbeat_timeout=timedelta(seconds=30),
            execute_retry=service_retry(30, 3),
            execute_durability=StepDurability.SYNC,
        ).on_execute_failure_proceed_to(ReadToolUnavailable)

    async def execute(self, context: AsyncContext, input: ToolWork) -> StepDecision:
        content = await self.services.read(input.call)
        return go_to(RecordTool, ToolResult(input, content))


# dex:group group-id:tools group-label:"Travel tools"
# dex:explanation text:"Report a read-only tool failure to the model."
class ReadToolUnavailable(Step[ToolWork]):
    def execute(self, context: Context, input: ToolWork) -> StepDecision:
        return go_to(RecordTool, ToolResult(input, '{"error":"The travel service is unavailable."}'))


# dex:group group-id:tools group-label:"Travel tools"
# dex:explanation text:"Run the approved card operation with its original arguments and idempotency reference."
class ApplyCardOperation(Step[ToolWork]):
    def __init__(self, services: TravelServices):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=30),
            heartbeat_timeout=timedelta(seconds=30),
            execute_retry=service_retry(30, 5),
            execute_durability=StepDurability.SYNC,
        ).on_execute_failure_proceed_to(RetryCardOperation)

    async def execute(self, context: AsyncContext, input: ToolWork) -> StepDecision:
        content = await self.services.change_booking(EMPLOYEE.get(context), input.call)
        return go_to(RecordTool, ToolResult(input, content))


# dex:group group-id:tools group-label:"Travel tools"
# dex:explanation text:"Wait before resolving an uncertain provider outcome with the same reference."
class RetryCardOperation(Step[ToolWork]):
    def wait_for(self, context: Context, input: ToolWork) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=30)))

    def execute(self, context: Context, input: ToolWork) -> StepDecision:
        return go_to(ApplyCardOperation, input)


# dex:group group-id:tools group-label:"Travel tools"
# dex:explanation text:"Save the provider outcome, even after Stop, and continue only if the answer is active."
class RecordTool(Step[ToolResult]):
    def get_step_options(self) -> StepOptions:
        return STATE_UPDATE

    def execute(self, context: Context, input: ToolResult) -> StepDecision:
        turn = active_turn(context, input.work.turn_id, "reading", "effect", "stopping")
        if turn is None:
            return dead_end()
        entries = [*turn.entries, Entry("tool", input.content, input.work.call)]
        if turn.stopped:
            update_turn(context, replace(turn, entries=entries, phase="settled"))
            return go_to(SaveTranscript, turn.id)
        update_turn(context, replace(turn, entries=entries, phase="generating"))
        return go_to(GenerateAnswer, turn.id)


# dex:group group-id:history group-label:"Save history"
# dex:explanation text:"Save the immutable transcript and keep the model context bounded with a rolling summary."
class SaveTranscript(Step[str]):
    def __init__(self, transcript: Transcript, services: TravelServices):
        self.transcript = transcript
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=40),
            heartbeat_timeout=timedelta(seconds=40),
            execute_retry=service_retry(40, 5),
            execute_durability=StepDurability.SYNC,
        ).on_execute_failure_proceed_to(RetrySaveTranscript)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        turn = active_turn(context, input, "settled")
        if turn is None:
            return dead_end()
        state = conversation(context)
        await asyncio.to_thread(
            self.transcript.append, context.run_id, turn.id, state.saved_count, turn.entries,
        )
        recent = [*state.recent, turn.entries]
        summary = state.summary
        if len(recent) > 12:
            summary = await self.services.summarize(turn.model, summary, recent[:6])
            recent = recent[6:]
        CONVERSATION.set(
            context,
            Conversation(saved_count=state.saved_count + len(turn.entries), summary=summary, recent=recent),
        )
        return go_to(BeginAnswer, None)


# dex:group group-id:history group-label:"Save history"
# dex:explanation text:"Retry transcript storage while preserving the settled answer in Dex."
class RetrySaveTranscript(Step[str]):
    def wait_for(self, context: Context, input: str) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=30)))

    def execute(self, context: Context, input: str) -> StepDecision:
        return go_to(SaveTranscript, input)


class TravelConversation(Flow[None]):
    def __init__(self, services: TravelServices, transcript: Transcript):
        self.begin_answer = BeginAnswer()
        self.generate_answer = GenerateAnswer(services)
        self.model_unavailable = ModelUnavailable()
        self.record_answer = RecordAnswer()
        self.read_travel_tool = ReadTravelTool(services)
        self.read_tool_unavailable = ReadToolUnavailable()
        self.apply_card_operation = ApplyCardOperation(services)
        self.retry_card_operation = RetryCardOperation()
        self.record_tool = RecordTool()
        self.save_transcript = SaveTranscript(transcript, services)
        self.retry_save_transcript = RetrySaveTranscript()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.begin_answer).other_steps(
            self.generate_answer, self.model_unavailable, self.record_answer,
            self.read_travel_tool, self.read_tool_unavailable, self.apply_card_operation,
            self.retry_card_operation, self.record_tool, self.save_transcript,
            self.retry_save_transcript,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(CONVERSATION, MODEL_CHOICE, EMPLOYEE, QUEUE, WAKE, LIVE)

    @rpc(is_transactional=True)
    def send_message(self, context: Context, input: Message) -> RPCResult[str]:
        if not input.id or not input.text.strip() or len(input.text) > MAX_MESSAGE:
            raise ValueError(f"Message must contain between 1 and {MAX_MESSAGE} characters")
        QUEUE.publish(context, input)
        WAKE.publish(context, None)
        return RPCResult(input.id)

    @rpc(lock_attributes=(MODEL_CHOICE.lock(),))
    def set_model(self, context: Context, input: str) -> RPCResult[str]:
        if input not in ("fast", "careful"):
            raise ValueError("Unknown model")
        MODEL_CHOICE.set(context, input)
        return RPCResult(input)

    @rpc(lock_attributes=STATE_LOCK)
    def decide_approval(self, context: Context, input: Approval) -> RPCResult[bool]:
        turn = conversation(context).active
        if not turn or turn.phase != "approval" or not turn.approval:
            return RPCResult(False)
        if turn.approval.id != input.request_id:
            return RPCResult(False)
        call = turn.approval
        if input.approved:
            update_turn(context, replace(turn, phase="effect", approval=None))
            return RPCResult(True, (StepMovement.of(ApplyCardOperation, ToolWork(turn.id, call)),))
        entries = [*turn.entries, Entry("tool", '{"status":"declined by employee"}', call)]
        update_turn(context, replace(turn, phase="generating", approval=None, entries=entries))
        return RPCResult(True, (StepMovement.of(GenerateAnswer, turn.id),))

    @rpc(lock_attributes=STATE_LOCK)
    def stop_answer(self, context: Context, input: str) -> RPCResult[bool]:
        turn = active_turn(context, input, "generating", "reading", "approval", "effect")
        if turn is None:
            return RPCResult(False)
        entries = turn.entries
        if turn.phase in ("approval", "reading"):
            pending = entries[-1].call
            entries = [*entries, Entry("tool", '{"status":"stopped"}', pending)]
        entries = [*entries, Entry("event", "Answer stopped by employee.")]
        stopped = replace(turn, stopped=True, approval=None, entries=entries)
        if turn.phase == "effect":
            update_turn(context, replace(stopped, phase="stopping"))
            return RPCResult(True)
        update_turn(context, replace(stopped, phase="settled"))
        return RPCResult(True, (StepMovement.of(SaveTranscript, turn.id),)).with_canceling_steps(
            GenerateAnswer, ReadTravelTool,
        )

    @rpc(load_channels=(QUEUE,))
    def get_snapshot(self, context: Context) -> RPCResult[Snapshot]:
        state = conversation(context)
        return RPCResult(Snapshot(
            context.run_id, MODEL_CHOICE.get(context) or "fast", state.active,
            state.saved_count, [message.value for message in QUEUE.pending_messages(context)],
        ))
