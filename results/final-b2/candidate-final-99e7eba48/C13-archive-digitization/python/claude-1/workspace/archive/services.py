"""Stand-ins for the external OCR and color correction services.

They return fixed results and never touch the network. A real client replaces
them with the same signature; `idempotency_key` is stable across retries of the
same box, so the real service can deduplicate a repeated call.
"""
from dataclasses import dataclass
from typing import Awaitable, Callable


@dataclass(frozen=True)
class BoxServiceResult:
    box_ref: str
    pages: int


BoxService = Callable[[str, str], Awaitable[BoxServiceResult]]
"""(box_ref, idempotency_key) -> result"""


async def fake_ocr_service(box_ref: str, idempotency_key: str) -> BoxServiceResult:
    return BoxServiceResult(box_ref=box_ref, pages=300)


async def fake_color_correction_service(box_ref: str, idempotency_key: str) -> BoxServiceResult:
    return BoxServiceResult(box_ref=box_ref, pages=300)
