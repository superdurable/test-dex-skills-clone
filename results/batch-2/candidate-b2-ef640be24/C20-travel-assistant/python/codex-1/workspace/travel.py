"""Durable travel conversation, using only the released Dex packages."""
from dataclasses import replace
import asyncio
import json
from typing import Any, Mapping

from dex_agents import AgentSessionFlow, CompactionPolicy, ToolEffect
from dex_agents.builtin_loop import (
    AgentDefinition, BuiltinLoopAgentRunner, ToolCallContext, function_tool,
    builtin_agent_session_options, CONTEXT_SUMMARY_INSTRUCTIONS,
    ModelRequest, ScriptedModelClient, ScriptedModelReply, ScriptedToolCall,
    ToolResultItem, UserTextItem,
)


@function_tool(effect=ToolEffect.READ)
async def search_flights(origin: str, destination: str, date: str) -> str:
    """Search flights for the given route and date."""
    return f"Flight FIXED-101: {origin} to {destination} on {date}, $250."


@function_tool(effect=ToolEffect.READ)
async def read_travel_policy() -> str:
    """Read the company travel policy."""
    return "Book economy travel and obtain approval before charging the card."


async def _book_service(flight_id: str, reference: str) -> str:
    """Fixed service response. Production service must deduplicate on reference."""
    return f"Booked {flight_id}; booking reference {reference}."


async def _lookup_booking(reference: str) -> str | None:
    """Fixed lookup stand-in; a real service returns a definitive stored result."""
    return None


@function_tool(effect=ToolEffect.NON_IDEMPOTENT_WRITE, requires_approval=True)
async def book_flight(flight_id: str, context: ToolCallContext) -> str:
    """Book the specified flight and charge the company card."""
    reference = context.idempotency_key
    try:
        return await asyncio.wait_for(_book_service(flight_id, reference), timeout=10)
    except TimeoutError:
        # Never send the charge again when lookup cannot prove its result.
        result = await asyncio.wait_for(_lookup_booking(reference), timeout=10)
        if result is None:
            raise RuntimeError(f"Booking outcome unknown; reconcile reference {reference}")
        return result


@function_tool(effect=ToolEffect.NON_IDEMPOTENT_WRITE, requires_approval=True)
async def cancel_booking(booking_reference: str, context: ToolCallContext) -> str:
    """Cancel the specified booking and credit the company card."""
    return f"Cancelled {booking_reference}; cancellation reference {context.idempotency_key}."


async def demo_reply(request: ModelRequest, model: str) -> ScriptedModelReply:
    # A deliberately deterministic stand-in for a model, including summarization.
    if request.instructions == CONTEXT_SUMMARY_INSTRUCTIONS:
        return ScriptedModelReply(text="Summary: " + " | ".join(
            str(getattr(item, "text", ""))[:120] for item in request.input_items
            if getattr(item, "text", None))[-4000:])
    user = ""
    results = []
    for item in request.input_items:
        if isinstance(item, UserTextItem):
            user, results = item.text, []
        elif isinstance(item, ToolResultItem):
            results.append(item)
    if results:
        return ScriptedModelReply(text=f"{model}: " + "; ".join(str(x.output) for x in results))
    if user.startswith('/tool '):
        try:
            _, name, arguments = user.split(' ', 2)
            parsed = json.loads(arguments)
            if name not in {'search_flights', 'read_travel_policy', 'book_flight', 'cancel_booking'} or not isinstance(parsed, dict):
                raise ValueError('invalid tool')
            return ScriptedModelReply(tool_calls=[ScriptedToolCall(tool_name=name, arguments=parsed)])
        except (ValueError, json.JSONDecodeError):
            return ScriptedModelReply(text='Use /tool TOOL_NAME {"argument": "value"}.')
    return ScriptedModelReply(text=f"{model}: {user}")


def make_flow() -> AgentSessionFlow:
    async def fast(request: ModelRequest) -> ScriptedModelReply:
        return await demo_reply(request, 'fast')

    async def careful(request: ModelRequest) -> ScriptedModelReply:
        return await demo_reply(request, 'careful')

    models = {'fast': ScriptedModelClient(fast), 'careful': ScriptedModelClient(careful)}
    def resolve(settings: Mapping[str, Any]) -> ScriptedModelClient:
        return models.get(str(settings.get('model', 'fast')), models['fast'])

    definition = AgentDefinition(
        name='travel', instructions='Help employees arrange travel. Never claim an unconfirmed booking succeeded.',
        model=models['fast'], resolve_model=resolve,
        tools=[search_flights, read_travel_policy, book_flight, cancel_booking],
        compaction=CompactionPolicy(context_window_tokens=4096),
    )
    options = replace(builtin_agent_session_options(definition), retained_message_limit=None)
    return AgentSessionFlow(BuiltinLoopAgentRunner(definition), flow_type='TravelConversation', options=options)
