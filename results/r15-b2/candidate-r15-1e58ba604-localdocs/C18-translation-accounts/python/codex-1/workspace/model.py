from dataclasses import dataclass, replace
from hashlib import sha256

from dex import IdReusePolicy, StartFlowOptions

ACCOUNTS = tuple(f"account-{number}" for number in range(1, 5))
RUNNING_LIMIT = 25
WAITING_LIMIT = 500


@dataclass(frozen=True)
class Document:
    submission_number: str
    customer_id: str
    document_name: str
    target_language: str
    account: str


@dataclass(frozen=True)
class Work:
    document: Document
    translation_number: str
    attempt: int = 1

    @property
    def job_flow_id(self) -> str:
        return self.translation_number + self.attempt_suffix

    @property
    def submission_flow_id(self) -> str:
        return self.document.submission_number + self.attempt_suffix

    @property
    def attempt_suffix(self) -> str:
        return "" if self.attempt == 1 else f"-retry-{self.attempt}"

    def next_attempt(self) -> "Work":
        return replace(self, attempt=self.attempt + 1)


def customer_account(customer_id: str) -> str:
    digest = sha256(customer_id.encode("utf-8")).digest()
    return ACCOUNTS[int.from_bytes(digest[:8], "big") % len(ACCOUNTS)]


def start_once(flow_id: str) -> StartFlowOptions:
    return StartFlowOptions(
        request_id=flow_id,
        ignore_already_started=True,
        id_reuse_policy=IdReusePolicy.DISALLOW,
    )
