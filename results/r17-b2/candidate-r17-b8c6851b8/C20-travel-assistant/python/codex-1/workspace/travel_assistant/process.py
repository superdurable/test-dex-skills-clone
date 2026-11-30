import asyncio
from dataclasses import dataclass, replace
from datetime import timedelta

import httpx
from dex import (
    AsyncContext, Attribute, Context, Flow, PersistenceSchema, RPCResult, RetryPolicy,
    Step, StepDecision, StepList, StepMovement, StepOptions, Stream, Timer, Wait,
    dead_end, go_to, rpc,
)

from .data import (
    HISTORY_LIMIT, MODELS, RECENT_TARGET, Action, Approval, Archive, Conversation,
    Live, Message, Page, PageRequest, Record, Snapshot, Turn,
)
from .services import CARD_PATHS, ModelOutput, Services, ToolOutput, model_messages


STATE = Attribute("conversation", Conversation, writes_require_lock=True)
EMPLOYEE = Attribute("employee", str)
LIVE = Stream("answer-deltas", Live, 512 * 1024)
PROVIDER_ERRORS = (httpx.HTTPError, ValueError, KeyError, TypeError, IndexError, AttributeError)
MAX_QUEUE = 128
MAX_MESSAGE = 8_000


def state(context: Context) -> Conversation:
    return STATE.get(context) or Conversation()


def active(s: Conversation, turn_id: str, *phases: str) -> bool:
    return s.turn is not None and s.turn.id == turn_id and s.phase in phases


def finish(s: Conversation) -> None:
    s.turn = None
    s.phase = "between"


@dataclass(frozen=True)
class Generated:
    turn_id: str
    output: ModelOutput


@dataclass(frozen=True)
class ToolResult:
    turn_id: str
    output: ToolOutput


@dataclass(frozen=True)
class Compacted:
    through: int
    summary: str


# dex:group group-id:conversation group-label:"Conversation"
# dex:explanation text:"Take the oldest queued message and capture its model, or compact the transcript."
class AdvanceConversation(Step[None]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: None) -> StepDecision:
        s = state(context)
        if s.phase not in ("idle", "between"):
            return dead_end()
        if len(s.recent) > HISTORY_LIMIT:
            s.phase = "compacting"
            STATE.set(context, s)
            return go_to(CompactHistory, None)
        if s.queued:
            message = s.queued.pop(0)
            turn_id = f"{context.run_id}-{s.next_sequence}"
            s.turn = Turn(turn_id, s.model)
            s.append("user", message.text)
            s.phase = "generating"
            STATE.set(context, s)
            return go_to(GenerateAnswer, turn_id)
        s.phase = "idle"
        STATE.set(context, s)
        return dead_end()


# dex:group group-id:answer group-label:"Answer"
# dex:explanation text:"Stream model output for the active turn."
class GenerateAnswer(Step[str]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=90),
            heartbeat_timeout=timedelta(seconds=90),
            execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(minutes=12)),
        ).on_execute_failure_proceed_to(RecoverGeneration)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        s = state(context)
        if not active(s, input, "generating", "replying"):
            return dead_end()
        assert s.turn is not None
        generation = f"{context.step_execution_id}:{context.attempt}"
        offset = 0
        LIVE.write(context, Live(input, generation, "reset"))

        def publish(chunk: str) -> None:
            nonlocal offset
            LIVE.write(context, Live(input, generation, "delta", chunk, offset))
            offset += len(chunk)

        allow_tools = s.phase == "generating"
        messages = model_messages(s.summary, s.recent, None if allow_tools else s.turn.tool)
        output = await self.services.answer(
            s.turn.model, messages, f"travel-{input}", allow_tools, publish,
        )
        return go_to(CommitAnswer, Generated(input, output))


# dex:group group-id:answer group-label:"Answer"
# dex:explanation text:"Record a model failure so the inbox can continue."
class RecoverGeneration(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        return go_to(CommitAnswer, Generated(input, ModelOutput(
            "The travel assistant could not complete this answer. Please try again.",
        )))


# dex:group group-id:answer group-label:"Answer"
# dex:explanation text:"Save the answer or expose the exact proposed tool request."
class CommitAnswer(Step[Generated]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: Generated) -> StepDecision:
        s = state(context)
        if not active(s, input.turn_id, "generating", "replying"):
            return dead_end()
        tool = input.output.tool
        if tool is None or s.phase == "replying":
            s.append("assistant", input.output.text, status="complete")
            finish(s)
            STATE.set(context, s)
            return go_to(AdvanceConversation, None)
        assert s.turn is not None
        s.turn = replace(s.turn, tool=tool)
        s.append("assistant", input.output.text, tool=tool, status="proposed")
        if tool.name in CARD_PATHS:
            s.phase = "approval"
            STATE.set(context, s)
            return dead_end()
        s.phase = "lookup"
        STATE.set(context, s)
        return go_to(ReadTravelInformation, input.turn_id)


# dex:group group-id:tools group-label:"Travel tools"
# dex:explanation text:"Search flights or read the company travel policy."
class ReadTravelInformation(Step[str]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=90),
            heartbeat_timeout=timedelta(seconds=90),
            execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(minutes=12)),
        ).on_execute_failure_proceed_to(RecoverLookup)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        s = state(context)
        if not active(s, input, "lookup"):
            return dead_end()
        assert s.turn is not None and s.turn.tool is not None
        result = await self.services.lookup(s.turn.tool)
        return go_to(CommitToolResult, ToolResult(input, result))


