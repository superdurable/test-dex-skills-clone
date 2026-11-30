"""Thin async client for the provided home-visit service (see SERVICES.md)."""
from __future__ import annotations

import os
from typing import Any

import httpx

CALL_TIMEOUT_SECONDS = 15.0  # the service answers within a few seconds


class VisitService:
    def __init__(self, base_url: str | None = None) -> None:
        url = base_url or os.environ.get("DEX_TEST_SERVICES_URL")
        if not url:
            raise RuntimeError("DEX_TEST_SERVICES_URL is not set")
        self._http = httpx.AsyncClient(base_url=url.rstrip("/"), timeout=CALL_TIMEOUT_SECONDS)

    async def _json(self, response: httpx.Response) -> dict[str, Any]:
        response.raise_for_status()
        return response.json()

    async def book(self, reference: str, visit_number: str, application_number: str,
                   applicant: str, animal: str) -> str:
        body = {
            "reference": reference,
            "visit_number": visit_number,
            "application_number": application_number,
            "applicant": applicant,
            "animal": animal,
        }
        data = await self._json(await self._http.post("/visits/home-visits", json=body))
        return str(data["status"])

    async def status(self, visit_number: str) -> str:
        data = await self._json(await self._http.get(f"/visits/home-visits/{visit_number}"))
        return str(data["status"])

    async def cancel(self, visit_number: str) -> str:
        data = await self._json(
            await self._http.post(f"/visits/home-visits/{visit_number}/cancellation"))
        return str(data["status"])

    async def close(self) -> None:
        await self._http.aclose()
