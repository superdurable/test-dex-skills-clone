"""Shared configuration, dependency holder and panel-service client."""
from __future__ import annotations

import os
from dataclasses import dataclass, field
from datetime import timedelta
from typing import Any

import httpx

FIELDWORK_LIMIT = timedelta(days=30)
FIELDWORK_POLL_SECONDS = int(os.environ.get("FIELDWORK_POLL_SECONDS", "10"))
STUDY_RECONCILE_SECONDS = int(os.environ.get("STUDY_RECONCILE_SECONDS", "30"))
MAX_PANELS = 500


def fieldwork_number(study_number: str, panel_id: str) -> str:
    return f"FW-{study_number}-{panel_id}"


def study_flow_id(study_number: str) -> str:
    return f"STUDY-{study_number}"


@dataclass
class Deps:
    """Late-bound collaborators (the Client needs the Registry, which needs the Flows)."""

    client: Any = None
    fieldwork_flow: Any = None
    study_flow: Any = None
    panel_base_url: str = field(default_factory=lambda: os.environ["DEX_TEST_SERVICES_URL"].rstrip("/"))


class PanelService:
    """Thin client of the provided panel service. Each call answers within seconds."""

    def __init__(self, base_url: str) -> None:
        self._base = base_url

    async def _call(self, method: str, path: str, body: dict[str, Any] | None = None) -> dict[str, Any]:
        async with httpx.AsyncClient(timeout=15.0) as http:
            resp = await http.request(method, self._base + path, json=body)
        data = resp.json()
        if resp.status_code != 200:
            raise RuntimeError(f"panel service {method} {path}: {resp.status_code} {data}")
        return data

    async def start(self, reference: str, number: str, panel_id: str, questionnaire: str) -> dict[str, Any]:
        return await self._call("POST", "/panel/fieldwork", {
            "reference": reference, "fieldwork_number": number,
            "panel_id": panel_id, "questionnaire": questionnaire})

    async def status(self, number: str) -> dict[str, Any]:
        return await self._call("GET", f"/panel/fieldwork/{number}")

    async def stop(self, number: str) -> dict[str, Any]:
        return await self._call("POST", f"/panel/fieldwork/{number}/stop")
