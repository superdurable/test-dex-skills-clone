"""Fixed-result stand-ins for the external services.

Nothing here calls a real service. Each class has the shape a real client
would have, so a production adapter can replace it without touching the Flow.
"""

import asyncio
import json
import re
from collections.abc import AsyncIterator
from dataclasses import dataclass, field

from .models import ChatMessage


@dataclass(frozen=True)
class ToolCall:
    name: str
    args_json: str


@dataclass(frozen=True)
class ModelEvent:
    text: str = ""  # a text delta
    tool_call: ToolCall | None = None


class FakeLanguageModel:
    """Deterministic model. `chunk_delay` lets a caller press Stop mid-answer."""

    def __init__(self, chunk_delay: float = 0.0) -> None:
        self.chunk_delay = chunk_delay
        self.calls: list[str] = []  # model ids used, one entry per answer call
        self.last_context: list[ChatMessage] = []
        self.last_summary: str = ""

    async def stream(
        self, model_id: str, system_prompt: str, summary: str, messages: list[ChatMessage]
    ) -> AsyncIterator[ModelEvent]:
        self.calls.append(model_id)
        self.last_context = list(messages)
        self.last_summary = summary
        last = messages[-1] if messages else None
        if last is not None and last.role == "tool_result":
            reply = self._after_tool(last)
            for word in f"[{model_id}] {reply}".split(" "):
                await asyncio.sleep(self.chunk_delay)
                yield ModelEvent(text=word + " ")
            return
        text = (last.text if last is not None else "").lower()
        raw = last.text if last is not None else ""
        if "policy" in text:
            yield ModelEvent(tool_call=ToolCall("read_policy", json.dumps({"topic": "flights"})))
        elif "book" in text:
            flight = re.search(r"FL-[A-Z0-9]+", raw)
            args = {"flight_id": flight.group(0) if flight else "FL-200", "traveler": "employee"}
            yield ModelEvent(text="I will book that. ")
            yield ModelEvent(tool_call=ToolCall("book_flight", json.dumps(args)))
        elif "cancel" in text:
            ref = re.search(r"BK-[A-Z0-9-]+", raw)
            args = {"booking_reference": ref.group(0) if ref else "BK-UNKNOWN"}
            yield ModelEvent(tool_call=ToolCall("cancel_booking", json.dumps(args)))
        elif "flight" in text or "search" in text:
            args = {"origin": "SFO", "destination": "JFK", "date": "2027-03-01"}
            yield ModelEvent(tool_call=ToolCall("search_flights", json.dumps(args)))
        else:
            for word in f"[{model_id}] Happy to help with your travel plans.".split(" "):
                await asyncio.sleep(self.chunk_delay)
                yield ModelEvent(text=word + " ")

    @staticmethod
    def _after_tool(result: ChatMessage) -> str:
        if result.outcome == "denied":
            return "Understood, I did not go ahead with that."
        if result.outcome == "cancelled":
            return "That request was cancelled and nothing was charged."
        if result.outcome == "unknown":
            return "I could not confirm the outcome. Please check the reference before retrying."
        if result.outcome == "error":
            return f"That did not work: {result.text}"
        return f"Done. {result.text}"

    async def summarize(self, model_id: str, previous: str, messages: list[ChatMessage]) -> str:
        if not messages:
            return previous
        first, last = messages[0].seq, messages[-1].seq
        users = [m.text for m in messages if m.role == "user"]
        digest = "; ".join(t[:40] for t in users[-3:])
        text = f"{previous} | messages {first}-{last}: {digest}".strip(" |")
        return text[-2000:]  # bounded by design


@dataclass(frozen=True)
class FlightOffer:
    flight_id: str
    route: str
    price_usd: int


@dataclass(frozen=True)
class BookingResult:
    ok: bool
    booking_reference: str = ""
    detail: str = ""


@dataclass(frozen=True)
class CancellationResult:
    ok: bool
    credit_usd: int = 0
    detail: str = ""


class FakeTravelServices:
    """Flight search, policy, and the charging booking service.

    The booking service accepts a caller-chosen reference and treats a repeat
    of the same reference as the same request. A flight id in
    `timeout_after_booking` books on its first call and then times out once.
    """

    def __init__(self, delay: float = 0.0, timeout_after_booking: frozenset[str] = frozenset()) -> None:
        self.delay = delay
        self.timeout_after_booking = set(timeout_after_booking)
        self.bookings: dict[str, BookingResult] = {}  # by caller reference
        self.cancellations: dict[str, CancellationResult] = {}
        self.charge_events: list[str] = []  # one entry per real charge or credit
        self.requests: list[str] = []  # every incoming call, including repeats

    async def search_flights(self, origin: str, destination: str, date: str) -> list[FlightOffer]:
        return [
            FlightOffer("FL-100", f"{origin}-{destination} {date} 08:00", 420),
            FlightOffer("FL-200", f"{origin}-{destination} {date} 13:30", 385),
        ]

    async def read_policy(self, topic: str) -> str:
        return "Economy fares only for trips under 6 hours. Book 14 days ahead. Max 450 USD domestic."

    async def book_flight(self, reference: str, flight_id: str, traveler: str) -> BookingResult:
        self.requests.append(f"book:{reference}")
        await asyncio.sleep(self.delay)
        if reference not in self.bookings:
            self.bookings[reference] = BookingResult(True, f"BK-{flight_id}-{len(self.bookings) + 1:03d}", f"Booked {flight_id}")
            self.charge_events.append(f"charge:{reference}")
            if flight_id in self.timeout_after_booking:
                self.timeout_after_booking.discard(flight_id)
                raise TimeoutError("booking service timed out after booking")
        return self.bookings[reference]

    async def get_booking_by_reference(self, reference: str) -> BookingResult | None:
        return self.bookings.get(reference)

    async def cancel_booking(self, reference: str, booking_reference: str) -> CancellationResult:
        self.requests.append(f"cancel:{reference}")
        await asyncio.sleep(self.delay)
        if reference not in self.cancellations:
            self.cancellations[reference] = CancellationResult(True, 385, f"Cancelled {booking_reference}")
            self.charge_events.append(f"credit:{reference}")
        return self.cancellations[reference]

    async def get_cancellation_by_reference(self, reference: str) -> CancellationResult | None:
        return self.cancellations.get(reference)


@dataclass
class Services:
    model: FakeLanguageModel = field(default_factory=FakeLanguageModel)
    travel: FakeTravelServices = field(default_factory=FakeTravelServices)
