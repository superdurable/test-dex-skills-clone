from dataclasses import dataclass
from typing import Literal
from urllib.parse import quote

import httpx


@dataclass(frozen=True)
class PanelStatus:
    status: Literal["running", "completed", "failed", "stopped"]
    response_count: int | None = None


class PanelService:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http

    async def start(
        self, number: str, panel_id: str, questionnaire: str, reference: str
    ) -> PanelStatus:
        return await self._request(
            "POST",
            "/panel/fieldwork",
            json={
                "fieldwork_number": number,
                "panel_id": panel_id,
                "questionnaire": questionnaire,
                "reference": reference,
            },
        )

    async def status(self, number: str) -> PanelStatus:
        return await self._request("GET", self._path(number))

    async def stop(self, number: str) -> PanelStatus:
        return await self._request("POST", self._path(number) + "/stop", json={})

    @staticmethod
    def _path(number: str) -> str:
        return "/panel/fieldwork/" + quote(number, safe="")

    async def _request(self, method: str, path: str, **kwargs: object) -> PanelStatus:
        response = await self.http.request(method, path, **kwargs)
        response.raise_for_status()
        data = response.json()
        status = data["status"]
        if status == "completed":
            count = data["response_count"]
            if type(count) is not int or count < 0:
                raise ValueError("Panel service returned an invalid response count")
            return PanelStatus(status, count)
        if status in ("running", "failed", "stopped"):
            return PanelStatus(status)
        raise ValueError(f"Unexpected panel service status {status!r}")
