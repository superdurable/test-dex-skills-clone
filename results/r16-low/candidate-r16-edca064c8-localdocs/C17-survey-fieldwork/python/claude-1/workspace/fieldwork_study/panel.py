"""HTTP client for the provided panel service."""
from __future__ import annotations

import os
from dataclasses import dataclass

import httpx

from .models import FieldworkOutcome


@dataclass(frozen=True)
class PanelStatus:
    status: str  # running | completed | failed | stopped
    response_count: int = 0

    def outcome(self) -> FieldworkOutcome:
        return FieldworkOutcome(self.status, self.response_count)


class PanelService:
    def __init__(self, base_url: str | None = None) -> None:
        self._base = (base_url or os.environ["DEX_TEST_SERVICES_URL"]).rstrip("/")

    async def start(self, reference: str, fieldwork_number: str, panel_id: str, questionnaire: str) -> None:
        async with httpx.AsyncClient(timeout=30) as http:
            r = await http.post(
                f"{self._base}/panel/fieldwork",
                json={
                    "reference": reference,
                    "fieldwork_number": fieldwork_number,
                    "panel_id": panel_id,
                    "questionnaire": questionnaire,
                },
            )
            r.raise_for_status()

    async def status(self, fieldwork_number: str) -> PanelStatus:
        async with httpx.AsyncClient(timeout=30) as http:
            r = await http.get(f"{self._base}/panel/fieldwork/{fieldwork_number}")
            r.raise_for_status()
            return _parse(r.json())

    async def stop(self, fieldwork_number: str) -> PanelStatus:
        async with httpx.AsyncClient(timeout=30) as http:
            r = await http.post(f"{self._base}/panel/fieldwork/{fieldwork_number}/stop")
            r.raise_for_status()
            return _parse(r.json())


def _parse(body: dict) -> PanelStatus:
    return PanelStatus(body["status"], int(body.get("response_count") or 0))
