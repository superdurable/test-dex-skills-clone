"""Typed payloads shared by the Flow, the fake services, and the controller."""

from dataclasses import dataclass, field

CHUNK_SIZE = 50  # messages per history chunk
FAST = "fast"
CAREFUL = "careful"
MODEL_IDS = {FAST: "fast-model", CAREFUL: "careful-model"}

# Conversation status values (ConversationState.status)
IDLE = "idle"
MODEL = "model"  # a model call (or read-only tool) is running
AWAITING_APPROVAL = "awaiting_approval"
TOOL = "tool"  # approved; a charging tool is about to run or running

READ_ONLY_TOOLS = ("search_flights", "read_policy")
CHARGING_TOOLS = ("book_flight", "cancel_booking")


@dataclass(frozen=True)
class ChatMessage:
    seq: int
    role: str  # user | assistant | tool_call | tool_result
    text: str = ""
    turn_id: int = 0
    call_id: str = ""
    tool_name: str = ""
    tool_args: str = ""  # JSON text of the tool arguments
    # tool_result: ok | error | denied | cancelled | unknown
    # assistant:   complete | stopped
    outcome: str = ""


@dataclass(frozen=True)
class HistoryChunk:
    messages: list[ChatMessage] = field(default_factory=list)


@dataclass(frozen=True)
class PendingApproval:
    call_id: str = ""  # empty means nothing is waiting
    tool_name: str = ""
    tool_args: str = ""
    digest: str = ""  # sha256 of tool name + canonical args: the exact request
    reference: str = ""  # caller-chosen idempotency reference for the service
    description: str = ""


@dataclass(frozen=True)
class ConversationState:
    employee_id: str = ""
    next_seq: int = 0
    chunk_index: int = 0  # index of the chunk held in "current"
    summary: str = ""
    summarized_through: int = 0  # messages with seq < this are in the summary
    turn_id: int = 0
    status: str = IDLE
    model_id: str = ""  # model chosen for the running turn
    iteration: int = 0  # model calls used by the running turn
    stop_requested: bool = False
    approval: PendingApproval = PendingApproval()


@dataclass(frozen=True)
class QueuedUserMessage:
    message_id: str
    text: str


@dataclass(frozen=True)
class SendMessageRequest:
    message_id: str
    text: str


@dataclass(frozen=True)
class SendReceipt:
    accepted: bool
    message_id: str
    reason: str = ""


@dataclass(frozen=True)
class ApprovalDecision:
    approved: bool


@dataclass(frozen=True)
class ApprovalRequest:
    call_id: str
    digest: str  # must equal the pending request's digest
    approved: bool


@dataclass(frozen=True)
class ApprovalReceipt:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class StopReceipt:
    stopping: bool
    reason: str = ""


@dataclass(frozen=True)
class ModelModeReceipt:
    accepted: bool
    mode: str
    applies: str = "from the next answer"


@dataclass(frozen=True)
class AnswerEvent:
    """Best-effort live event. The durable record is the history."""

    turn_id: int
    kind: str  # started | delta | completed | stopped | approval_requested | tool
    text: str = ""
    attempt: int = 0


@dataclass(frozen=True)
class ConversationSnapshot:
    employee_id: str
    status: str
    turn_id: int
    message_count: int
    chunk_index: int
    model_mode: str  # preference for the next answer
    active_model_id: str  # model of the running or last answer
    approval: PendingApproval
    queued_messages: list[QueuedUserMessage]
    has_summary: bool


@dataclass(frozen=True)
class HistoryPage:
    found: bool
    token: str
    messages: list[ChatMessage]
    older_token: str  # "" when there is no older page
    reason: str = ""
