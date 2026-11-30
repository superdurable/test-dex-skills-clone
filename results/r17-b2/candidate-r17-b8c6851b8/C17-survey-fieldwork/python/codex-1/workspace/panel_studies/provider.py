from urllib.parse import quote

import httpx

from .models import FieldworkRequest, Outcome


class PanelService:
    def __init__(self, http: httpx.AsyncClient):
        self.http = http

    async def start(self, request: FieldworkRequest, reference: str) -> None:
        response = await self.http.post(
            "/panel/fieldwork",
            json={
                "reference": reference,
                "fieldwork_number": request.fieldwork_number,
                "panel_id": request.panel_id,
                "questionnaire": request.questionnaire,
            },
        )
        response.raise_for_status()

    async def status(self, number: str, stop_reason: str) -> Outcome | None:
        response = await self.http.get(self.path(number))
        response.raise_for_status()
        return self.outcome(response.json(), stop_reason)

    async def stop(self, number: str, reason: str) -> Outcome:
        response = await self.http.post(f"{self.path(number)}/stop")
        response.raise_for_status()
        outcome = self.outcome(response.json(), reason)
        if outcome is None:
            raise ValueError("Panel service did not confirm the stop")
        return outcome

    @staticmethod
    def path(number: str) -> str:
        return f"/panel/fieldwork/{quote(number, safe='')}"

    @staticmethod
    def outcome(payload: dict, stop_reason: str = "provider") -> Outcome | None:
        match payload["status"]:
            case "running":
                return None
            case "completed":
                count = payload["response_count"]
                if type(count) is not int or count < 0:
                    raise ValueError("Panel service returned an invalid response count")
                return Outcome("completed", response_count=count)
            case "failed":
                return Outcome("failed", reason="provider")
            case "stopped":
                return Outcome("stopped", reason=stop_reason)
            case status:
                raise ValueError(f"Unknown panel service status {status!r}")
