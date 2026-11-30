"""The language model and travel services, provided over HTTP at DEX_TEST_SERVICES_URL."""

from __future__ import annotations

import asyncio
import json
import os
import urllib.error
import urllib.parse
import urllib.request
from collections.abc import AsyncIterator, Mapping, Sequence
from dataclasses import dataclass, field
from typing import Any, Protocol

MODEL_CHOICE_FAST = "fast"
MODEL_CHOICE_CAREFUL = "careful"
SUMMARY_MAX_CHARACTERS = 4_000

TOOL_SEARCH_FLIGHTS = "search_flights"
TOOL_READ_TRAVEL_POLICY = "read_travel_policy"
TOOL_BOOK_FLIGHT = "book_flight"
TOOL_CANCEL_BOOKING = "cancel_booking"

# Seconds one blocking socket read may wait; the Steps' own timeouts are longer.
HTTP_READ_TIMEOUT_SECONDS = 60.0


def is_read_only_tool(tool_name: str) -> bool:
    """A read-only tool runs without approval and may retry."""
    return tool_name in (TOOL_SEARCH_FLIGHTS, TOOL_READ_TRAVEL_POLICY)


def is_card_tool(tool_name: str) -> bool:
    """A card tool charges or credits the company card."""
    return tool_name in (TOOL_BOOK_FLIGHT, TOOL_CANCEL_BOOKING)


@dataclass(frozen=True)
class ModelToolCall:
    call_id: str
    tool_name: str
    arguments: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class ModelMessage:
    role: str
    text: str
    tool_name: str = ""
    tool_call_id: str = ""
    tool_calls: tuple[ModelToolCall, ...] = ()


@dataclass(frozen=True)
class RequestedToolCall:
    tool_name: str
    arguments: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class TravelModelRequest:
    model_choice: str
    summary: str
    recent_messages: Sequence[ModelMessage]


@dataclass(frozen=True)
class TravelModelReply:
    text: str
    tool_calls: list[RequestedToolCall] = field(default_factory=list)


@dataclass(frozen=True)
class TravelModelEvent:
    """One event of a streamed answer: text deltas, then the full reply last."""

    delta: str = ""
    reply: TravelModelReply | None = None


class TravelLanguageModel(Protocol):
    def stream_travel_answer(self, request: TravelModelRequest) -> AsyncIterator[TravelModelEvent]:
        """Stream text deltas and end with the full reply."""
        ...

    async def summarize_conversation(self, previous_summary: str, messages: Sequence[ModelMessage]) -> str:
        """Fold older messages into the running summary."""
        ...


class TravelServices(Protocol):
    async def search_flights(self, arguments: Mapping[str, str]) -> str: ...

    async def read_travel_policy(self, arguments: Mapping[str, str]) -> str: ...

    async def book_flight(self, arguments: Mapping[str, str], reference: str, request_id: str) -> str:
        """Charge the company card; the caller-chosen reference deduplicates retries."""
        ...

    async def cancel_booking(self, arguments: Mapping[str, str], reference: str, request_id: str) -> str:
        """Credit the company card; the caller-chosen reference deduplicates retries."""
        ...


class TravelServiceError(RuntimeError):
    """A provided service refused or failed the call."""


def provided_services_base_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


def open_http_request(url: str, body: Mapping[str, Any] | None = None) -> Any:
    """Sends a GET (no body) or a JSON POST and returns the open response; HTTP errors raise TravelServiceError."""
    data = None if body is None else json.dumps(body).encode("utf-8")
    request = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json"},
        method="GET" if body is None else "POST",
    )
    try:
        return urllib.request.urlopen(request, timeout=HTTP_READ_TIMEOUT_SECONDS)
    except urllib.error.HTTPError as error:
        raise TravelServiceError(f"{url} returned {error.code}: {error.read()!r}") from error


def read_json_response(url: str, body: Mapping[str, Any] | None = None) -> dict[str, Any]:
    with open_http_request(url, body) as response:
        return json.loads(response.read())


TRAVEL_TOOL_DEFINITIONS: list[dict[str, Any]] = [
    {
        "type": "function",
        "function": {
            "name": name,
            "description": description,
            "parameters": {
                "type": "object",
                "properties": {parameter: {"type": "string"} for parameter in parameters},
                "required": list(parameters),
            },
        },
    }
    for name, description, parameters in (
        (TOOL_SEARCH_FLIGHTS, "Search flights between two airports on a date.", ("origin", "destination", "date")),
        (TOOL_READ_TRAVEL_POLICY, "Read the company travel policy for a topic.", ("topic",)),
        (TOOL_BOOK_FLIGHT, "Book a flight; charges the company card.", ("flight_number", "date")),
        (TOOL_CANCEL_BOOKING, "Cancel a booking; credits the company card.", ("booking_number",)),
    )
]


