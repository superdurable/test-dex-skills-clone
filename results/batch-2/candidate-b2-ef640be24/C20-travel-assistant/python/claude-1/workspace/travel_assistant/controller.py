"""Minimal controller: starts the conversation, triggers every user action, reads its state.

It talks to Dex only through the Client. Nothing here decides a business outcome.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta
from uuid import uuid4

from dex import (
    AsyncClient,
    FlowAlreadyStartedError,
    IdReusePolicy,
    RPCInvokeOptions,
    StartFlowOptions,
    StepExecutionId,
    WaitForStepCompletionOptions,
)

from .flow import (
    CHUNKS,
    CONFIG,
    CURRENT,
    STATE,
    ActionResult,
    ApprovalAnswer,
    ConversationConfig,
    ModelInput,
    SendResult,
    Snapshot,
    StopInput,
    TravelConversationFlow,
    TurnEvent,
    UserMessage,
    chunk_token,
    older_token,
)
from .services import Message


def flow_id_for(employee_id: str) -> str:
    return f"travel-{employee_id}"  # one conversation per employee, for years


@dataclass(frozen=True)
class HistoryPage:
    token: str
    messages: list[Message]  # oldest first within the page
    older_page_token: str  # "" at the beginning of the history


class InvalidPageToken(ValueError):
    pass


class TravelController:
    def __init__(self, client: AsyncClient, flow: TravelConversationFlow) -> None:
        self.client = client
        self.flow = flow

    # ---- start ---------------------------------------------------------
    async def start_conversation(self, employee_id: str, config: ConversationConfig | None = None) -> str:
        """Idempotent: starting an employee who already has a conversation returns it."""
        config = config or ConversationConfig(employee_id=employee_id)
        options = StartFlowOptions(
            request_id=f"start-{employee_id}",
            ignore_already_started=True,
            id_reuse_policy=IdReusePolicy.DISALLOW,
        )
        flow_id = flow_id_for(employee_id)
        try:
            await self.client.start_flow(self.flow, flow_id, config, options)
        except FlowAlreadyStartedError:
            pass  # the conversation already exists
        # the conversation is usable once Initialize has committed (bounded; retry-safe)
        await self.client.wait_for_step_completion(
            flow_id, StepExecutionId("Initialize"), WaitForStepCompletionOptions(request_timeout=timedelta(seconds=30))
        )
        return flow_id

    # ---- user actions --------------------------------------------------
    async def send_message(self, employee_id: str, text: str, message_id: str | None = None) -> SendResult:
        """Pass the same `message_id` when retrying one message: Dex then applies it at most once."""
        message_id = message_id or uuid4().hex
        return await self.client.invoke_rpc(
            self.flow.send_message,
            flow_id_for(employee_id),
            UserMessage(message_id, text),
            options=RPCInvokeOptions(request_id=f"send-{message_id}"),
        )

    async def stop(self, employee_id: str, turn_id: str) -> ActionResult:
        return await self.client.invoke_rpc(self.flow.stop_answer, flow_id_for(employee_id), StopInput(turn_id))

    async def approve(self, employee_id: str, call_id: str) -> ActionResult:
        return await self._decide(employee_id, call_id, True)

    async def reject(self, employee_id: str, call_id: str) -> ActionResult:
        return await self._decide(employee_id, call_id, False)

    async def _decide(self, employee_id: str, call_id: str, approved: bool) -> ActionResult:
        return await self.client.invoke_rpc(
            self.flow.decide_approval, flow_id_for(employee_id), ApprovalAnswer(call_id, approved),
            options=RPCInvokeOptions(request_id=f"decide-{call_id}-{approved}"),
        )

    async def set_model(self, employee_id: str, model: str) -> ActionResult:
        return await self.client.invoke_rpc(self.flow.set_model, flow_id_for(employee_id), ModelInput(model))

    # ---- reads ---------------------------------------------------------
    async def snapshot(self, employee_id: str) -> Snapshot:
        """What a reloaded screen shows: newest messages, waiting approval, queue, model, turn."""
        return await self.client.invoke_rpc(self.flow.get_conversation_snapshot, flow_id_for(employee_id))

    async def history_page(self, employee_id: str, token: str = CURRENT) -> HistoryPage:
        """One page of saved history, newest page first: start with `current`, then `older_page_token`."""
        flow_id = flow_id_for(employee_id)
        if token == CURRENT:
            values = await self.client.get_attributes(flow_id, CONFIG, STATE, CHUNKS.instance(CURRENT))
        else:
            if len(token) != 12 or not token.isdigit():
                raise InvalidPageToken(token)
            values = await self.client.get_attributes(flow_id, CONFIG, STATE, CHUNKS.instance(token))
        config, state = values.get(CONFIG), values.get(STATE)
        if token == CURRENT:
            first_seq = state.archived_through
        else:
            first_seq = int(token)
            if first_seq % config.chunk_size or first_seq >= state.archived_through or token != chunk_token(first_seq):
                raise InvalidPageToken(token)
        chunk = values.get(CHUNKS.instance(token))
        return HistoryPage(token, list(chunk.messages) if chunk else [], older_token(first_seq, config.chunk_size))

    async def read_answer_text(self, employee_id: str, resume_token: str = "", timeout_seconds: float = 30):
        """Live tail of the answer being written. Best effort: recover from `snapshot` after a reload."""
        from .flow import ANSWER_TEXT

        return await self.client.read_stream(
            flow_id_for(employee_id), ANSWER_TEXT, resume_token, timedelta(seconds=timeout_seconds)
        )

    async def read_turn_events(self, employee_id: str, resume_token: str = "", timeout_seconds: float = 30):
        from .flow import TURN_EVENTS

        return await self.client.read_stream(
            flow_id_for(employee_id), TURN_EVENTS, resume_token, timedelta(seconds=timeout_seconds)
        )


__all__ = ["TravelController", "HistoryPage", "InvalidPageToken", "TurnEvent", "flow_id_for"]
