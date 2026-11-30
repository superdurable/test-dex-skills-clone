"""Shared handles that Steps use at run time (set once at composition)."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from typing import Any

import httpx

from .config import VENDOR_CALL_TIMEOUT_SECONDS


class VendorRejected(Exception):
    """The vendor refused the document permanently (4xx); retrying cannot help."""


class VendorClient:
    def __init__(self, base_url: str | None = None) -> None:
        url = base_url or os.environ.get("DEX_TEST_SERVICES_URL")
        if not url:
            raise RuntimeError("DEX_TEST_SERVICES_URL is not set")
        self._http = httpx.AsyncClient(
            base_url=url.rstrip("/"),
            timeout=httpx.Timeout(VENDOR_CALL_TIMEOUT_SECONDS, connect=30.0),
        )

    async def translate(self, *, idempotency_key: str, account: str, submission_number: str,
                        customer_id: str, document_name: str, target_language: str) -> dict[str, Any]:
        response = await self._http.post("/vendor/translations", json={
            "idempotency_key": idempotency_key,
            "account": account,
            "submission_number": submission_number,
            "customer_id": customer_id,
            "document_name": document_name,
            "target_language": target_language,
        })
        if 400 <= response.status_code < 500 and response.status_code not in (408, 409, 425, 429):
            raise VendorRejected(f"{response.status_code}: {response.text[:300]}")
        response.raise_for_status()
        return response.json()

    async def close(self) -> None:
        await self._http.aclose()


@dataclass
class Services:
    """Filled in by the composition module; Flows hold this object, not copies."""

    client: Any = None          # dex.AsyncClient
    job_flow: Any = None        # TranslationJobFlow instance
    account_flow: Any = None    # VendorAccountFlow instance
    vendor: VendorClient | None = None
    extras: dict[str, Any] = field(default_factory=dict)
