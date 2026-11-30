"""Thin async client for the provided panel service (DEX_TEST_SERVICES_URL)."""
import os

import httpx


class PanelService:
    def __init__(self, base_url: str | None = None) -> None:
        url = base_url or os.environ["DEX_TEST_SERVICES_URL"]
        self._http = httpx.AsyncClient(base_url=url.rstrip("/"), timeout=15.0)

    async def start(self, reference: str, fieldwork_number: str, panel_id: str, questionnaire: str) -> dict:
        r = await self._http.post("/panel/fieldwork", json={
            "reference": reference, "fieldwork_number": fieldwork_number,
            "panel_id": panel_id, "questionnaire": questionnaire})
        r.raise_for_status()
        return r.json()

    async def status(self, fieldwork_number: str) -> dict:
        r = await self._http.get(f"/panel/fieldwork/{fieldwork_number}")
        r.raise_for_status()
        return r.json()

    async def stop(self, fieldwork_number: str) -> dict:
        r = await self._http.post(f"/panel/fieldwork/{fieldwork_number}/stop")
        r.raise_for_status()
        return r.json()

    async def close(self) -> None:
        await self._http.aclose()
