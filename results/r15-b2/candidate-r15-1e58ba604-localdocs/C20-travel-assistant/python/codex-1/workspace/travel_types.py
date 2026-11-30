from dataclasses import dataclass, field


@dataclass(frozen=True)
class Message:
    id: str
    text: str


@dataclass(frozen=True)
class ToolCall:
    id: str
    name: str
    arguments: dict[str, str]


@dataclass(frozen=True)
class Entry:
    role: str
    content: str
    call: ToolCall | None = None


@dataclass(frozen=True)
class Turn:
    id: str
    model: str
    entries: list[Entry]
    phase: str = "generating"
    approval: ToolCall | None = None
    stopped: bool = False


@dataclass(frozen=True)
class Conversation:
    active: Turn | None = None
    saved_count: int = 0
    summary: str = ""
    recent: list[list[Entry]] = field(default_factory=list)


@dataclass(frozen=True)
class Approval:
    request_id: str
    approved: bool


@dataclass(frozen=True)
class ModelResult:
    turn_id: str
    text: str = ""
    call: ToolCall | None = None


@dataclass(frozen=True)
class ToolWork:
    turn_id: str
    call: ToolCall


@dataclass(frozen=True)
class ToolResult:
    work: ToolWork
    content: str


@dataclass(frozen=True)
class LiveText:
    turn_id: str
    generation: str
    revision: int
    attempt: int
    text: str


@dataclass(frozen=True)
class Snapshot:
    run_id: str
    model: str
    active: Turn | None
    saved_count: int
    queued: list[Message]