# dex:group group-id:tools group-label:"Travel tools"
# dex:explanation text:"Record that a search or policy lookup was unavailable."
class RecoverLookup(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        return go_to(CommitToolResult, ToolResult(input, ToolOutput(
            "The travel information service was unavailable.", "failed",
        )))


# dex:group group-id:tools group-label:"Travel tools"
# dex:explanation text:"Carry out the approved booking or cancellation using its durable reference."
class ApplyCardOperation(Step[str]):
    def __init__(self, services: Services):
        self.services = services

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=90),
            heartbeat_timeout=timedelta(seconds=90),
            execute_retry=RetryPolicy(maximum_attempts=8, total_duration=timedelta(minutes=12)),
        ).on_execute_failure_proceed_to(RecoverCardOperation)

    async def execute(self, context: AsyncContext, input: str) -> StepDecision:
        s = state(context)
        if not active(s, input, "card", "settling"):
            return dead_end()
        assert s.turn is not None and s.turn.tool is not None
        result = await self.services.mutate(s.turn.tool, EMPLOYEE.get(context))
        return go_to(CommitToolResult, ToolResult(input, result))


# dex:group group-id:tools group-label:"Travel tools"
# dex:explanation text:"Record an unknown outcome when the card service cannot confirm the result."
class RecoverCardOperation(Step[str]):
    def execute(self, context: Context, input: str) -> StepDecision:
        return go_to(CommitToolResult, ToolResult(input, ToolOutput(
            "The provider did not confirm the outcome. Use this request reference to reconcile it before making another request.",
            "unknown",
        )))


# dex:group group-id:tools group-label:"Travel tools"
# dex:explanation text:"Save the tool outcome and continue only if the answer is still active."
class CommitToolResult(Step[ToolResult]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: ToolResult) -> StepDecision:
        s = state(context)
        if not active(s, input.turn_id, "lookup", "card", "settling"):
            return dead_end()
        assert s.turn is not None and s.turn.tool is not None
        s.append("tool", input.output.text, tool=s.turn.tool, status=input.output.status)
        if s.phase == "settling":
            finish(s)
            STATE.set(context, s)
            return go_to(AdvanceConversation, None)
        s.phase = "replying"
        STATE.set(context, s)
        return go_to(GenerateAnswer, input.turn_id)


# dex:group group-id:history group-label:"History"
# dex:explanation text:"Archive old records and summarize them before trimming recent model context."
class CompactHistory(Step[None]):
    def __init__(self, services: Services, archive: Archive):
        self.services = services
        self.archive = archive

    def get_step_options(self) -> StepOptions:
        return StepOptions(
            execute_method_timeout=timedelta(seconds=90),
            heartbeat_timeout=timedelta(seconds=90),
            execute_retry=RetryPolicy(maximum_attempts=3, total_duration=timedelta(minutes=12)),
        ).on_execute_failure_proceed_to(RetryCompaction)

    async def execute(self, context: AsyncContext, input: None) -> StepDecision:
        s = state(context)
        cut = next(
            i for i in range(len(s.recent) - RECENT_TARGET, len(s.recent))
            if s.recent[i].role == "user"
        )
        prefix = s.recent[:cut]
        await asyncio.to_thread(self.archive.write, context.run_id, prefix)
        try:
            summary = await self.services.summarize(s.model, s.summary, prefix)
        except PROVIDER_ERRORS:
            summary = ""
        if not summary:
            excerpt = "\n".join(f"{r.role}: {r.text[:240]}" for r in prefix)
            summary = (s.summary + "\n" + excerpt)[-6000:].strip()
        return go_to(CommitCompaction, Compacted(prefix[-1].sequence, summary))


# dex:group group-id:history group-label:"History"
# dex:explanation text:"Wait before retrying an unavailable transcript archive."
class RetryCompaction(Step[None]):
    def wait_for(self, context: Context, input: None) -> Wait:
        return Wait.until(Timer.by_duration(timedelta(seconds=30)))

    def execute(self, context: Context, input: None) -> StepDecision:
        return go_to(CompactHistory, None)


# dex:group group-id:history group-label:"History"
# dex:explanation text:"Advance the archive watermark and keep the latest complete turns in Dex."
class CommitCompaction(Step[Compacted]):
    def get_step_options(self) -> StepOptions:
        return StepOptions(execute_lock_attributes=(STATE.lock(),))

    def execute(self, context: Context, input: Compacted) -> StepDecision:
        s = state(context)
        s.recent = [r for r in s.recent if r.sequence > input.through]
        s.archived_through = input.through
        s.summary = input.summary
        s.phase = "between"
        STATE.set(context, s)
        return go_to(AdvanceConversation, None)


