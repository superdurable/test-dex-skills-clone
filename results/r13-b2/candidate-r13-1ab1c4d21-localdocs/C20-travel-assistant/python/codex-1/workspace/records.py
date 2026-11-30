from dataclasses import dataclass, field


@dataclass(frozen=True)
class Message:
    message_id: str
    text: str


@dataclass(frozen=True)
class ToolRequest:
    request_id: str
    reference: str
    name: str
    arguments: dict[str, str]
    model_call_id: str


@dataclass(frozen=True)
class Entry:
    role: str
    content: str
    request: ToolRequest | None = None
    status: str = ""


@dataclass(frozen=True)
class Turn:
    turn_id: str
    message_id: str
    number: int
    model: str
    phase: str
    entries: list[Entry]
    request: ToolRequest | None = None
    stopped: bool = False


@dataclass(frozen=True)
class Memory:
    summary: str = ""
    recent: list[list[Entry]] = field(default_factory=list)


@dataclass(frozen=True)
class Decision:
    request_id: str
    approved: bool


@dataclass(frozen=True)
class ActionReply:
    accepted: bool
    detail: str


@dataclass(frozen=True)
class Snapshot:
    employee: str
    run_id: str
    next_model: str
    active: Turn | None
    pending_approval: ToolRequest | None
    queued: list[Message]
    archived_turns: int


@dataclass(frozen=True)
class ModelToolCall:
    call_id: str
    name: str
    arguments: str


@dataclass(frozen=True)
class ModelReply:
    text: str
    calls: list[ModelToolCall]


@dataclass(frozen=True)
class Generation:
    turn_id: str
    reply: ModelReply


@dataclass(frozen=True)
class ToolResult:
    turn_id: str
    content: str
    status: str


@dataclass(frozen=True)
class TextDelta:
    turn_id: str
    generation: str
    attempt: int
    offset: int
    text: str
