"""Fixed-result stand-ins for every external service.

Nothing here calls a real service. The fakes keep a ledger so tests can count
duplicate effects, and they expose a few knobs (delays, a timeout after
booking) so tests can hold a call open or inject the failure the booking
service is documented to have.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass, field


@dataclass(frozen=True)
class ToolCall:
    call_id: str
    name: str
    arguments: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class Message:
    """One saved conversation message. `seq` is its position in the whole history."""

    seq: int
    role: str  # "user" | "assistant" | "tool" | "system"
    text: str = ""
    message_id: str = ""  # user messages: the id the employee's client chose
    turn_id: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)  # assistant messages
    tool_call_id: str = ""  # tool messages
    tool_name: str = ""  # tool messages


@dataclass(frozen=True)
class ModelReply:
    text: str
    tool_call: ToolCall | None = None


READ_TOOLS = ("search_flights", "read_travel_policy")
WRITE_TOOLS = ("book_flight", "cancel_booking")

FLIGHTS = [
    {"flight_id": "UA100", "route": "SFO-JFK", "departs": "08:00", "price_usd": "420"},
    {"flight_id": "DL200", "route": "SFO-JFK", "departs": "13:30", "price_usd": "390"},
]
POLICY = "Economy fares only. Book at least 7 days ahead. Fares above 500 USD need a manager."


def describe_call(call: ToolCall) -> str:
    """The exact request the employee is asked to approve."""
    if call.name == "book_flight":
        return (
            f"Book flight {call.arguments.get('flight_id', '?')} for "
            f"{call.arguments.get('traveler', 'the employee')} and charge the company card."
        )
    if call.name == "cancel_booking":
        return (
            f"Cancel booking {call.arguments.get('booking_reference', '?')} "
            "and credit the company card."
        )
    return f"Run {call.name}."


class FakeServices:
    """Language model, flight search, policy, booking and cancellation, all fixed."""

    def __init__(self) -> None:
        self.model_delay = 0.0  # seconds between streamed chunks
        self.tool_delay = 0.0  # seconds a booking or cancellation takes
        self.timeouts_after_booking = 0  # booking calls that time out after booking
        self.on_model_chunk: Callable[[], None] | None = None
        self.on_write_started: Callable[[str], None] | None = None
        # ledgers
        self.model_calls: list[str] = []
        self.context_sizes: list[int] = []  # messages sent to the model on each call
        self.book_calls: list[str] = []
        self.cancel_calls: list[str] = []
        self.bookings: dict[str, dict[str, str]] = {}
        self.cancellations: dict[str, dict[str, str]] = {}
        self.charges: list[str] = []  # one entry per real charge
        self.credits: list[str] = []  # one entry per real credit

    # ---- language model -------------------------------------------------
    def decide(self, model: str, summary: str, messages: list[Message]) -> ModelReply:
        last = messages[-1]
        user_text = next((m.text for m in reversed(messages) if m.role == "user"), "")
        words = user_text.split()
        turn_calls = [m for m in messages if m.turn_id == last.turn_id and m.role == "tool"]
        read_policy = any(m.tool_name == "read_travel_policy" for m in turn_calls)
        low = user_text.lower()
        turn_id = last.turn_id
        n = len([m for m in messages if m.turn_id == turn_id and m.role == "assistant"]) + 1

        def call(name: str, **arguments: str) -> ModelReply:
            return ModelReply(
                text=f"[{model}] Working on it. ",
                tool_call=ToolCall(f"{turn_id}-call{n}", name, dict(arguments)),
            )

        if last.role == "tool":
            if last.tool_name == "read_travel_policy" and low.startswith("book "):
                return call("book_flight", flight_id=words[1], traveler="employee")
            return ModelReply(f"[{model}] Done. Result: {last.text}")
        if "policy" in low:
            return call("read_travel_policy")
        if low.startswith("book "):
            if model == "careful" and not read_policy:
                return call("read_travel_policy")
            return call("book_flight", flight_id=words[1], traveler="employee")
        if low.startswith("cancel "):
            return call("cancel_booking", booking_reference=words[1])
        if "flight" in low or "search" in low:
            return call("search_flights", origin="SFO", destination="JFK", date="2027-01-15")
        context = f" (earlier context: {summary[:40]})" if summary else ""
        return ModelReply(f"[{model}] You said: {user_text}{context}")

    async def complete(
        self,
        model: str,
        summary: str,
        messages: list[Message],
        on_delta: Callable[[str], None],
        is_cancelled: Callable[[], bool],
    ) -> ModelReply:
        """Stream the reply word by word. Stops early when the Step is cancelled."""
        self.model_calls.append(model)
        self.context_sizes.append(len(messages))
        reply = self.decide(model, summary, messages)
        for word in reply.text.split(" "):
            if is_cancelled():
                break
            on_delta(word + " ")
            if self.on_model_chunk is not None:
                self.on_model_chunk()
            await asyncio.sleep(self.model_delay)
        return reply

    def summarize(self, previous: str, messages: list[Message]) -> str:
        joined = " | ".join(f"{m.role}: {m.text[:30]}" for m in messages if m.role != "system")
        return (previous + " || " + joined)[-1500:] if previous else joined[-1500:]

    # ---- read tools -----------------------------------------------------
    async def search_flights(self, origin: str, destination: str, date: str) -> str:
        found = ", ".join(f"{f['flight_id']} {f['departs']} ${f['price_usd']}" for f in FLIGHTS)
        return f"{origin}->{destination} on {date}: {found}"

    async def read_travel_policy(self) -> str:
        return POLICY

    # ---- write tools: the booking service accepts a caller-chosen reference
    async def book_flight(self, reference: str, flight_id: str, traveler: str) -> dict[str, str]:
        self.book_calls.append(reference)
        if self.on_write_started is not None:
            self.on_write_started(reference)
        await asyncio.sleep(self.tool_delay)
        if reference not in self.bookings:  # same reference never charges twice
            self.bookings[reference] = {
                "reference": reference,
                "flight_id": flight_id,
                "traveler": traveler,
                "status": "booked",
            }
            self.charges.append(reference)
        if self.timeouts_after_booking > 0:
            self.timeouts_after_booking -= 1
            raise TimeoutError("booking service timed out after booking")
        return self.bookings[reference]

    async def cancel_booking(self, booking_reference: str, cancellation_reference: str) -> dict[str, str]:
        self.cancel_calls.append(cancellation_reference)
        if self.on_write_started is not None:
            self.on_write_started(cancellation_reference)
        await asyncio.sleep(self.tool_delay)
        if cancellation_reference not in self.cancellations:
            status = "cancelled" if booking_reference in self.bookings else "unknown booking"
            self.cancellations[cancellation_reference] = {
                "reference": cancellation_reference,
                "booking_reference": booking_reference,
                "status": status,
            }
            if status == "cancelled":
                self.credits.append(cancellation_reference)
        return self.cancellations[cancellation_reference]

    async def find_booking(self, reference: str) -> dict[str, str] | None:
        return self.bookings.get(reference)

    async def find_cancellation(self, cancellation_reference: str) -> dict[str, str] | None:
        return self.cancellations.get(cancellation_reference)