class TravelConversation(Flow[None]):
    def __init__(self, services: Services, archive: Archive):
        self.archive = archive
        self.advance = AdvanceConversation()
        self.generate = GenerateAnswer(services)
        self.recover_generation = RecoverGeneration()
        self.commit_answer = CommitAnswer()
        self.lookup = ReadTravelInformation(services)
        self.recover_lookup = RecoverLookup()
        self.apply_card_operation = ApplyCardOperation(services)
        self.recover_card_operation = RecoverCardOperation()
        self.commit_tool_result = CommitToolResult()
        self.compact = CompactHistory(services, archive)
        self.retry_compaction = RetryCompaction()
        self.commit_compaction = CommitCompaction()

    def get_steps(self) -> StepList[None]:
        return StepList.start_step(self.advance).other_steps(
            self.generate, self.recover_generation, self.commit_answer, self.lookup,
            self.recover_lookup, self.apply_card_operation, self.recover_card_operation,
            self.commit_tool_result, self.compact, self.retry_compaction, self.commit_compaction,
        )

    def get_persistence_schema(self) -> PersistenceSchema:
        return PersistenceSchema.of(STATE, EMPLOYEE, LIVE)

    @rpc(lock_attributes=(STATE.lock(),))
    def send(self, context: Context, input: Message) -> RPCResult[Action]:
        if not input.text.strip() or len(input.text) > MAX_MESSAGE:
            return RPCResult(Action(False, f"Message must contain 1 to {MAX_MESSAGE} characters."))
        s = state(context)
        if len(s.queued) >= MAX_QUEUE:
            return RPCResult(Action(False, "The inbox is full."))
        s.queued.append(input)
        if s.phase == "idle":
            s.phase = "between"
            STATE.set(context, s)
            return RPCResult(Action(True), next_steps=(StepMovement.of(AdvanceConversation, None),))
        STATE.set(context, s)
        return RPCResult(Action(True))

    @rpc(lock_attributes=(STATE.lock(),))
    def set_model(self, context: Context, input: str) -> RPCResult[Action]:
        if input not in MODELS:
            return RPCResult(Action(False, "Choose fast or careful."))
        s = state(context)
        s.model = input
        STATE.set(context, s)
        return RPCResult(Action(True))

    @rpc(lock_attributes=(STATE.lock(),))
    def decide_approval(self, context: Context, input: Approval) -> RPCResult[Action]:
        s = state(context)
        turn = s.turn
        if s.phase != "approval" or turn is None or turn.tool is None or turn.tool.request_id != input.request_id:
            return RPCResult(Action(False, "This request is no longer waiting for approval."))
        if input.approved is True:
            s.append("approval", "Employee approved this exact request.", tool=turn.tool, status="approved")
            s.phase = "card"
            STATE.set(context, s)
            return RPCResult(Action(True), next_steps=(StepMovement.of(ApplyCardOperation, turn.id),))
        s.append("tool", "Employee declined this request.", tool=turn.tool, status="declined")
        s.phase = "replying"
        STATE.set(context, s)
        return RPCResult(Action(True), next_steps=(StepMovement.of(GenerateAnswer, turn.id),))

    @rpc(lock_attributes=(STATE.lock(),))
    def stop(self, context: Context, input: str) -> RPCResult[Action]:
        s = state(context)
        if not active(s, input, "generating", "approval", "lookup", "card", "replying"):
            return RPCResult(Action(False, "This answer is no longer active."))
        assert s.turn is not None
        pending = s.turn.tool if s.phase == "approval" else None
        s.append("assistant", "Answer stopped.", tool=pending, status="stopped")
        if s.phase == "card":
            s.phase = "settling"
            STATE.set(context, s)
            return RPCResult(Action(True))
        finish(s)
        STATE.set(context, s)
        return RPCResult(Action(True), next_steps=(StepMovement.of(AdvanceConversation, None),)
                         ).with_canceling_steps(GenerateAnswer, ReadTravelInformation)

    @rpc
    def get_state(self, context: Context) -> RPCResult[Snapshot]:
        s = state(context)
        approval = s.turn.tool if s.turn is not None and s.phase == "approval" else None
        return RPCResult(Snapshot(
            s.model, s.phase, s.turn, approval, s.queued, s.next_sequence - 1,
        ))

    @rpc
    async def get_history(self, context: Context, input: PageRequest) -> RPCResult[Page]:
        s = state(context)
        before = min(input.before or s.next_sequence, s.next_sequence)
        if before < 1 or not 1 <= input.limit <= 100:
            raise ValueError("Invalid history cursor or page size.")
        rows: list[Record] = [r for r in reversed(s.recent) if r.sequence < before][:input.limit]
        remaining = input.limit - len(rows)
        if remaining and s.archived_through:
            archive_before = min(before, s.archived_through + 1)
            if archive_before > 1:
                rows.extend(await asyncio.to_thread(
                    self.archive.read, context.run_id, archive_before, remaining,
                ))
        next_before = rows[-1].sequence if rows and rows[-1].sequence > 1 else None
        return RPCResult(Page(rows, next_before, s.next_sequence - 1))
