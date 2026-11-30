import asyncio
import json
from dataclasses import dataclass
from urllib.parse import quote
from urllib.request import Request, urlopen


@dataclass(frozen=True)
class PanelStatus:
    status: str
    response_count: int | None = None


class PanelService:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")

    async def start(
        self, number: str, panel_id: str, questionnaire: str, reference: str
    ) -> PanelStatus:
        status = await self._request("POST", "/panel/fieldwork", {
            "fieldwork_number": number,
            "panel_id": panel_id,
            "questionnaire": questionnaire,
            "reference": reference,
        })
        return await self._with_response_count(number, status)

    async def status(self, number: str) -> PanelStatus:
        result = await self._request("GET", self._path(number))
        if result.status == "completed" and result.response_count is None:
            raise ValueError("Panel service omitted the completed response count")
        return result

    async def stop(self, number: str) -> PanelStatus:
        status = await self._request("POST", self._path(number) + "/stop", {})
        return await self._with_response_count(number, status)

    async def _with_response_count(self, number: str, status: PanelStatus) -> PanelStatus:
        if status.status == "completed" and status.response_count is None:
            return await self.status(number)
        return status

    @staticmethod
    def _path(number: str) -> str:
        return "/panel/fieldwork/" + quote(number, safe="")

    async def _request(
        self, method: str, path: str, body: dict[str, str] | None = None
    ) -> PanelStatus:
        return await asyncio.to_thread(self._send, method, path, body)

    def _send(
        self, method: str, path: str, body: dict[str, str] | None
    ) -> PanelStatus:
        request = Request(
            self.base_url + path,
            data=json.dumps(body).encode() if body is not None else None,
            headers={"Content-Type": "application/json", "Accept": "application/json"},
            method=method,
        )
        with urlopen(request, timeout=10) as response:
            data = json.load(response)
        status = data["status"]
        if status == "completed":
            count = data.get("response_count")
            if count is not None and (type(count) is not int or count < 0):
                raise ValueError("Panel service returned an invalid response count")
            return PanelStatus(status, count)
        if status in {"running", "failed", "stopped"}:
            return PanelStatus(status)
        raise ValueError(f"Unexpected panel service status: {status}")
