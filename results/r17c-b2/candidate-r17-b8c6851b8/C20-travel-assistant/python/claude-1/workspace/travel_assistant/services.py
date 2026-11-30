"""HTTP clients for the provided test services (base URL from DEX_TEST_SERVICES_URL)."""
from __future__ import annotations

import asyncio
import json
import os
from collections.abc import AsyncIterator, Callable

import httpx

from .models import ToolCall

TOOLS = [
    {"type": "function", "function": {"name": n, "description": d, "parameters": {"type": "object", "properties": p}}}
    for n, d, p in [
        ("search_flights", "Search flights", {"origin": {"type": "string"}, "destination": {"type": "string"}, "date": {"type": "string"}}),
        ("read_travel_policy", "Read the travel policy", {"topic": {"type": "string"}}),
        ("book_flight", "Book a flight (charges the company card)", {"flight_number": {"type": "string"}, "date": {"type": "string"}}),
        ("cancel_booking", "Cancel a booking (credits the company card)", {"booking_number": {"type": "string"}}),
    ]
]


def base_url() -> str:
    return os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")


class TransientServiceError(Exception):
    """Retryable failure (timeout, 5xx, network)."""


async def stream_completion(
    model: str,
    messages: list[dict],
    on_delta: Callable[[str], None],
    should_stop: Callable[[], bool],
) -> tuple[str, list[ToolCall]]:
    """Stream one completion; returns (text, tool_calls). on_delta gets each text piece."""
    text: list[str] = []
    calls: dict[int, dict] = {}
    body = {"model": model, "messages": messages, "tools": TOOLS, "stream": True}
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(60.0)) as http:
            async with http.stream("POST", f"{base_url()}/llm/v1/chat/completions", json=body) as resp:
                if resp.status_code >= 500:
                    raise TransientServiceError(f"llm {resp.status_code}")
                resp.raise_for_status()
                async for line in resp.aiter_lines():
                    if should_stop():
                        raise asyncio.CancelledError()
                    if not line.startswith("data:"):
                        continue
                    data = line[5:].strip()
                    if data == "[DONE]":
                        break
                    for choice in json.loads(data).get("choices", []):
                        delta = choice.get("delta") or {}
                        if delta.get("content"):
                            text.append(delta["content"])
                            on_delta(delta["content"])
                        for tc in delta.get("tool_calls") or []:
                            slot = calls.setdefault(tc.get("index", 0), {"id": "", "name": "", "arguments": ""})
                            slot["id"] = tc.get("id") or slot["id"]
                            fn = tc.get("function") or {}
                            slot["name"] = fn.get("name") or slot["name"]
                            slot["arguments"] += fn.get("arguments") or ""
    except httpx.TransportError as exc:
        raise TransientServiceError(str(exc)) from exc
    return "".join(text), [ToolCall(c["id"], c["name"], c["arguments"] or "{}") for _, c in sorted(calls.items())]


async def complete(model: str, messages: list[dict]) -> str:
    text, _ = await stream_completion(model, messages, lambda _t: None, lambda: False)
    return text


async def _request(method: str, path: str, **kw) -> tuple[int, dict]:
    try:
        async with httpx.AsyncClient(timeout=httpx.Timeout(30.0)) as http:
            resp = await http.request(method, f"{base_url()}{path}", **kw)
    except httpx.TransportError as exc:
        raise TransientServiceError(str(exc)) from exc
    if resp.status_code >= 500:
        raise TransientServiceError(f"{path}: HTTP {resp.status_code}")
    try:
        return resp.status_code, resp.json()
    except ValueError:
        return resp.status_code, {"error": resp.text}


async def run_tool(name: str, args: dict, *, reference: str, request_id: str, employee: str) -> str:
    """Execute one tool. 5xx / timeouts raise TransientServiceError so Dex retries the Step;
    the same `reference` makes retried bookings/cancellations a single request."""
    if name == "search_flights":
        status, data = await _request("GET", "/flights/search", params={k: args[k] for k in ("origin", "destination", "date") if args.get(k)})
    elif name == "read_travel_policy":
        status, data = await _request("GET", "/travel-policy", params={"topic": args["topic"]} if args.get("topic") else {})
    elif name == "book_flight":
        status, data = await _request("POST", "/booking/bookings", json={
            "reference": reference, "request_id": request_id, "employee": employee,
            "flight_number": args.get("flight_number", ""), "date": args.get("date", "")})
    elif name == "cancel_booking":
        status, data = await _request("POST", "/booking/cancellations", json={
            "reference": reference, "request_id": request_id, "employee": employee,
            "booking_number": args.get("booking_number", "")})
    else:
        return json.dumps({"error": f"unknown tool {name}"})
    if status >= 400:
        return json.dumps({"error": data.get("error", f"HTTP {status}"), "status": status})
    return json.dumps(data)
