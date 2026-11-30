from dataclasses import dataclass, field


@dataclass(frozen=True)
class Document:
    number: str            # submission number == translation number == translation Flow ID
    customer_id: str
    document_name: str
    target_language: str
    account_index: int
    generation: str = "g0"  # identifies one logical offer of this document (retry, re-offer)


@dataclass(frozen=True)
class Admission:
    closed: bool = False
    waiting: int = 0
    active: int = 0


@dataclass(frozen=True)
class SubmitReply:
    accepted: bool
    reason: str = ""


@dataclass(frozen=True)
class SubmissionInput:
    doc: Document
    round: int = 0
    delay_seconds: int = 0


@dataclass(frozen=True)
class AccountStart:
    account_index: int
    first: list[Document] = field(default_factory=list)  # 0 or 1 document that opened the intake


@dataclass(frozen=True)
class TranslationResult:
    vendor_job_id: str
    status: str
