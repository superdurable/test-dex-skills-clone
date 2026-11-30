"""Typed payloads and the pure approval rules for expense claims."""
from dataclasses import dataclass
from enum import Enum

AUTO_APPROVAL_LIMIT_CENTS = 500_00  # 500 USD or less is approved automatically


class ClaimStatus(str, Enum):
    AWAITING_MANAGER = "awaiting_manager"
    AWAITING_FINANCE_DIRECTOR = "awaiting_finance_director"
    APPROVED = "approved"
    REJECTED = "rejected"
    PAID = "paid"


class Role(str, Enum):
    AUTOMATIC = "automatic"
    MANAGER = "manager"
    FINANCE_DIRECTOR = "finance_director"


@dataclass(frozen=True)
class ClaimRequest:
    claim_number: str
    employee: str
    manager: str
    amount_cents: int  # US dollars, in cents
    description: str


@dataclass(frozen=True)
class ClaimState:
    """The single committed record of where a claim stands.

    ``pending_decider`` is the role that must decide now (empty when nobody has to).
    ``decided_by`` is the role whose decision counted.
    """

    status: str
    pending_decider: str = ""
    decided_by: str = ""
    comment: str = ""
    payment_number: str = ""


@dataclass(frozen=True)
class DecisionRequest:
    actor: str
    role: str  # Role.MANAGER or Role.FINANCE_DIRECTOR
    approve: bool
    comment: str = ""


@dataclass(frozen=True)
class DecisionResult:
    accepted: bool
    reason: str
    state: ClaimState


@dataclass(frozen=True)
class PaymentReceipt:
    payment_number: str


def initial_state(claim: ClaimRequest) -> ClaimState:
    if claim.amount_cents <= AUTO_APPROVAL_LIMIT_CENTS:
        return ClaimState(ClaimStatus.APPROVED.value, "", Role.AUTOMATIC.value)
    return ClaimState(ClaimStatus.AWAITING_MANAGER.value, Role.MANAGER.value)
