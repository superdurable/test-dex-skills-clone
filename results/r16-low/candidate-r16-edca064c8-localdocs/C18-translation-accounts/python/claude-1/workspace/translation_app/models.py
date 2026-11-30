from dataclasses import dataclass


@dataclass(frozen=True)
class DocumentRequest:
    submission_number: str
    customer_id: str
    document_name: str
    target_language: str


@dataclass(frozen=True)
class SubmissionInput:
    """Start input of a submission and input of its offer loop."""
    document: DocumentRequest
    # Set when the document is handed back by an account that closed its intake: do not
    # offer it again before that run of the account has ended.
    hold_run_id: str = ""
    round: int = 0
    delay_seconds: int = 1


@dataclass(frozen=True)
class AccountInput:
    account: str


@dataclass(frozen=True)
class AccountState:
    closed: bool = False
    waiting: int = 0
    running: int = 0


@dataclass(frozen=True)
class JobInput:
    translation_number: str
    submission_number: str
    account: str
    customer_id: str
    document_name: str
    target_language: str


@dataclass(frozen=True)
class JobResult:
    translation_number: str
    vendor_job_id: str
    status: str


@dataclass(frozen=True)
class WatchInput:
    translation_number: str
    run_id: str
    round: int = 0
