"""Durable travel session and deterministic, side-effect-free provider substitutes."""
from dataclasses import replace
import json

from dex_agents import AgentSessionFlow, CompactionPolicy, ToolEffect
from dex_agents.builtin_loop import (
    AgentDefinition, BuiltinLoopAgentRunner, CONTEXT_SUMMARY_INSTRUCTIONS,
    ScriptedModelClient, ScriptedModelReply, ScriptedToolCall, ToolCallContext,
    builtin_agent_session_options, function_tool,
)


@function_tool(effect=ToolEffect.READ)
def search_flights(origin: str, destination: str, date: str) -> str:
    """Search flights for an origin, destination and date."""
    return f"Flight FIXED-123: {origin} to {destination} on {date}, $300."


@function_tool(effect=ToolEffect.READ)
def read_travel_policy() -> str:
    """Read the company travel policy."""
    return "Economy class is permitted; obtain approval before booking."


@function_tool(effect=ToolEffect.NON_IDEMPOTENT_WRITE, requires_approval=True)
def book_flight(flight: str, context: ToolCallContext) -> str:
    """Book the specified flight and charge the company card."""
    # A real provider must persist and deduplicate this caller-chosen reference.
    # The fixed substitute performs no charge and has no external state.
    return f"Booked {flight}; reference {context.idempotency_key}; simulated charge $300."


@function_tool(effect=ToolEffect.NON_IDEMPOTENT_WRITE, requires_approval=True)
def cancel_booking(reference: str, context: ToolCallContext) -> str:
    """Cancel the booking with the specified reference and credit the company card."""
    return f"Cancelled {reference}; operation {context.idempotency_key}; simulated credit $300."


def demo_reply(request, model: str):
    if request.instructions == CONTEXT_SUMMARY_INSTRUCTIONS:
        # This is a fixed test substitute, not an LLM-quality summary.
        return ScriptedModelReply(text="Earlier conversation summarized by the demo model.")
    results = ScriptedModelClient.tool_results(request)
    if results:
        return ScriptedModelReply(text=f"{model}: " + "; ".join(str(r.output) for r in results))
    texts = ScriptedModelClient.user_texts(request)
    text = texts[-1] if texts else ""
    if text.startswith('/tool '):
        try:
            _, name, args = text.split(' ', 2)
            if name not in {'search_flights', 'read_travel_policy', 'book_flight', 'cancel_booking'}:
                raise ValueError('unknown tool')
            parsed = json.loads(args)
            if not isinstance(parsed, dict):
                raise ValueError('arguments must be an object')
            return ScriptedModelReply(tool_calls=[ScriptedToolCall(tool_name=name, arguments=parsed)])
        except (ValueError, TypeError):
            return ScriptedModelReply(text='Use /tool NAME {"argument":"value"}.')
    return ScriptedModelReply(text=f"{model}: {text}")


def build_flow() -> AgentSessionFlow:
    models = {name: ScriptedModelClient(lambda request, n=name: demo_reply(request, n), max_recorded_requests=0)
              for name in ('fast', 'careful')}
    definition = AgentDefinition(
        name='travel-assistant', instructions='Help employees with business travel. Never claim an action succeeded without its result.',
        model=models['fast'], resolve_model=lambda settings: models.get(str(settings.get('model')), models['fast']),
        tools=[search_flights, read_travel_policy, book_flight, cancel_booking],
        compaction=CompactionPolicy(context_window_tokens=4096),
    )
    options = replace(builtin_agent_session_options(definition), retained_message_limit=None)
    return AgentSessionFlow(BuiltinLoopAgentRunner(definition), flow_type='TravelAssistant', options=options)
