"""Stand-ins for the external OCR and color correction services.

They return fixed results and never call a real service. A real client would
send `idempotency_key` so a retried box is not billed or applied twice.
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class BoxRequest:
    collection_id: str
    box_index: int
    idempotency_key: str


@dataclass(frozen=True)
class ServiceResult:
    ok: bool
    detail: str


def recognize_text(request: BoxRequest) -> ServiceResult:
    return ServiceResult(ok=True, detail="text recognized")


def correct_colors(request: BoxRequest) -> ServiceResult:
    return ServiceResult(ok=True, detail="colors corrected")
