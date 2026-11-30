"""A minimal controller for the employee's chat screen: every user action and every read."""

from __future__ import annotations

import asyncio
import os
from collections.abc import Awaitable, Callable
from typing import TypeVar

from dex import (
    AsyncClient,
    BlobCacheConfig,
    ClientOptions,
    IdReusePolicy,
    Registry,
    RPCInvokeOptions,
    RpcLockConflictError,
    StartFlowOptions,
    open_blob_cache,
)

from travel_assistant.travel_assistant_flow import (
    ANSWER_TEXT,
    CONVERSATION_MESSAGES,
    ConversationSnapshot,
    HistoryPage,
    HistoryPageRequest,
    ToolCallDecision,
    TravelAssistantFlow,
    UserMessage,
    validate_history_page_token,
)
from travel_assistant.travel_services import (
    MODEL_CHOICE_CAREFUL,
    ProvidedTravelLanguageModel,
    ProvidedTravelServices,
)

ResultT = TypeVar("ResultT")


def conversation_flow_id(employee_id: str) -> str:
    return f"travel-assistant-{employee_id}"


class TravelAssistantController:
    def __init__(self, client: AsyncClient, flow: TravelAssistantFlow) -> None:
        self.client = client
        self.flow = flow

    async def open_conversation(self, employee_id: str) -> str:
        """Starts the employee's one conversation; it has no Flow timeout."""
        flow_id = conversation_flow_id(employee_id)
        await self.client.start_flow(
            self.flow,
            flow_id,
            None,
            StartFlowOptions(
                request_id=f"open-{flow_id}",
                ignore_already_started=True,
                id_reuse_policy=IdReusePolicy.DISALLOW,
            ),
        )
        return flow_id

    async def send_message(self, employee_id: str, text: str) -> bool:
        """Queues a message; it is answered after the current answer, in the order sent."""
        return await self.client.invoke_rpc(
            self.flow.send_user_message, conversation_flow_id(employee_id), UserMessage(text)
        )

    async def decide_tool_call(self, employee_id: str, call_id: str, is_approved: bool) -> bool:
        """Approves or rejects the booking or cancellation with this call ID."""
        return await retry_on_lock_conflict(
            lambda: self.client.invoke_rpc(
                self.flow.decide_tool_call, conversation_flow_id(employee_id), ToolCallDecision(call_id, is_approved)
            )
        )

    async def stop_answer(self, employee_id: str) -> bool:
        """Presses Stop; False when no answer is running."""
        return await retry_on_lock_conflict(
            lambda: self.client.invoke_rpc(self.flow.stop_current_turn, conversation_flow_id(employee_id))
        )

    async def switch_model(self, employee_id: str, model_choice: str) -> bool:
        """Selects the fast or the careful model for the next answer."""
        return await self.client.invoke_rpc(
            self.flow.set_model_choice, conversation_flow_id(employee_id), model_choice
        )

    async def read_history_page(self, employee_id: str, page_token: str = "") -> HistoryPage:
        """Reads one saved page; it loads only the archived chunk that the token names."""
        chunk_key = validate_history_page_token(page_token)
        return await self.client.invoke_rpc(
            self.flow.get_history_page,
            conversation_flow_id(employee_id),
            HistoryPageRequest(chunk_key),
            options=RPCInvokeOptions(load_attribute_map_instances=(CONVERSATION_MESSAGES.load(chunk_key),)),
        )

    async def read_snapshot(self, employee_id: str) -> ConversationSnapshot:
        """Returns the saved history, the waiting approval, and queued messages after a reload."""
        return await self.client.invoke_rpc(self.flow.get_conversation_snapshot, conversation_flow_id(employee_id))

    async def read_answer_text(self, employee_id: str, resume_token: str = "") -> tuple[str, str]:
        """Reads the next piece of the answer being written, from a resume token.

        The Stream is best effort; the committed messages in the snapshot are the record."""
        message = await self.client.read_stream(conversation_flow_id(employee_id), ANSWER_TEXT, resume_token)
        return message.value, message.resume_token

    async def run_travel_assistant_demo(self, employee_id: str) -> None:
        """Walks through every user action once."""
        await self.open_conversation(employee_id)
        await self.switch_model(employee_id, MODEL_CHOICE_CAREFUL)
        await self.send_message(employee_id, "Book me a flight to New York next Monday.")
        await self.send_message(employee_id, "Also, what is the hotel policy?")
        await self.read_answer_text(employee_id)
        snapshot = await self.read_snapshot(employee_id)
        if snapshot.pending_approval is not None:
            await self.decide_tool_call(employee_id, snapshot.pending_approval.call_id, True)
        await self.stop_answer(employee_id)
        page = await self.read_history_page(employee_id)
        while page.next_page_token:
            page = await self.read_history_page(employee_id, page.next_page_token)


async def retry_on_lock_conflict(invoke: Callable[[], Awaitable[ResultT]]) -> ResultT:
    """Retries an RPC that lost a lock race with a short turn-state Step."""
    for attempt in range(1, 6):
        try:
            return await invoke()
        except RpcLockConflictError:
            if attempt == 5:
                raise
            await asyncio.sleep(0.2 * attempt)
    raise AssertionError("unreachable")


def new_travel_assistant_controller(
    server_address: str = os.environ.get("DEX_SERVER_ADDRESS", "localhost:8801"),
) -> TravelAssistantController:
    flow = TravelAssistantFlow(ProvidedTravelLanguageModel(), ProvidedTravelServices())
    cache = open_blob_cache(BlobCacheConfig(directory=".dex-blob-cache/travel-assistant", max_bytes=1 << 28))
    # The model and tool Steps are async; an AsyncWorker on the same Registry runs them.
    registry = Registry([flow], allow_async_handlers=True)
    client = AsyncClient(registry, cache, ClientOptions(server_address=server_address))
    return TravelAssistantController(client, flow)
