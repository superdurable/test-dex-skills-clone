"""Typed payloads shared by the Flow, the Worker and the controller."""
from __future__ import annotations

from dataclasses import dataclass, field

CHUNK_SIZE = 50  # messages per history page / chunk
RECENT_LIMIT = 40  # compaction starts when more than this many unsummarized messages exist
RECENT_KEEP = 10  # messages kept verbatim after compaction


@dataclass(frozen=True)
class ToolCall:
    id: str
    name: str
    arguments: str  # JSON text


@dataclass(frozen=True)
class Message:
    seq: int = 0
    role: str = "user"  # user | assistant | tool | notice
    content: str = ""
    tool_calls: list[ToolCall] = field(default_factory=list)
    tool_call_id: str = ""
    turn: int = 0


@dataclass(frozen=True)
class Meta:
    next_seq: int = 1
    sealed_chunks: int = 0
    summary: str = ""
    summarized_upto: int = 0


@dataclass(frozen=True)
class Pending:
    """A booking/cancellation waiting for the employee's explicit approval."""

    request_id: str = ""  # also the idempotency reference sent to the booking service
    call_id: str = ""
    name: str = ""
    arguments: str = ""
    description: str = ""
    decided: bool = False


@dataclass(frozen=True)
class Turn:
    turn_id: int = 0
    status: str = "idle"  # idle | model | tool | awaiting_approval
    model: str = "fast"
    round: int = 0
    stop_requested: bool = False
    pending: list[Pending] = field(default_factory=list)  # zero or one
    open_call_id: str = ""  # tool call with no tool message yet
    inflight_call: str = ""  # approved write call that has been admitted to run


@dataclass(frozen=True)
class TurnRef:
    turn_id: int


@dataclass(frozen=True)
class ModelResult:
    turn_id: int
    content: str
    tool_calls: list[ToolCall] = field(default_factory=list)


@dataclass(frozen=True)
class ToolRun:
    turn_id: int
    call_id: str
    name: str
    arguments: str
    request_id: str


@dataclass(frozen=True)
class ToolResult:
    turn_id: int
    call_id: str
    content: str


@dataclass(frozen=True)
class SummaryResult:
    upto_seq: int
    text: str


@dataclass(frozen=True)
class SendInput:
    text: str
    message_id: str = ""


@dataclass(frozen=True)
class QueuedMessage:
    message_id: str
    text: str
    sent_at: str = ""


@dataclass(frozen=True)
class Decision:
    request_id: str
    approved: bool


@dataclass(frozen=True)
class StreamEvent:
    turn: int
    kind: str  # delta | end | stopped
    text: str = ""


@dataclass(frozen=True)
class View:
    status: str
    turn_id: int
    model_setting: str
    total_messages: int
    pending_approval: list[Pending]
    queued: list[QueuedMessage]
