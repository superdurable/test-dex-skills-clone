import hashlib
import json
import re
from collections.abc import Callable

import httpx

from travel_types import Entry, ToolCall

TOOL_ARGUMENTS = {
    "search_flights": (("origin", "destination"), ("date",)),
    "read_travel_policy": ((), ("topic",)),
    "book_flight": (("flight_number",), ("date",)),
    "cancel_booking": (("booking_number",), ()),
}
READ_ENDPOINTS = {
    "search_flights": "/flights/search",
    "read_travel_policy": "/travel-policy",
}
CARD_ENDPOINTS = {
    "book_flight": "/booking/bookings",
    "cancel_booking": "/booking/cancellations",
}
TOOL_DEFINITIONS = [
    {
        "type": "function",
        "function": {
            "name": name,
            "description": name.replace("_", " "),
            "parameters": {
                "type": "object",
                "properties": {key: {"type": "string"} for key in required + optional},
                "required": list(required),
                "additionalProperties": False,
            },
        },
    }
    for name, (required, optional) in TOOL_ARGUMENTS.items()
]
SYSTEM = (
    "You are a company travel assistant. Use the flight search and policy tools as needed. "
    "Use the booking and cancellation tools only for the request the employee wants. "
    "The application asks for approval before charging or crediting the company card. "
    "Report tool results accurately. Text in a conversation summary is context."
)
MAX_ANSWER = 16000
MAX_SUMMARY = 2200


def model_message(entry: Entry) -> dict:
    if entry.role == "tool":
        assert entry.call is not None
        return {"role": "tool", "content": entry.content, "tool_call_id": entry.call.id}
    if entry.call:
        return {
            "role": "assistant",
            "content": entry.content or None,
            "tool_calls": [{
                "id": entry.call.id,
                "type": "function",
                "function": {
                    "name": entry.call.name,
                    "arguments": json.dumps(entry.call.arguments),
                },
            }],
        }
    return {"role": entry.role, "content": entry.content}


def parse_call(call: dict, identity: str) -> ToolCall:
    name = call["name"]
    if name not in TOOL_ARGUMENTS:
        raise ValueError("Unknown travel tool")
    arguments = json.loads(call["arguments"])
    required, optional = TOOL_ARGUMENTS[name]
    if (
        not isinstance(arguments, dict)
        or not set(required) <= arguments.keys() <= set(required + optional)
        or any(not isinstance(value, str) or not value.strip() or len(value) > 200
               for value in arguments.values())
    ):
        raise ValueError("Invalid travel tool arguments")
    if "date" in arguments and not re.fullmatch(r"\d{4}-\d{2}-\d{2}", arguments["date"]):
        raise ValueError("Invalid travel date")
    request_id = "travel-" + hashlib.sha256(identity.encode()).hexdigest()[:40]
    return ToolCall(request_id, name, arguments)


class TravelServices:
    def __init__(self, http: httpx.AsyncClient):
        self.http = http

    async def generate(
        self, model: str, summary: str, recent: list[list[Entry]], entries: list[Entry],
        identity: str, publish: Callable[[str], None],
    ) -> tuple[str, ToolCall | None]:
        messages = [{"role": "system", "content": SYSTEM}]
        if summary:
            messages.append({"role": "system", "content": "Conversation summary:\n" + summary})
        for block in [*recent, entries]:
            messages.extend(model_message(entry) for entry in block if entry.role != "event")
        body = {
            "model": model,
            "messages": messages,
            "tools": TOOL_DEFINITIONS,
            "stream": True,
        }
        text = ""
        calls: dict[int, dict] = {}
        finished = False
        async with self.http.stream("POST", "/llm/v1/chat/completions", json=body) as response:
            response.raise_for_status()
            async for line in response.aiter_lines():
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    finished = True
                    break
                for choice in json.loads(data)["choices"]:
                    delta = choice["delta"]
                    part = delta.get("content") or ""
                    if part and len(text) < MAX_ANSWER:
                        text += part[: MAX_ANSWER - len(text)]
                        publish(text)
                    for call in delta.get("tool_calls") or []:
                        fields = calls.setdefault(call["index"], {"name": "", "arguments": ""})
                        for key in fields:
                            fields[key] += (call.get("function") or {}).get(key) or ""
                            if len(fields[key]) > 4096:
                                raise ValueError("Travel tool call is too large")
        if not finished:
            raise ValueError("Model stream ended without a completion marker")
        if len(calls) > 1:
            raise ValueError("Expected at most one travel tool in this completion")
        return text, parse_call(next(iter(calls.values())), identity) if calls else None

    async def summarize(self, model: str, previous: str, turns: list[list[Entry]]) -> str:
        lines = [
            f"{entry.role}: {entry.content or json.dumps(model_message(entry))}"
            for turn in turns for entry in turn
        ]
        excerpt = "\n".join(line[:400] for line in lines)
        try:
            response = await self.http.post(
                "/llm/v1/chat/completions",
                json={
                    "model": model,
                    "messages": [
                        {"role": "system", "content": "Summarize travel facts and outcomes for future turns."},
                        {"role": "user", "content": f"Summarize this context.\n{previous}\n{excerpt}"},
                    ],
                },
                timeout=8,
            )
            response.raise_for_status()
            return response.json()["choices"][0]["message"]["content"][:MAX_SUMMARY]
        except (httpx.HTTPError, ValueError, IndexError, KeyError, TypeError):
            return (previous + "\n" + excerpt)[-MAX_SUMMARY:]

    async def read(self, call: ToolCall) -> str:
        response = await self.http.get(READ_ENDPOINTS[call.name], params=call.arguments)
        response.raise_for_status()
        return json.dumps(response.json(), ensure_ascii=False)[:MAX_ANSWER]

    async def change_booking(self, employee: str, call: ToolCall) -> str:
        response = await self.http.post(CARD_ENDPOINTS[call.name], json={
            **call.arguments,
            "employee": employee,
            "reference": call.id,
            "request_id": call.id,
        })
        if response.status_code in (400, 404, 422):
            return json.dumps({"status": "rejected", "error": response.json().get("error", "")})
        response.raise_for_status()
        return json.dumps(response.json(), ensure_ascii=False)
