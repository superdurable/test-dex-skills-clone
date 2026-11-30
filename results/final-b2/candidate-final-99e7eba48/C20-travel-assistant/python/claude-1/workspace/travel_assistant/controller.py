"""Minimal controller: starts the process, triggers every user action, reads state.

This is the trusted boundary. The caller passes the authenticated employee id;
a real HTTP layer would derive it from the session, never from the browser.
"""

from datetime import timedelta
from uuid import uuid4

from dex import LongPollTimeoutError, StartFlowOptions

from .app import TravelApplication
from .flow import (
    ANSWER_STREAM,
    CONVERSATION,
    conversation_flow_id,
    history_page_options,
)
from .models import (
    AnswerEvent,
    ApprovalReceipt,
    ApprovalRequest,
    ConversationSnapshot,
    ConversationState,
    HistoryPage,
    ModelModeReceipt,
    SendMessageRequest,
    SendReceipt,
    StopReceipt,
)


class TravelController:
    def __init__(self, app: TravelApplication) -> None:
        self.app = app

    def _flow_id(self, employee_id: str) -> str:
        return conversation_flow_id(employee_id)

    async def start_conversation(self, employee_id: str) -> str:
        """Start the employee's one conversation. Safe to call again: it is a no-op once started."""
        flow_id = self._flow_id(employee_id)
        options = StartFlowOptions(
            request_id=f"start-{flow_id}",  # stable identity for this logical start
            ignore_already_started=True,
        ).with_attribute(CONVERSATION, ConversationState(employee_id=employee_id))
        await self.app.client.start_flow(self.app.flow, flow_id, None, options)
        return flow_id

    async def send_message(self, employee_id: str, text: str, message_id: str | None = None) -> SendReceipt:
        # The message id doubles as the RPC request id, so a retry is applied at most once.
        message_id = message_id or uuid4().hex
        return await self.app.client.invoke_rpc(
            self.app.flow.send_message, self._flow_id(employee_id),
            SendMessageRequest(message_id, text),
            options=_request_id(message_id),
        )

    async def stop(self, employee_id: str) -> StopReceipt:
        return await self.app.client.invoke_rpc(self.app.flow.stop_answer, self._flow_id(employee_id))

    async def decide_approval(self, employee_id: str, call_id: str, digest: str, approved: bool) -> ApprovalReceipt:
        return await self.app.client.invoke_rpc(
            self.app.flow.decide_approval, self._flow_id(employee_id),
            ApprovalRequest(call_id, digest, approved),
            options=_request_id(f"approval-{call_id}-{approved}"),
        )

    async def set_model_mode(self, employee_id: str, mode: str) -> ModelModeReceipt:
        return await self.app.client.invoke_rpc(self.app.flow.set_model_mode, self._flow_id(employee_id), mode)

    async def snapshot(self, employee_id: str) -> ConversationSnapshot:
        """Status, waiting approval, queued messages: what a reloaded screen needs besides history."""
        return await self.app.client.invoke_rpc(self.app.flow.get_conversation_snapshot, self._flow_id(employee_id))

    async def history_page(self, employee_id: str, token: str = "current") -> HistoryPage:
        """One page, newest first by page. Follow page.older_token for earlier pages."""
        return await self.app.client.invoke_rpc(
            self.app.flow.get_history_page, self._flow_id(employee_id), token,
            options=history_page_options(token),
        )

    async def read_answer_events(self, employee_id: str, resume_token: str = "",
                                 wait: timedelta = timedelta(seconds=2)) -> tuple[list[AnswerEvent], str]:
        """Best-effort live events. Returns the events read and the token to resume from."""
        events: list[AnswerEvent] = []
        flow_id = self._flow_id(employee_id)
        while True:
            try:
                message = await self.app.client.read_stream(flow_id, ANSWER_STREAM, resume_token, wait)
            except LongPollTimeoutError:
                return events, resume_token
            events.append(message.value)
            resume_token = message.resume_token


def _request_id(value: str):  # noqa: ANN202
    from dex import RPCInvokeOptions

    return RPCInvokeOptions(request_id=value)
