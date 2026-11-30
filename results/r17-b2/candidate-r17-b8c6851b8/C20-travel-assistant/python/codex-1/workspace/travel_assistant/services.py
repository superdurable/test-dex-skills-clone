from dataclasses import dataclass
import json
from typing import Callable

import httpx

from .data import Record, Tool


FIELDS = {
    "search_flights": (("origin", "destination"), ("date",)),
    "read_travel_policy": ((), ("topic",)),
    "book_flight": (("flight_number",), ("date",)),
    "cancel_booking": (("booking_number",), ()),
}
READ_PATHS = {"search_flights": "/flights/search", "read_travel_policy": "/travel-policy"}
CARD_PATHS = {"book_flight": "/booking/bookings", "cancel_booking": "/booking/cancellations"}
DESCRIPTIONS = {
    "search_flights": "Search flights between airports for a travel date.",
    "read_travel_policy": "Read the company travel policy.",
    "book_flight": "Propose a flight booking that charges the company card.",
    "cancel_booking": "Propose a booking cancellation that credits the company card.",
}
TOOLS = [
    {"type": "function", "function": {
        "name": name,
        "description": DESCRIPTIONS[name],
        "parameters": {
            "type": "object",
            "properties": {key: {"type": "string"} for key in required + optional},
            "required": list(required),
            "additionalProperties": False,
        },
    }}
    for name, (required, optional) in FIELDS.items()
]
SYSTEM = (
    "You are a company travel assistant. Use the tools for current information. "
    "Booking and cancellation require explicit approval in the application. "
    "Only report a charge or credit as confirmed if the tool result confirms it."
)
COMPLETIONS = "/llm/v1/chat/completions"
MAX_ANSWER = 24_000
CONTEXT_EXCERPT = 1_000


@dataclass(frozen=True)
class ModelOutput:
    text: str
    tool: Tool | None = None


@dataclass(frozen=True)
class ToolOutput:
    text: str
    status: str


def parse_tool(request_id: str, call_id: str, name: str, raw_arguments: str) -> Tool:
    required, optional = FIELDS[name]
    arguments = json.loads(raw_arguments)
    if (
        not call_id or not isinstance(arguments, dict)
        or not set(required) <= arguments.keys()
        or not arguments.keys() <= set(required + optional)
        or any(not isinstance(v, str) or not v.strip() or len(v) > 250 for v in arguments.values())
    ):
        raise ValueError("Invalid tool arguments")
    return Tool(request_id, call_id, name, arguments)


def model_messages(summary: str, records: list[Record], tool: Tool | None) -> list[dict]:
    messages = [{"role": "system", "content": SYSTEM}]
    if summary:
        messages.append({"role": "system", "content": "Conversation summary\n" + summary})
    # Earlier tool events are rendered as context. For the active tool reply,
    # use the original OpenAI call ID and a matching tool-result message.
    if tool is not None:
        result = records[-1]
        proposal_index = next(
            i for i in range(len(records) - 2, -1, -1)
            if records[i].request_id == tool.request_id and records[i].status == "proposed"
        )
        proposal = records[proposal_index]
        records = records[:proposal_index]
    for index, record in enumerate(records):
        content = record.text
        if index < len(records) - 1 and len(content) > CONTEXT_EXCERPT:
            content = content[:CONTEXT_EXCERPT] + "…"
        if record.role in ("assistant", "user") and not record.request_id:
            messages.append({"role": record.role, "content": content})
        elif record.role != "assistant":
            label = record.tool or record.role
            messages.append({"role": "assistant", "content": f"{label}: {content}"})
    if tool is not None:
        messages.extend([
            {"role": "assistant", "content": proposal.text or None, "tool_calls": [{
                "id": tool.call_id, "type": "function",
                "function": {"name": tool.name, "arguments": json.dumps(tool.arguments)},
            }]},
            {"role": "tool", "tool_call_id": tool.call_id, "content": result.text},
        ])
    return messages


class Services:
    def __init__(self, http: httpx.AsyncClient):
        self.http = http

    async def answer(
        self, model: str, messages: list[dict], request_id: str,
        allow_tools: bool, on_text: Callable[[str], None],
    ) -> ModelOutput:
        body = {"model": model, "messages": messages, "stream": True}
        if allow_tools:
            body["tools"] = TOOLS
        pieces: list[str] = []
        size = 0
        calls: dict[int, dict[str, str]] = {}
        complete = False
        async with self.http.stream("POST", COMPLETIONS, json=body) as response:
            response.raise_for_status()
            async for line in response.aiter_lines():
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    complete = True
                    break
                for choice in json.loads(data)["choices"]:
                    delta = choice.get("delta", {})
                    content = delta.get("content") or ""
                    content = content[: MAX_ANSWER - size]
                    if content:
                        pieces.append(content)
                        on_text(content)
                        size += len(content)
                    for item in delta.get("tool_calls") or []:
                        call = calls.setdefault(item.get("index", 0), {
                            "id": "", "name": "", "arguments": "",
                        })
                        call["id"] += item.get("id") or ""
                        for key in ("name", "arguments"):
                            call[key] += item.get("function", {}).get(key) or ""
                        if len(calls) > 1 or any(len(value) > 4096 for value in call.values()):
                            return ModelOutput("The model proposed an unsupported tool request.")
        if not complete:
            raise ValueError("Incomplete model stream")
        if calls:
            call = next(iter(calls.values()))
            if allow_tools:
                try:
                    tool = parse_tool(request_id, call["id"], call["name"], call["arguments"])
                    return ModelOutput("".join(pieces), tool)
                except (KeyError, TypeError, ValueError):
                    pass
            return ModelOutput("The model proposed an invalid tool request.")
        return ModelOutput("".join(pieces) or "The model returned no text.")

    async def summarize(self, model: str, summary: str, records: list[Record]) -> str:
        material = "\n".join(
            f"{r.role} {r.tool} {r.arguments}: {r.text[:1000]}" for r in records
        )
        response = await self.http.post(COMPLETIONS, json={
            "model": model, "stream": False, "messages": [
                {"role": "system", "content": "Update the running travel conversation summary. Preserve decisions, preferences, references and unresolved issues."},
                {"role": "user", "content": f"Summarize the following.\nPrior summary: {summary}\nTranscript:\n{material}"},
            ],
        })
        response.raise_for_status()
        return response.json()["choices"][0]["message"]["content"].strip()[:6000]

    async def lookup(self, tool: Tool) -> ToolOutput:
        response = await self.http.get(READ_PATHS[tool.name], params=tool.arguments)
        response.raise_for_status()
        return ToolOutput(json.dumps(response.json())[:MAX_ANSWER], "succeeded")

    async def mutate(self, tool: Tool, employee: str) -> ToolOutput:
        response = await self.http.post(CARD_PATHS[tool.name], json={
            **tool.arguments, "reference": tool.request_id,
            "request_id": tool.request_id, "employee": employee,
        })
        if response.status_code in (400, 401, 403, 404, 422):
            return ToolOutput(response.text[:MAX_ANSWER], "rejected")
        response.raise_for_status()
        return ToolOutput(json.dumps(response.json())[:MAX_ANSWER], "succeeded")
