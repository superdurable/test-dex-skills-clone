"""Thin async client for the provided panel service (DEX_TEST_SERVICES_URL)."""
import os

import httpx


class PanelService:
    def __init__(self) -> None:
        self._base = os.environ["DEX_TEST_SERVICES_URL"].rstrip("/")
        self._http: httpx.AsyncClient | None = None

    def _client(self) -> httpx.AsyncClient:
        if self._http is None:
            self._http = httpx.AsyncClient(base_url=self._base, timeout=15.0)
        return self._http

    async def start(self, reference: str, fieldwork_number: str, panel_id: str, questionnaire: str) -> dict:
        r = await self._client().post(
            "/panel/fieldwork",
            json={
                "reference": reference,
                "fieldwork_number": fieldwork_number,
                "panel_id": panel_id,
                "questionnaire": questionnaire,
            },
        )
        r.raise_for_status()
        return r.json()

    async def status(self, fieldwork_number: str) -> dict:
        r = await self._client().get(f"/panel/fieldwork/{fieldwork_number}")
        r.raise_for_status()
        return r.json()

    async def stop(self, fieldwork_number: str) -> dict:
        r = await self._client().post(f"/panel/fieldwork/{fieldwork_number}/stop")
        r.raise_for_status()
        return r.json()
