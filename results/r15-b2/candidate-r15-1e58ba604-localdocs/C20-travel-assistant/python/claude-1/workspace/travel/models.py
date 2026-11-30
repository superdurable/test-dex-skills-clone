"""Payload types for the travel conversation. Dataclass field names are wire names."""
from dataclasses import dataclass, field


@dataclass(frozen=True)
class Employee:
    employee_id: str


@dataclass(frozen=True)
class ToolCall:
    id: str
    name: str
    arguments: str  # JSON text, as the model produced it


@dataclass(frozen=True)
class Message:
    seq: int
    role: str  # user | assistant | tool | event
    content: str = ""
    turn: int = 0
    tool_calls: list[ToolCall] = field(default_factory=list)
    tool_call_id: str = ""
    at: str = ""


@dataclass(frozen=True)
class HistoryChunk:
    messages: list[Message] = field(default_factory=list)


@dataclass(frozen=True)
class Conversation:
    next_seq: int = 0
    summary: str = ""
    summarized_upto: int = 0  # messages with seq < this are covered by `summary`


@dataclass(frozen=True)
class PendingCall:
    id: str = ""
    name: str = ""
    arguments: str = ""
    # awaiting_approval | approved | declined | reading | running | done | canceled
    status: str = ""


@dataclass(frozen=True)
class Turn:
    turn_id: int = 0
    # idle | model | tool | approval | stopping
    phase: str = "idle"
    round: int = 0
    model: str = "fast"
    stop_requested: bool = False
    call: PendingCall = field(default_factory=PendingCall)


@dataclass(frozen=True)
class UserMessage:
    id: str
    text: str


@dataclass(frozen=True)
class Delta:
    turn: int
    round: int
    attempt: int
    text: str


@dataclass(frozen=True)
class TurnRef:
    turn: int
    round: int


@dataclass(frozen=True)
class ModelResult:
    turn: int
    round: int
    text: str
    tool_name: str = ""
    tool_arguments: str = ""


@dataclass(frozen=True)
class ToolRun:
    turn: int
    round: int
    call: PendingCall


@dataclass(frozen=True)
class ToolOutcome:
    turn: int
    call_id: str
    content: str


@dataclass(frozen=True)
class SummarizeInput:
    turn: int
    round: int
    upto: int
    previous_summary: str
    messages: list[Message]


@dataclass(frozen=True)
class SummaryResult:
    turn: int
    round: int
    upto: int
    summary: str


@dataclass(frozen=True)
class Approval:
    call_id: str
    approved: bool


@dataclass(frozen=True)
class StopRequest:
    turn: int = 0  # 0 = whatever turn is current


@dataclass(frozen=True)
class Reply:
    ok: bool
    message: str = ""


@dataclass(frozen=True)
class QueuedMessage:
    message_id: str
    id: str
    text: str


@dataclass(frozen=True)
class QueueView:
    queued: list[QueuedMessage] = field(default_factory=list)
