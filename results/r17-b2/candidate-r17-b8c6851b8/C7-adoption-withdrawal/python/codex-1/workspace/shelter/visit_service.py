from urllib.parse import quote

import httpx


class VisitService:
    def __init__(self, client: httpx.AsyncClient) -> None:
        self.client = client

    async def book(self, booking: dict[str, str]) -> str:
        return await self.request("POST", "/visits/home-visits", booking)

    async def status(self, visit_number: str) -> str:
        return await self.request("GET", self.path(visit_number))

    async def cancel(self, visit_number: str) -> str:
        return await self.request("POST", f"{self.path(visit_number)}/cancellation")

    @staticmethod
    def path(visit_number: str) -> str:
        return f"/visits/home-visits/{quote(visit_number, safe='')}"

    async def request(
        self, method: str, path: str, body: dict[str, str] | None = None
    ) -> str:
        response = await self.client.request(method, path, json=body)
        response.raise_for_status()
        status = response.json()["status"]
        if status not in ("scheduled", "pass", "fail", "cancelled"):
            raise ValueError(f"Unexpected visit service status {status!r}")
        return status
