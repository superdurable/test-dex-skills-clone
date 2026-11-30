import asyncio

import httpx

LEDGER_CALL_TIMEOUT = 2 * 60 * 60 + 5


class ParkingServices:
    def __init__(self, base_url: str) -> None:
        self.base_url = base_url.rstrip("/")

    async def _request(
        self,
        method: str,
        path: str,
        timeout: float,
        *,
        params: dict[str, str | int] | None = None,
        body: dict[str, str | int] | None = None,
    ) -> dict[str, object]:
        try:
            async with asyncio.timeout(timeout):
                async with httpx.AsyncClient(
                    base_url=self.base_url,
                    timeout=httpx.Timeout(timeout, connect=10),
                    trust_env=False,
                ) as client:
                    response = await client.request(method, path, params=params, json=body)
        except (TimeoutError, httpx.TimeoutException) as exc:
            raise RuntimeError(f"{path}: request timed out") from exc
        except httpx.RequestError as exc:
            raise RuntimeError(f"{path}: {exc}") from exc

        try:
            data = response.json()
        except ValueError as exc:
            detail = f"{path}: HTTP {response.status_code} returned invalid JSON"
            raise RuntimeError(detail) from exc
        if not isinstance(data, dict):
            raise RuntimeError(f"{path}: HTTP {response.status_code} returned an invalid response")
        if response.status_code != 200:
            detail = str(data.get("error") or "unexpected service response")[:400]
            raise RuntimeError(f"{path}: HTTP {response.status_code}: {detail}")
        return data

    async def takings(self, agreement_id: str, export_number: int) -> int:
        data = await self._request(
            "GET", "/meters/takings", 15,
            params={"agreement_id": agreement_id, "export_number": export_number},
        )
        amount = data.get("amount_cents")
        if type(amount) is not int:
            raise RuntimeError("/meters/takings: expected an integer amount_cents")
        return amount

    async def book(
        self, agreement_id: str, export_number: int, reference: str, amount_cents: int
    ) -> None:
        data = await self._request(
            "POST", "/ledger/bookings", LEDGER_CALL_TIMEOUT,
            body={
                "agreement_id": agreement_id,
                "export_number": export_number,
                "reference": reference,
                "amount_cents": amount_cents,
            },
        )
        booking_id = data.get("booking_id")
        if not isinstance(booking_id, str) or not booking_id or data.get("reference") != reference:
            raise RuntimeError("/ledger/bookings: missing booking confirmation for the reference")
