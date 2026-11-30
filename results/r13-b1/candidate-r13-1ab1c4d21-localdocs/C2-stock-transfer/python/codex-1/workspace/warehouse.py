"""HTTP client for the supplied warehouse service."""

import asyncio
import time

import httpx

REQUEST_TIMEOUT = 10


class Warehouse:
    def __init__(self, http: httpx.AsyncClient):
        self.http = http

    async def _request(
        self, method: str, path: str, deadline: float, *,
        params: dict[str, str] | None = None,
        body: dict[str, str | int] | None = None,
    ) -> httpx.Response:
        remaining = deadline - time.time()
        if remaining <= 0:
            raise TimeoutError("Warehouse operation reached its deadline")
        async with asyncio.timeout(min(REQUEST_TIMEOUT, remaining)):
            response = await self.http.request(method, path, params=params, json=body)
            response.raise_for_status()
            return response

    async def stock(self, warehouse: str, product: str) -> int:
        response = await self._request(
            "GET", "/warehouse/stock", time.time() + REQUEST_TIMEOUT,
            params={"warehouse": warehouse, "product": product},
        )
        units = response.json()["units"]
        if type(units) is not int:
            raise ValueError("Warehouse stock response must contain an integer unit count")
        return units

    async def apply(self, path: str, body: dict[str, str | int], deadline: float) -> None:
        await self._request("POST", path, deadline, body=body)

    async def reverse(self, transfer_id: str, stage: str, deadline: float) -> None:
        original = operation_reference(transfer_id, stage)
        await self.apply(
            "/warehouse/reversals",
            {
                "reference": f"{original}:reverse",
                "original_reference": original,
                "transfer_id": transfer_id,
            },
            deadline,
        )


def operation_reference(transfer_id: str, stage: str) -> str:
    return f"{transfer_id}:{stage}"
