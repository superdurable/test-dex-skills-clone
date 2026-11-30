"""HTTP boundary for the warehouse system in SERVICES.md."""

import asyncio

import httpx


REQUEST_TIMEOUT = 8


class WarehouseError(RuntimeError):
    """The warehouse did not confirm the operation."""


class Warehouse:
    def __init__(self, http: httpx.AsyncClient) -> None:
        self.http = http

    async def stock(self, warehouse: str, product: str) -> int:
        response = await self._request(
            "GET", "/warehouse/stock", params={"warehouse": warehouse, "product": product}
        )
        try:
            units = response.json()["units"]
        except (ValueError, KeyError, TypeError) as error:
            raise WarehouseError("Invalid stock response") from error
        if type(units) is not int:
            raise WarehouseError("Invalid stock quantity")
        return units

    async def apply(self, endpoint: str, payload: dict[str, str | int]) -> None:
        await self._request("POST", endpoint, json=payload)

    async def reverse(self, transfer_id: str, original_reference: str) -> None:
        await self.apply(
            "/warehouse/reversals",
            {
                "reference": f"{original_reference}:reverse",
                "original_reference": original_reference,
                "transfer_id": transfer_id,
            },
        )

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json: dict[str, str | int] | None = None,
        params: dict[str, str] | None = None,
    ) -> httpx.Response:
        try:
            async with asyncio.timeout(REQUEST_TIMEOUT):
                response = await self.http.request(
                    method, path, json=json, params=params
                )
                response.raise_for_status()
        except httpx.HTTPStatusError as error:
            raise WarehouseError(f"{path}: HTTP {error.response.status_code}") from error
        except (httpx.TransportError, TimeoutError) as error:
            raise WarehouseError(f"{path}: {type(error).__name__}") from error
        return response