class ProvidedTravelLanguageModel:
    """The provided OpenAI-compatible chat completions endpoint; the model choice is the model name."""

    def __init__(self) -> None:
        self.chat_completions_url = provided_services_base_url() + "/llm/v1/chat/completions"

    async def stream_travel_answer(self, request: TravelModelRequest) -> AsyncIterator[TravelModelEvent]:
        body = {
            "model": request.model_choice,
            "messages": chat_messages(request),
            "tools": TRAVEL_TOOL_DEFINITIONS,
            "stream": True,
        }
        response = await asyncio.to_thread(open_http_request, self.chat_completions_url, body)
        text_parts: list[str] = []
        tool_calls_by_index: dict[int, dict[str, str]] = {}
        try:
            while True:
                raw_line = await asyncio.to_thread(response.readline)
                if not raw_line:
                    break
                line = raw_line.decode("utf-8").strip()
                if not line.startswith("data:"):
                    continue
                data = line[len("data:") :].strip()
                if data == "[DONE]":
                    break
                for choice in json.loads(data).get("choices", []):
                    delta = choice.get("delta") or {}
                    if delta.get("content"):
                        text_parts.append(delta["content"])
                        yield TravelModelEvent(delta=delta["content"])
                    for call in delta.get("tool_calls") or []:
                        slot = tool_calls_by_index.setdefault(call.get("index", 0), {"name": "", "arguments": ""})
                        function = call.get("function") or {}
                        if function.get("name"):
                            slot["name"] = function["name"]
                        slot["arguments"] += function.get("arguments") or ""
        finally:
            response.close()
        tool_calls = [
            RequestedToolCall(
                slot["name"], {key: str(value) for key, value in json.loads(slot["arguments"] or "{}").items()}
            )
            for _, slot in sorted(tool_calls_by_index.items())
        ]
        yield TravelModelEvent(reply=TravelModelReply("".join(text_parts), tool_calls))

    async def summarize_conversation(self, previous_summary: str, messages: Sequence[ModelMessage]) -> str:
        transcript = "\n".join(f"{message.role}: {message.text}" for message in messages)
        instruction = (
            f"Summarize this travel conversation in at most {SUMMARY_MAX_CHARACTERS} characters, "
            f"keeping bookings, cancellations, and open requests.\n\n"
            f"Earlier summary:\n{previous_summary}\n\nNewer messages:\n{transcript}"
        )
        body = {"model": MODEL_CHOICE_FAST, "messages": [{"role": "user", "content": instruction}]}
        reply = await asyncio.to_thread(read_json_response, self.chat_completions_url, body)
        summary = reply["choices"][0]["message"].get("content") or previous_summary
        return summary[:SUMMARY_MAX_CHARACTERS]


def chat_messages(request: TravelModelRequest) -> list[dict[str, Any]]:
    """The summary as a system message, then the recent messages in chat completions form."""
    messages: list[dict[str, Any]] = [
        {
            "role": "system",
            "content": "You are the company travel assistant. Booking and cancelling need the employee's approval."
            + (f"\n\nSummary of the earlier conversation:\n{request.summary}" if request.summary else ""),
        }
    ]
    requested_call_ids: set[str] = set()
    for message in request.recent_messages:
        if message.role == "tool":
            # A result whose request fell into the summarized range has no call to answer.
            if message.tool_call_id in requested_call_ids:
                messages.append({"role": "tool", "tool_call_id": message.tool_call_id, "content": message.text})
            continue
        entry: dict[str, Any] = {"role": message.role, "content": message.text}
        if message.tool_calls:
            entry["tool_calls"] = [
                {
                    "id": call.call_id,
                    "type": "function",
                    "function": {"name": call.tool_name, "arguments": json.dumps(call.arguments)},
                }
                for call in message.tool_calls
            ]
            requested_call_ids.update(call.call_id for call in message.tool_calls)
        messages.append(entry)
    return messages


class ProvidedTravelServices:
    """The provided flight search, travel policy, and booking services."""

    def __init__(self) -> None:
        self.base_url = provided_services_base_url()

    async def search_flights(self, arguments: Mapping[str, str]) -> str:
        query = urllib.parse.urlencode(
            {key: arguments.get(key, "") for key in ("origin", "destination", "date")}
        )
        result = await asyncio.to_thread(read_json_response, f"{self.base_url}/flights/search?{query}")
        return json.dumps(result)

    async def read_travel_policy(self, arguments: Mapping[str, str]) -> str:
        query = urllib.parse.urlencode({"topic": arguments.get("topic", "flights")})
        result = await asyncio.to_thread(read_json_response, f"{self.base_url}/travel-policy?{query}")
        return json.dumps(result)

    async def book_flight(self, arguments: Mapping[str, str], reference: str, request_id: str) -> str:
        body = {
            "reference": reference,
            "request_id": request_id,
            "flight_number": arguments.get("flight_number", ""),
            "date": arguments.get("date", ""),
        }
        result = await asyncio.to_thread(read_json_response, f"{self.base_url}/booking/bookings", body)
        return json.dumps(result)

    async def cancel_booking(self, arguments: Mapping[str, str], reference: str, request_id: str) -> str:
        body = {
            "reference": reference,
            "request_id": request_id,
            "booking_number": arguments.get("booking_number", ""),
        }
        result = await asyncio.to_thread(read_json_response, f"{self.base_url}/booking/cancellations", body)
        return json.dumps(result)
